// @module-tag user-visible
// The Lifecycle commands (start/stop/restart) with fake spawn/probe/request/pidAlive/kill/clock: no real daemon, launcher or
// socket is started. The daemon.json, token and daemon.log files are real files in a temp config dir.
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, statSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { PHONE_HINT, parseCli, type LifecycleCli } from "../src/cli.ts";
import { CtlError } from "../src/ctl/connect.ts";
import { readDaemonFile, writeDaemonFile, type DaemonInfo } from "../src/ctl/daemon-file.ts";
import {
  LOG_ROTATE_BYTES,
  RESTART_TIMEOUT_MS,
  START_TIMEOUT_MS,
  STOP_TIMEOUT_MS,
  resolveLauncherPath,
  runLifecycle,
  type LifecycleIo,
  type LifecycleSpawn,
  type LifecycleSpawnOptions,
} from "../src/ctl/lifecycle.ts";

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const token = "lifecycle-test-token_abcdefghijklmnopqrstuvwxyz";
const LAUNCHER = "/opt/agent-deck/dist/launcher.js";

const daemon = (over: Partial<DaemonInfo> = {}): DaemonInfo => ({ port: 4280, pid: 1111, version: "1.2.3", startedAt: "2026-01-01T00:00:00.000Z", ...over });

type FakeChild = EventEmitter & { pid: number; unref: () => void };
type SpawnCall = { cmd: string; args: string[]; opts: LifecycleSpawnOptions };

/** A fake detached child whose unref is counted; tests emit "exit" / "error" themselves. */
function fakeSpawn(onSpawn?: (call: SpawnCall, child: FakeChild) => void) {
  const calls: SpawnCall[] = [];
  const children: FakeChild[] = [];
  let unrefs = 0;
  const spawn: LifecycleSpawn = (cmd, args, opts) => {
    const child: FakeChild = Object.assign(new EventEmitter(), { pid: 4242, unref: () => void unrefs++ });
    const call = { cmd, args, opts };
    calls.push(call);
    children.push(child);
    onSpawn?.(call, child);
    return child;
  };
  return { spawn, calls, children, unrefs: () => unrefs };
}

/** A fake WebSocket request that records what was sent (including the timeout budget). */
function fakeRequest(handler: (port: number, token: string, msg: { type: string }, timeoutMs?: number) => Promise<unknown>) {
  const seen: { port: number; token: string; type: string; timeoutMs?: number }[] = [];
  const request = async <T>(port: number, tok: string, msg: { type: string } & Record<string, unknown>, timeoutMs?: number): Promise<T> => {
    seen.push({ port, token: tok, type: msg.type, ...(timeoutMs !== undefined && { timeoutMs }) });
    return (await handler(port, tok, msg, timeoutMs)) as T;
  };
  return { request, seen };
}

/** A request that answers `{}` for any message (a successful daemon.stop / daemon.restart reply). */
const okRequest: NonNullable<LifecycleIo["request"]> = async () => ({}) as never;

/** A fake clock whose sleep finishes a timeout loop at once (no real waiting). */
function fakeTime() {
  const start = 1_000;
  let t = start;
  return {
    clock: () => t,
    sleep: async (ms: number) => void (t += ms),
    advance: (ms: number) => void (t += ms),
    elapsed: () => t - start,
  };
}

async function run(argv: string[], io: Partial<LifecycleIo> & { dir: string }) {
  const cli = parseCli(argv, io.env ?? {}, "/h") as LifecycleCli;
  expect(cli.kind, argv.join(" ")).toBe("lifecycle");
  const out: string[] = [];
  const err: string[] = [];
  const code = await runLifecycle(cli, { env: {}, stdout: (s) => out.push(s), stderr: (s) => err.push(s), launcherPath: LAUNCHER, ...io });
  return { code, out: out.join(""), err: err.join("") };
}

const writeToken = (dir: string, text = token) => writeFileSync(join(dir, "token"), text + "\n", { mode: 0o600 });

describe("resolveLauncherPath", () => {
  it("prefers AGENT_DECK_LAUNCHER_PATH, then ../dist/launcher.js beside the bundle, then a source checkout's packages/agent-deck/dist/launcher.js", () => {
    const installedCli = pathToFileURL(resolve("packages/agent-deck/dist/cli.js"));
    const installedLauncher = resolve("packages/agent-deck/dist/launcher.js");
    expect(resolveLauncherPath({ AGENT_DECK_LAUNCHER_PATH: "/custom/launcher.js" }, installedCli, () => false)).toBe("/custom/launcher.js");
    expect(resolveLauncherPath({}, installedCli, (p) => p === installedLauncher)).toBe(installedLauncher);
    const sourceMain = pathToFileURL(resolve("packages/daemon/src/main.ts"));
    expect(resolveLauncherPath({}, sourceMain, (p) => p === installedLauncher)).toBe(installedLauncher);
  });
  it("a missing launcher is a clear error naming AGENT_DECK_LAUNCHER_PATH", () => {
    expect(() => resolveLauncherPath({}, pathToFileURL(resolve("packages/agent-deck/dist/cli.js")), () => false)).toThrow(/cannot find the agent-deck launcher.*AGENT_DECK_LAUNCHER_PATH/);
  });
});

describe("start", () => {
  it("spawns the detached launcher, appends to a 0600 daemon.log, waits for the new pid to answer /auth and prints started JSON", async () => {
    const dir = tmp("cu-life-start-");
    writeToken(dir);
    const log = join(dir, "daemon.log");
    writeFileSync(log, "previous run\n", { mode: 0o644 });
    const { spawn, calls, unrefs } = fakeSpawn((call) => {
      // The daemon writes to the inherited log fd, then its daemon.json.
      writeSync(call.opts.stdio[1], "agent-deck daemon on http://127.0.0.1:5123\n");
      writeDaemonFile(dir, daemon({ pid: 2222, port: 5123, version: "2.0.0" }));
    });
    const probes: { port: number; token: string }[] = [];
    const r = await run(["start", "--port", "5123", "--json"], {
      dir,
      env: { KEEP_ME: "1", INVOCATION_ID: "unit", AGENT_DECK_STARTED_BY: "attach" },
      spawn,
      pidAlive: (pid) => pid === 2222,
      probe: async (port, tok) => void probes.push({ port, token: tok }),
    });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ state: "started", pid: 2222, port: 5123, version: "2.0.0", log });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe(process.execPath);
    expect(calls[0]!.args).toEqual([LAUNCHER, "--port", "5123", "--no-open"]);
    expect(calls[0]!.opts).toMatchObject({ detached: true, windowsHide: true, env: { KEEP_ME: "1" } });
    expect(calls[0]!.opts.env).not.toHaveProperty("INVOCATION_ID");
    expect(calls[0]!.opts.env).not.toHaveProperty("AGENT_DECK_STARTED_BY");
    expect(calls[0]!.opts.stdio[0]).toBe("ignore");
    expect(typeof calls[0]!.opts.stdio[1]).toBe("number");
    expect(calls[0]!.opts.stdio[1]).toBe(calls[0]!.opts.stdio[2]);
    expect(unrefs()).toBe(1);
    expect(probes).toEqual([{ port: 5123, token }]);
    expect(readFileSync(log, "utf8")).toBe("previous run\nagent-deck daemon on http://127.0.0.1:5123\n");
    expect(readFileSync(log, "utf8")).not.toContain(token);
    expect(statSync(log).mode & 0o777).toBe(0o600);
  });

  it("prints the pairing URL and QR to an interactive console, not to daemon.log", async () => {
    const dir = tmp("cu-life-qr-");
    writeToken(dir);
    const log = join(dir, "daemon.log");
    const origins = ["https://box.ts.net", "http://127.0.0.1:5123"];
    const { spawn } = fakeSpawn((call) => {
      writeSync(call.opts.stdio[1], "agent-deck daemon on http://127.0.0.1:5123\n");
      writeDaemonFile(dir, daemon({ pid: 2222, port: 5123, version: "2.0.0", origins }));
    });
    const r = await run(["start", "--tailscale"], {
      dir,
      spawn,
      isTTY: true,
      pidAlive: (pid) => pid === 2222,
      probe: async () => {},
    });
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.out).toContain(`https://box.ts.net/#token=${token}`);
    expect(r.out).toContain(`http://127.0.0.1:5123/#token=${token}`);
    expect(r.out).toContain(PHONE_HINT);
    expect(r.out).toMatch(/[▀▄█]/);
    expect(readFileSync(log, "utf8")).not.toContain(token);
  });

  it("prints the pairing QR for an already running daemon on a TTY; --json never includes the token", async () => {
    const dir = tmp("cu-life-qr-already-");
    writeToken(dir);
    writeDaemonFile(dir, daemon({ pid: 1111, port: 4280, origins: ["https://box.ts.net"] }));
    const { spawn } = fakeSpawn();
    const io = { dir, spawn, pidAlive: (pid: number) => pid === 1111, probe: async () => {}, isTTY: true };
    const text = await run(["start"], io);
    expect(text.code).toBe(0);
    expect(text.out).toContain(`https://box.ts.net/#token=${token}`);
    expect(text.out).toMatch(/[▀▄█]/);
    const json = await run(["start", "--json"], io);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toEqual({ state: "already_running", pid: 1111, port: 4280, version: "1.2.3" });
    expect(json.out).not.toContain(token);
  });

  it("a live pid that answers /auth is already running: exit 0, no spawn, text output", async () => {
    const dir = tmp("cu-life-already-");
    writeToken(dir);
    writeDaemonFile(dir, daemon({ pid: 1111, port: 4280, version: "1.2.3" }));
    const { spawn, calls } = fakeSpawn();
    const probes: number[] = [];
    const r = await run(["start"], { dir, spawn, pidAlive: (pid) => pid === 1111, probe: async (port) => void probes.push(port) });
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.out).toBe("agent-deck is already running (pid 1111, port 4280, version 1.2.3).\n");
    expect(calls).toHaveLength(0);
    expect(probes).toEqual([4280]);
  });

  it("a live pid that does not answer /auth is a conflict, never a second daemon", async () => {
    const dir = tmp("cu-life-conflict-");
    writeToken(dir);
    writeDaemonFile(dir, daemon({ pid: 1111 }));
    const { spawn, calls } = fakeSpawn();
    const r = await run(["start", "--json"], {
      dir,
      spawn,
      pidAlive: (pid) => pid === 1111,
      probe: async () => {
        throw new CtlError(3, "not_running", "127.0.0.1:4280 answers, but not as a agent-deck daemon (HTTP 404)");
      },
    });
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(JSON.parse(r.err)).toEqual({ error: { code: "conflict", message: expect.stringContaining("alive but is not answering") } });
    expect(calls).toHaveLength(0);
  });

  it("clears a stale daemon.json and rotates daemon.log above 10 MB to daemon.log.1", async () => {
    const dir = tmp("cu-life-stale-");
    writeToken(dir);
    writeDaemonFile(dir, daemon({ pid: 1111 }));
    const log = join(dir, "daemon.log");
    writeFileSync(join(dir, "daemon.log.1"), "older log\n");
    writeFileSync(log, "", { mode: 0o600 });
    truncateSync(log, LOG_ROTATE_BYTES + 1);
    let staleCleared: boolean | undefined;
    const { spawn, calls } = fakeSpawn(() => {
      staleCleared = readDaemonFile(dir) === undefined;
      writeDaemonFile(dir, daemon({ pid: 2222, version: "3.0.0" }));
    });
    const r = await run(["start", "--json"], { dir, spawn, pidAlive: (pid) => pid === 2222, probe: async () => {} });
    expect(r.code).toBe(0);
    expect(staleCleared).toBe(true);
    expect(calls).toHaveLength(1);
    expect(existsSync(join(dir, "daemon.log.1"))).toBe(true);
    expect(statSync(join(dir, "daemon.log.1")).size).toBe(LOG_ROTATE_BYTES + 1);
    expect(statSync(log).size).toBe(0);
    expect(statSync(log).mode & 0o777).toBe(0o600);
  });

  it("waits for /auth, not only for daemon.json", async () => {
    const dir = tmp("cu-life-probe-");
    writeToken(dir);
    const time = fakeTime();
    let attempts = 0;
    const { spawn } = fakeSpawn(() => writeDaemonFile(dir, daemon({ pid: 2222 })));
    const r = await run(["start", "--json"], {
      dir,
      spawn,
      pidAlive: (pid) => pid === 2222,
      probe: async () => {
        if (++attempts < 3) throw new CtlError(3, "not_running", "still starting");
      },
      clock: time.clock,
      sleep: time.sleep,
    });
    expect(r.code).toBe(0);
    expect(attempts).toBe(3);
  });

  it("a launcher that exits before readiness fails with the daemon.log tail", async () => {
    const dir = tmp("cu-life-exit-");
    const log = join(dir, "daemon.log");
    writeFileSync(log, "booting\nagent-deck: port 4280 is already in use\n", { mode: 0o600 });
    const time = fakeTime();
    const { spawn, children } = fakeSpawn();
    let emitted = false;
    const r = await run(["start", "--json"], {
      dir,
      spawn,
      pidAlive: () => false,
      probe: async () => {},
      clock: time.clock,
      sleep: async (ms) => {
        time.advance(ms);
        if (!emitted) (emitted = true), children[0]!.emit("exit", 1, null);
      },
    });
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    const error = JSON.parse(r.err) as { error: { code: string; message: string } };
    expect(error.error.code).toBe("start_failed");
    expect(error.error.message).toContain("port 4280 is already in use");
    expect(error.error.message).toContain(log);
  });

  it("a spawn error event fails cleanly", async () => {
    const dir = tmp("cu-life-sperr-");
    const time = fakeTime();
    const { spawn, children } = fakeSpawn();
    let emitted = false;
    const r = await run(["start"], {
      dir,
      spawn,
      pidAlive: () => false,
      probe: async () => {},
      clock: time.clock,
      sleep: async (ms) => {
        time.advance(ms);
        if (!emitted) (emitted = true), children[0]!.emit("error", new Error("spawn ENOENT"));
      },
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("cannot start the launcher: spawn ENOENT");
  });

  it("a missing launcher is a clear launcher_missing error, never a spawn", async () => {
    const dir = tmp("cu-life-nolaunch-");
    const outside = tmp("cu-life-nolaunch-code-");
    const { spawn, calls } = fakeSpawn();
    const r = await run(["start", "--json"], {
      dir,
      spawn,
      launcherPath: undefined,
      moduleUrl: pathToFileURL(join(outside, "cli.js")),
      pidAlive: () => false,
      probe: async () => {},
    });
    expect(r.code).toBe(1);
    expect(JSON.parse(r.err)).toEqual({ error: { code: "launcher_missing", message: expect.stringContaining("AGENT_DECK_LAUNCHER_PATH") } });
    expect(calls).toHaveLength(0);
  });

  it("times out after 15 s without a ready daemon and names daemon.log", async () => {
    const dir = tmp("cu-life-start-timeout-");
    const time = fakeTime();
    const { spawn } = fakeSpawn();
    const r = await run(["start"], { dir, spawn, pidAlive: () => false, probe: async () => {}, clock: time.clock, sleep: time.sleep });
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toContain(`within ${START_TIMEOUT_MS / 1000} s`);
    expect(r.err).toContain(join(dir, "daemon.log"));
    expect(time.elapsed()).toBeGreaterThanOrEqual(START_TIMEOUT_MS);
  });
});

describe("stop", () => {
  it("no daemon.json or a dead pid is not running: exit 0, no request", async () => {
    const empty = tmp("cu-life-stop-none-");
    const none = fakeRequest(async () => ({}));
    const r1 = await run(["stop", "--json"], { dir: empty, request: none.request, pidAlive: () => true });
    expect(r1.code).toBe(0);
    expect(JSON.parse(r1.out)).toEqual({ state: "not_running" });
    expect(none.seen).toHaveLength(0);

    const dead = tmp("cu-life-stop-dead-");
    writeDaemonFile(dead, daemon({ pid: 999 }));
    const deadReq = fakeRequest(async () => ({}));
    const r2 = await run(["stop"], { dir: dead, request: deadReq.request, pidAlive: () => false });
    expect(r2.code).toBe(0);
    expect(r2.out).toBe("agent-deck is not running.\n");
    expect(deadReq.seen).toHaveLength(0);
  });

  it("asks the daemon to stop over WS, waits for the pid to exit and prints stopped JSON", async () => {
    const dir = tmp("cu-life-stop-");
    writeToken(dir);
    writeDaemonFile(dir, daemon({ pid: 1111, port: 4280 }));
    let alive = true;
    const { request, seen } = fakeRequest(async () => {
      alive = false;
      return {};
    });
    const r = await run(["stop", "--json"], { dir, request, pidAlive: () => alive });
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(JSON.parse(r.out)).toEqual({ state: "stopped", pid: 1111 });
    expect(seen).toEqual([{ port: 4280, token, type: "daemon.stop", timeoutMs: STOP_TIMEOUT_MS }]);
    expect(readDaemonFile(dir)).toMatchObject({ pid: 1111 });
  });

  it("--port and --token-file override the daemon.json port and the config dir token", async () => {
    const dir = tmp("cu-life-stop-over-");
    const tokFile = join(dir, "other-token");
    writeFileSync(tokFile, "custom-token\n");
    writeDaemonFile(dir, daemon({ pid: 1111, port: 4280 }));
    let alive = true;
    const { request, seen } = fakeRequest(async () => {
      alive = false;
      return {};
    });
    const r = await run(["stop", "--port", "5000", "--token-file", tokFile, "--json"], { dir, request, pidAlive: () => alive });
    expect(r.code).toBe(0);
    expect(seen).toEqual([{ port: 5000, token: "custom-token", type: "daemon.stop", timeoutMs: STOP_TIMEOUT_MS }]);
  });

  it("a connection closed before the reply still succeeds when the pid is already gone", async () => {
    const dir = tmp("cu-life-stop-closed-");
    writeToken(dir);
    writeDaemonFile(dir, daemon({ pid: 1111 }));
    let alive = true;
    const r = await run(["stop"], {
      dir,
      request: async () => {
        alive = false;
        throw new CtlError(3, "not_running", "the daemon closed the connection");
      },
      pidAlive: () => alive,
    });
    expect(r.code).toBe(0);
    expect(r.out).toBe("agent-deck stopped (pid 1111).\n");
  });

  it("a connection error while the pid is still alive is an error", async () => {
    const dir = tmp("cu-life-stop-err-");
    writeToken(dir);
    writeDaemonFile(dir, daemon({ pid: 1111 }));
    const r = await run(["stop", "--json"], {
      dir,
      request: async () => {
        throw new CtlError(3, "not_running", "the daemon closed the connection");
      },
      pidAlive: () => true,
    });
    expect(r.code).toBe(3);
    expect(JSON.parse(r.err)).toEqual({ error: { code: "not_running", message: "the daemon closed the connection" } });
  });

  it("a missing token is exit 3 (no_token) on stderr", async () => {
    const dir = tmp("cu-life-stop-notoken-");
    writeDaemonFile(dir, daemon({ pid: 1111 }));
    const { request, seen } = fakeRequest(async () => ({}));
    const r = await run(["stop", "--json"], { dir, request, pidAlive: () => true });
    expect(r.code).toBe(3);
    expect(JSON.parse(r.err)).toMatchObject({ error: { code: "no_token" } });
    expect(seen).toHaveLength(0);
    const explicit = await run(["stop", "--token-file", join(dir, "nope"), "--json"], { dir, request, pidAlive: () => true });
    expect(explicit.code).toBe(3);
    expect(JSON.parse(explicit.err)).toMatchObject({ error: { code: "no_token", message: expect.stringContaining("token file not found") } });
  });

  it("a daemon that does not exit within the 10 s budget times out and mentions --force and daemon.log", async () => {
    const dir = tmp("cu-life-stop-timeout-");
    writeToken(dir);
    writeDaemonFile(dir, daemon({ pid: 1111 }));
    const time = fakeTime();
    const r = await run(["stop"], { dir, request: okRequest, pidAlive: () => true, clock: time.clock, sleep: time.sleep });
    expect(r.code).toBe(1);
    expect(r.err).toContain("--force");
    expect(r.err).toContain(join(dir, "daemon.log"));
    expect(time.elapsed()).toBeGreaterThanOrEqual(STOP_TIMEOUT_MS);
    expect(time.elapsed()).toBeLessThan(STOP_TIMEOUT_MS + 500);
  });

  it("a daemon that does not answer the stop request within the budget times out and mentions --force and daemon.log", async () => {
    const dir = tmp("cu-life-stop-noanswer-");
    writeToken(dir);
    writeDaemonFile(dir, daemon({ pid: 1111 }));
    const time = fakeTime();
    const timeouts: (number | undefined)[] = [];
    const r = await run(["stop", "--json"], {
      dir,
      request: async (_port, _token, _msg, timeoutMs) => {
        timeouts.push(timeoutMs);
        time.advance(timeoutMs ?? 0);
        throw new CtlError(1, "timeout", `no answer from the daemon within ${(timeoutMs ?? 0) / 1000} s`);
      },
      pidAlive: () => true,
      clock: time.clock,
      sleep: time.sleep,
    });
    expect(r.code).toBe(1);
    expect(timeouts).toEqual([STOP_TIMEOUT_MS]);
    expect(JSON.parse(r.err)).toMatchObject({ error: { code: "stop_timeout", message: expect.stringContaining("--force") } });
    expect(r.err).toContain(join(dir, "daemon.log"));
    expect(time.elapsed()).toBeLessThan(STOP_TIMEOUT_MS + 500);
  });

  it("the stop request and the exit wait share one 10 s budget instead of 20 s", async () => {
    const dir = tmp("cu-life-stop-budget-");
    writeToken(dir);
    writeDaemonFile(dir, daemon({ pid: 1111 }));
    const time = fakeTime();
    const r = await run(["stop"], {
      dir,
      request: async (_port, _token, _msg, timeoutMs) => {
        expect(timeoutMs).toBe(STOP_TIMEOUT_MS);
        time.advance(4_000);
        return {} as never;
      },
      pidAlive: () => true,
      clock: time.clock,
      sleep: time.sleep,
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("--force");
    expect(r.err).toContain(join(dir, "daemon.log"));
    expect(time.elapsed()).toBeGreaterThanOrEqual(STOP_TIMEOUT_MS);
    expect(time.elapsed()).toBeLessThan(STOP_TIMEOUT_MS + 500);
  });

  it("--force SIGKILLs the pid and waits for it to exit", async () => {
    const dir = tmp("cu-life-stop-force-");
    writeToken(dir);
    writeDaemonFile(dir, daemon({ pid: 1111 }));
    let alive = true;
    const kills: [number, string][] = [];
    const r = await run(["stop", "--force", "--json"], {
      dir,
      kill: (pid, sig) => {
        kills.push([pid, sig]);
        alive = false;
      },
      pidAlive: () => alive,
      request: async () => {
        throw new Error("--force must not use the WebSocket");
      },
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ state: "stopped", pid: 1111 });
    expect(kills).toEqual([[1111, "SIGKILL"]]);
  });

  it("a systemd-managed daemon is refused with the systemctl hint, even with --force", async () => {
    const dir = tmp("cu-life-stop-sysd-");
    writeDaemonFile(dir, daemon({ pid: 1111, managedBy: "systemd" }));
    const { request, seen } = fakeRequest(async () => ({}));
    const kills: [number, string][] = [];
    const r = await run(["stop", "--force", "--json"], {
      dir,
      request,
      kill: (pid, sig) => void kills.push([pid, sig]),
      pidAlive: () => true,
    });
    expect(r.code).toBe(1);
    expect(JSON.parse(r.err)).toEqual({ error: { code: "managed_by_systemd", message: expect.stringContaining("systemctl --user stop agent-deck.service") } });
    expect(seen).toHaveLength(0);
    expect(kills).toHaveLength(0);
  });
});

describe("restart", () => {
  it("not running starts a daemon with the saved settings (no extra daemon flags)", async () => {
    const dir = tmp("cu-life-restart-start-");
    writeToken(dir);
    const { spawn, calls } = fakeSpawn(() => writeDaemonFile(dir, daemon({ pid: 2222 })));
    const r = await run(["restart", "--json"], { dir, spawn, pidAlive: (pid) => pid === 2222, probe: async () => {} });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ state: "started", pid: 2222, port: 4280, version: "1.2.3", log: join(dir, "daemon.log") });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual([LAUNCHER, "--no-open"]);
  });

  it("asks the daemon to restart over WS and waits for a new daemon.json pid that answers /auth", async () => {
    const dir = tmp("cu-life-restart-");
    writeToken(dir);
    writeDaemonFile(dir, daemon({ pid: 1111, launcher: true }));
    const alive = new Set([1111]);
    const { request, seen } = fakeRequest(async () => {
      alive.delete(1111);
      writeDaemonFile(dir, daemon({ pid: 2222, version: "1.3.0", launcher: true }));
      alive.add(2222);
      return {};
    });
    const probes: number[] = [];
    const r = await run(["restart", "--json"], {
      dir,
      request,
      pidAlive: (pid) => alive.has(pid),
      probe: async (port) => void probes.push(port),
    });
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(JSON.parse(r.out)).toEqual({ state: "restarted", pid: 2222, port: 4280, version: "1.3.0" });
    expect(seen).toEqual([{ port: 4280, token, type: "daemon.restart", timeoutMs: STOP_TIMEOUT_MS }]);
    expect(probes).toEqual([4280]);
  });

  it("prints the pairing URL and QR to an interactive console after restarting", async () => {
    const dir = tmp("cu-life-restart-qr-");
    writeToken(dir);
    writeDaemonFile(dir, daemon({ pid: 1111, launcher: true }));
    const alive = new Set([1111]);
    const { request } = fakeRequest(async () => {
      alive.delete(1111);
      writeDaemonFile(dir, daemon({ pid: 2222, version: "1.3.0", launcher: true, origins: ["https://box.ts.net", "http://127.0.0.1:4280"] }));
      alive.add(2222);
      return {};
    });
    const r = await run(["restart"], {
      dir,
      request,
      isTTY: true,
      pidAlive: (pid) => alive.has(pid),
      probe: async () => {},
    });
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.out).toContain(`https://box.ts.net/#token=${token}`);
    expect(r.out).toContain(PHONE_HINT);
    expect(r.out).toMatch(/[▀▄█]/);
  });

  it("waits until the old pid is gone and the new daemon answers, up to 30 s", async () => {
    const dir = tmp("cu-life-restart-wait-");
    writeToken(dir);
    writeDaemonFile(dir, daemon({ pid: 1111, launcher: true }));
    const alive = new Set([1111]);
    const time = fakeTime();
    let steps = 0;
    const r = await run(["restart", "--json"], {
      dir,
      request: okRequest,
      pidAlive: (pid) => alive.has(pid),
      probe: async () => {},
      clock: time.clock,
      sleep: async (ms) => {
        time.advance(ms);
        if (++steps === 2) {
          alive.delete(1111);
          writeDaemonFile(dir, daemon({ pid: 2222, port: 4281, version: "1.4.0", launcher: true }));
          alive.add(2222);
        }
      },
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ state: "restarted", pid: 2222, port: 4281, version: "1.4.0" });
    expect(steps).toBe(2);
  });

  it("times out after 30 s when no new daemon becomes ready", async () => {
    const dir = tmp("cu-life-restart-timeout-");
    writeToken(dir);
    writeDaemonFile(dir, daemon({ pid: 1111, launcher: true }));
    const time = fakeTime();
    const r = await run(["restart"], { dir, request: okRequest, pidAlive: (pid) => pid === 1111, probe: async () => {}, clock: time.clock, sleep: time.sleep });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`within ${RESTART_TIMEOUT_MS / 1000} s`);
    expect(r.err).toContain(join(dir, "daemon.log"));
    expect(time.elapsed()).toBeGreaterThanOrEqual(RESTART_TIMEOUT_MS);
  });

  it.each<[string, DaemonInfo]>([
    ["not started by the launcher", daemon({ pid: 1111 })],
    ["started by an attach", daemon({ pid: 1111, launcher: true, startedBy: "attach" })],
  ])("refuses a daemon %s (restart_unavailable, stop then start)", async (_why, info) => {
    const dir = tmp("cu-life-restart-unavail-");
    writeToken(dir);
    writeDaemonFile(dir, info);
    const { spawn, calls } = fakeSpawn();
    const { request, seen } = fakeRequest(async () => ({}));
    const r = await run(["restart", "--json"], { dir, spawn, request, pidAlive: (pid) => pid === 1111 });
    expect(r.code).toBe(1);
    expect(JSON.parse(r.err)).toMatchObject({ error: { code: "restart_unavailable", message: expect.stringContaining("agent-deck stop") } });
    expect(seen).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("a systemd-managed daemon is refused, even with --force", async () => {
    const dir = tmp("cu-life-restart-sysd-");
    writeDaemonFile(dir, daemon({ pid: 1111, launcher: true, managedBy: "systemd" }));
    const { request, seen } = fakeRequest(async () => ({}));
    const kills: [number, string][] = [];
    const r = await run(["restart", "--force", "--json"], { dir, request, kill: (pid, sig) => void kills.push([pid, sig]), pidAlive: () => true });
    expect(r.code).toBe(1);
    expect(JSON.parse(r.err)).toEqual({ error: { code: "managed_by_systemd", message: expect.stringContaining("systemctl --user restart agent-deck.service") } });
    expect(seen).toHaveLength(0);
    expect(kills).toHaveLength(0);
  });

  it("--force SIGKILLs the old daemon, waits for it to exit and starts it again", async () => {
    const dir = tmp("cu-life-restart-force-");
    writeToken(dir);
    writeDaemonFile(dir, daemon({ pid: 1111, launcher: true }));
    const alive = new Set([1111]);
    const kills: [number, string][] = [];
    let staleCleared: boolean | undefined;
    const { spawn, calls } = fakeSpawn(() => {
      staleCleared = readDaemonFile(dir) === undefined;
      writeDaemonFile(dir, daemon({ pid: 2222, launcher: true }));
      alive.add(2222);
    });
    const r = await run(["restart", "--force", "--json"], {
      dir,
      spawn,
      pidAlive: (pid) => alive.has(pid),
      kill: (pid, sig) => {
        kills.push([pid, sig]);
        alive.delete(pid);
      },
      probe: async () => {},
    });
    expect(r.code).toBe(0);
    expect(kills).toEqual([[1111, "SIGKILL"]]);
    expect(staleCleared).toBe(true);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(r.out)).toMatchObject({ state: "started", pid: 2222 });
  });
});
