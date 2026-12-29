// @module-tag user-visible
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createServer, type Server } from "node:http";
import { afterAll, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { SessionListItem } from "@agent-deck/protocol";
import { transcriptFile } from "../src/transcript-reader.ts";
import { utimesSync } from "node:fs";
import { parseCli, type Cli } from "../src/cli.ts";
import { claimDaemonFile, daemonFile, readDaemonFile, removeDaemonFile, writeDaemonFile, type DaemonInfo } from "../src/ctl/daemon-file.ts";
import { CtlError, readToken, resolvePort, request } from "../src/ctl/connect.ts";
import { askUpdate, runClient, runOpener, updateLiveHub, type ClientIo } from "../src/ctl/commands.ts";
import { createProjects } from "../src/projects.ts";
import { createDaemon } from "../src/server.ts";

const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const token = "t0ken-for-ctl-tests_abcdefghijklmnopqrstuvwxyz";

describe("daemon.json", () => {
  it("is written 0600 without the token, read back, and removed only by its own pid", () => {
    const dir = tmp("cu-df-");
    writeDaemonFile(dir, { port: 5000, pid: process.pid, version: "1.2.3", startedAt: "2026-01-01T00:00:00.000Z" });
    const file = daemonFile(dir);
    expect(readFileSync(file, "utf8")).not.toContain(token);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readDaemonFile(dir)).toEqual({ port: 5000, pid: process.pid, version: "1.2.3", startedAt: "2026-01-01T00:00:00.000Z" });
    removeDaemonFile(dir, process.pid + 1);
    expect(existsSync(file)).toBe(true);
    removeDaemonFile(dir, process.pid);
    expect(existsSync(file)).toBe(false);
    expect(readDaemonFile(dir)).toBeUndefined();
  });
  it("garbage reads as absent", () => {
    const dir = tmp("cu-df-");
    writeFileSync(daemonFile(dir), "{nope");
    expect(readDaemonFile(dir)).toBeUndefined();
    writeFileSync(daemonFile(dir), JSON.stringify({ port: "x" }));
    expect(readDaemonFile(dir)).toBeUndefined();
  });
});

describe("resolvePort: --port, PORT, live daemon.json, 4280", () => {
  const dir = tmp("cu-port-");
  const alive = () => true;
  it("order", () => {
    writeDaemonFile(dir, { port: 7000, pid: 1, version: "x", startedAt: "" });
    expect(resolvePort({ flag: 6000, env: { PORT: "5000" }, dir, alive })).toBe(6000);
    // A stray PORT of the shell does not beat the live daemon.
    expect(resolvePort({ env: { PORT: "5000" }, dir, alive })).toBe(7000);
    expect(resolvePort({ env: {}, dir, alive })).toBe(7000);
    expect(resolvePort({ env: { PORT: "5000" }, dir, alive: () => false })).toBe(5000);
    expect(resolvePort({ env: {}, dir, alive: () => false })).toBe(4280);
    expect(resolvePort({ env: {}, dir: tmp("cu-port-"), alive })).toBe(4280);
  });
});

/** A real daemon on a random port, a project dir, a config dir with the token file. */
const projectDir = tmp("cu-proj-");
const other = tmp("cu-other-");
const webRoot = tmp("cu-web-");
const dir = tmp("cu-cfg-");
writeFileSync(join(dir, "token"), token + "\n", { mode: 0o600 });
const sessionIds = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];
const projectsDir = tmp("cu-projects-");
const listed = [
  { sessionId: sessionIds[0], summary: "Alpha", cwd: projectDir, lastModified: 3000 },
  { sessionId: sessionIds[1], summary: "Beta", cwd: projectDir, lastModified: 2000 },
  { sessionId: sessionIds[2], summary: "Gamma", cwd: other, lastModified: 1000 },
];
for (const t of listed) {
  const f = transcriptFile(projectsDir, t.cwd, t.sessionId);
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, JSON.stringify({ type: "user", uuid: `u-${t.sessionId}`, parentUuid: null, sessionId: t.sessionId, cwd: t.cwd, timestamp: new Date(t.lastModified * 1000).toISOString(), message: { role: "user", content: t.summary } }) + "\n");
  utimesSync(f, new Date(t.lastModified * 1000), new Date(t.lastModified * 1000));
}
const projects = createProjects({ file: join(dir, "projects.json") });
projects.open(projectDir);
projects.open(other);
const daemon = createDaemon({ webRoot, roots: [projectDir, other, webRoot], token, uploadDir: join(tmp("cu-up-"), "u"), projects, projectsDir });
await new Promise<void>((r) => daemon.listen(0, "127.0.0.1", r));
const port = (daemon.address() as AddressInfo).port;
afterAll(() => void daemon.close());

function run(argv: string[], over: Partial<ClientIo> = {}) {
  const cli = parseCli(argv, {}, "/h") as Extract<Cli, { kind: "client" }>;
  expect(cli.kind).toBe("client");
  const out: string[] = [];
  const err: string[] = [];
  const opened: string[] = [];
  const io: ClientIo = { env: { PORT: String(port) }, dir, stdout: (s) => out.push(s), stderr: (s) => err.push(s), openUrl: async (u) => void opened.push(u), ...over };
  return runClient(cli, io).then((code) => ({ code, out: out.join(""), err: err.join(""), opened }));
}

describe("client against a real daemon", () => {
  it("status: text and json; status uses daemon.json for version and pid; sessions: json equals the daemon list after filters, --project, --state, text; projects", async () => {
    {
      const t = await run(["status"]);
      expect(t.code).toBe(0);
      expect(t.out).toContain(`127.0.0.1:${port}`);
      expect(t.out).toMatch(/sessions: 3/);
      const j = await run(["status", "--json"]);
      const v = JSON.parse(j.out);
      expect(v).toMatchObject({ running: true, port, sessions: { total: 3 } });
    }
    {
      writeDaemonFile(dir, { port, pid: process.pid, version: "9.9.9", startedAt: "2026-02-02T00:00:00.000Z" });
      const v = JSON.parse((await run(["status", "--json"])).out);
      expect(v).toMatchObject({ version: "9.9.9", pid: process.pid, startedAt: "2026-02-02T00:00:00.000Z" });
      removeDaemonFile(dir, process.pid);
    }
    {
      const all = JSON.parse((await run(["sessions", "--json"])).out) as SessionListItem[];
      expect(all.map((s) => s.id)).toEqual(sessionIds);
      expect(JSON.parse((await run(["ls", "--json", "--project", projectDir])).out).map((s: SessionListItem) => s.id)).toEqual(sessionIds.slice(0, 2));
      expect(JSON.parse((await run(["sessions", "--json", "--state", "needs_input"])).out)).toEqual([]);
      const text = (await run(["sessions"])).out;
      expect(text).toContain("Alpha");
      expect(text).toContain(sessionIds[0]);
    }
    {
      const p = JSON.parse((await run(["projects", "--json"])).out);
      expect(p.projects.sort()).toEqual([other, projectDir].sort());
      expect((await run(["projects"])).out).toContain(projectDir);
    }
  });
  it("open: browser by default, token only with --print; open <sessionId>: deep link without the token, unknown id is exit 1", async () => {
    {
      const o = await run(["open"]);
      expect(o.code).toBe(0);
      expect(o.opened).toEqual([`http://127.0.0.1:${port}/#token=${token}`]);
      expect(o.out).toContain("in the browser");
      const app = await run(["open"], { openUrl: async () => "app" });
      expect(app.out).toContain("Opened agent-deck in the app.");
      const p = await run(["open", "--print"]);
      expect(p.out.trim()).toBe(`http://127.0.0.1:${port}/#token=${token}`);
      expect(p.opened).toEqual([]);
    }
    {
      const o = await run(["open", sessionIds[1]!, "--print"]);
      expect(o.out.trim()).toBe(`http://127.0.0.1:${port}/#${sessionIds[1]}`);
      expect((await run(["open", "44444444-4444-4444-8444-444444444444"])).code).toBe(1);
    }
  });
  it("open <path>: a file or folder opens in the browser without the token; a missing path is exit 2; a folder outside the roots is exit 1 (GH-1112)", async () => {
    const file = join(projectDir, "a.ts");
    writeFileSync(file, "x");
    const canon = realpathSync(file);
    const f = await run(["open", file, "--print"]);
    expect(f.out.trim()).toBe(`http://127.0.0.1:${port}/tools/filesystem?side=local&path=${encodeURIComponent(canon)}`);
    expect((await run(["open", "./a.ts", "--print"], { cwd: projectDir })).out.trim()).toBe(f.out.trim());
    const text = await run(["open", file]);
    expect(text.opened).toEqual([f.out.trim()]);
    expect(text.out).toContain(`Opened ${canon} in the browser.`);
    const sub = join(projectDir, "newproj");
    mkdirSync(sub);
    const known = await run(["open", projectDir, "--print"]);
    expect(known.out.trim()).toBe(`http://127.0.0.1:${port}/#open-folder=${encodeURIComponent(realpathSync(projectDir))}`);
    expect((await run(["open", sub])).out).toContain("Asked the browser to add");
    expect((await run(["open", projectDir])).out).toContain("Opened project");
    const missing = await run(["open", "./missing.ts"], { cwd: projectDir });
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("no such file or folder");
    // A Windows separator marks a path too, so a bare `src\missing.ts` is exit 2, not a session lookup.
    expect((await run(["open", "src\\missing.ts"], { cwd: projectDir })).code).toBe(2);
    const outsideDir = tmp("cu-outside-");
    const o = await run(["open", outsideDir]);
    expect(o.code).toBe(1);
    expect(o.err).toContain("outside the allowed folders");
    expect(o.opened).toEqual([]);
  });
  it("no output of any command holds the token, except open --print", async () => {
    for (const argv of [["status"], ["status", "--json"], ["sessions"], ["sessions", "--json"], ["projects"], ["projects", "--json"], ["open"], ["open", sessionIds[0]!]]) {
      const r = await run(argv);
      expect(r.out + r.err, argv.join(" ")).not.toContain(token);
    }
    const bad = await run(["status"], { dir: tmp("cu-nodir-") });
    expect(bad.out + bad.err).not.toContain(token);
  });
  it("wrong token: exit 3 token rejected; --token-file works; missing file: exit 3 and no file created", async () => {
    const wrongDir = tmp("cu-wrong-");
    writeFileSync(join(wrongDir, "token"), "wrong-token-wrong-token-wrong-token\n");
    const w = await run(["status"], { dir: wrongDir });
    expect(w.code).toBe(3);
    expect(w.err).toContain("token rejected");
    const viaFile = await run(["status", "--token-file", join(dir, "token")], { dir: wrongDir });
    expect(viaFile.code).toBe(0);
    const empty = tmp("cu-empty-");
    const m = await run(["status"], { dir: empty });
    expect(m.code).toBe(3);
    expect(m.err).toContain("never started");
    expect(existsSync(join(empty, "token"))).toBe(false);
    expect(readdirSync(empty)).toEqual([]);
    const noFile = await run(["status", "--token-file", join(empty, "nope")]);
    expect(noFile.code).toBe(3);
    expect(noFile.err).toContain(`token file not found: ${join(empty, "nope")}`);
    const viaEnv = await run(["status"], { env: { PORT: String(port), AGENT_DECK_TOKEN_FILE: join(empty, "envnope") } });
    expect(viaEnv.err).toContain(`token file not found: ${join(empty, "envnope")}`);
  });
  it("no daemon: exit 3 not running; --json error on stderr", async () => {
    const r = await run(["status"], { env: { PORT: "1" } });
    expect(r.code).toBe(3);
    expect(r.err).toContain("not running");
    const j = await run(["status", "--json"], { env: { PORT: "1" } });
    expect(JSON.parse(j.err)).toMatchObject({ error: { code: "not_running" } });
    expect(j.out).toBe("");
  });
});

describe("opener failure", () => {
  it("runOpener rejects on a non-zero exit and on a missing command, resolves on 0", async () => {
    await expect(runOpener(process.execPath, ["-e", "process.exit(3)"])).rejects.toThrow(/exited with code 3/);
    await expect(runOpener("agent-deck-no-such-opener", [])).rejects.toThrow();
    await expect(runOpener(process.execPath, ["-e", "0"])).resolves.toBeUndefined();
  });
  it("open prints an error and exits 1; nothing says Opened", async () => {
    const r = await run(["open"], { openUrl: () => Promise.reject(new Error("xdg-open exited with code 3")) });
    expect(r.code).toBe(1);
    expect(r.err).toContain("cannot open a browser");
    expect(r.out).not.toContain("Opened");
    expect(r.out + r.err).not.toContain(token);
  });
});

describe("daemon.json of two daemons on one config dir", () => {
  it("the later writer wins; an earlier daemon's exit does not remove the later one's file", () => {
    const d = tmp("cu-two-");
    const releaseA = claimDaemonFile(d, { port: 5001, pid: 111, version: "x", startedAt: "a" });
    const releaseB = claimDaemonFile(d, { port: 5002, pid: 222, version: "x", startedAt: "b" });
    expect(readDaemonFile(d)?.pid).toBe(222);
    releaseA();
    expect(readDaemonFile(d)?.pid).toBe(222);
    releaseB();
    expect(existsSync(daemonFile(d))).toBe(false);
  });
});

describe("usage error of the real entry point", () => {
  it("short hint, exit 2, no daemon exit line", async () => {
    const main = join(import.meta.dirname, "../src/main.ts");
    const r = await new Promise<{ code: number; err: string }>((done) => execFile(process.execPath, ["--import", "tsx", main, "bogus"], { env: { ...process.env, XDG_CONFIG_HOME: tmp("cu-xdg-") } }, (e, _o, err) => done({ code: (e as { code?: number } | null)?.code ?? 0, err })));
    expect(r.code).toBe(2);
    expect(r.err).toContain("unknown command 'bogus'");
    expect(r.err).toContain("agent-deck --help");
    expect(r.err).not.toContain("exit, code");
    expect(r.err).not.toContain("Commands:");
  });
});

const listen = (srv: Server) => new Promise<number>((r) => srv.listen(0, "127.0.0.1", () => r((srv.address() as AddressInfo).port)));

describe("token safety (review)", () => {
  it("a live daemon.json beats a stray PORT: the other app never sees the token", async () => {
    const seen: string[] = [];
    const foreign = createServer((req, res) => (seen.push(String(req.headers.authorization)), res.writeHead(404).end()));
    const fport = await listen(foreign);
    const r = await run(["status"], { env: { PORT: String(fport) } , dir: (() => { const d = tmp("cu-live-"); writeFileSync(join(d, "token"), token); writeDaemonFile(d, { port, pid: process.pid, version: "x", startedAt: "" }); return d; })() });
    foreign.close();
    expect(r.code).toBe(0);
    expect(seen).toEqual([]);
  });
  it("the probe does not follow a redirect to another origin", async () => {
    const hits: string[] = [];
    const second = createServer((req, res) => (hits.push(String(req.headers.authorization)), res.writeHead(204).end()));
    const sport = await listen(second);
    const first = createServer((_q, res) => res.writeHead(302, { location: `http://localhost:${sport}/x` }).end());
    const fport = await listen(first);
    const r = await run(["status", "--port", String(fport)]);
    first.close();
    second.close();
    expect(r.code).toBe(3);
    expect(hits).toEqual([]);
  });
  it("a pid of another user (EPERM) is not a live daemon", () => {
    const real = process.kill;
    process.kill = ((): never => { throw Object.assign(new Error("x"), { code: "EPERM" }); }) as never;
    try {
      const d = tmp("cu-eperm-");
      writeDaemonFile(d, { port: 7001, pid: 1, version: "x", startedAt: "" });
      expect(resolvePort({ env: {}, dir: d })).toBe(4280);
    } finally {
      process.kill = real;
    }
  });
});

describe("robustness (review)", () => {
  it("a non-JSON frame rejects cleanly, nothing is uncaught", async () => {
    const http = createServer();
    new WebSocketServer({ server: http }).on("connection", (ws) => ws.send("not json"));
    const p = await listen(http);
    const uncaught: unknown[] = [];
    const h = (e: unknown) => uncaught.push(e);
    process.prependListener("uncaughtException", h);
    const r = await request(p, token, { type: "session.list" }).then(() => "resolved", (e) => (e as Error).message);
    process.off("uncaughtException", h);
    http.close();
    expect(r).toContain("not JSON");
    expect(uncaught).toEqual([]);
  });
  it("request takes a timeout: no answer within it is a timeout CtlError", async () => {
    const http = createServer();
    // Accepts the socket, never answers the request.
    new WebSocketServer({ server: http }).on("connection", () => {});
    const p = await listen(http);
    const err = await request(p, token, { type: "update.install" }, 50).then(
      () => undefined,
      (e) => e as CtlError,
    );
    http.close();
    expect(err).toBeInstanceOf(CtlError);
    expect(err).toMatchObject({ exit: 1, code: "timeout", message: expect.stringContaining("0.05 s") });
  });
  it("a crash between the write and the rename leaves the old daemon.json intact", () => {
    const d = tmp("cu-crash-");
    writeDaemonFile(d, { port: 1, pid: 5, version: "old", startedAt: "a" });
    const boom = () => { throw new Error("crash"); };
    expect(() => writeDaemonFile(d, { port: 2, pid: 6, version: "new", startedAt: "b" }, { writeFileSync, renameSync: boom as never })).toThrow("crash");
    expect(readDaemonFile(d)).toMatchObject({ port: 1, version: "old" });
  });
  it("the daemon file is written through a rename (no temp file left, no partial read)", () => {
    const d = tmp("cu-atomic-");
    writeDaemonFile(d, { port: 1, pid: 5, version: "x", startedAt: "a" });
    expect(readdirSync(d)).toEqual(["daemon.json"]);
  });
  it("a token file with two lines gives the first non-empty line", () => {
    const f = join(tmp("cu-tok-"), "token");
    writeFileSync(f, "\n  first-line  \nsecond\n");
    expect(readToken(f)).toBe("first-line");
  });
});

describe("updateLiveHub", () => {
  const dfile = (over: Partial<DaemonInfo> = {}): DaemonInfo => ({ port: 4280, pid: 1111, version: "1.2.3", startedAt: "2026-01-01T00:00:00.000Z", launcher: true, ...over });
  const withDaemon = (over: Partial<DaemonInfo> = {}) => {
    const d = tmp("cu-ulh-");
    writeFileSync(join(d, "token"), token + "\n", { mode: 0o600 });
    writeDaemonFile(d, dfile(over));
    return d;
  };
  /** A fake clock: sleep advances time at once and runs the poll hook (e.g. the old daemon exiting, a new one starting). */
  const fakeTime = (onPoll?: (n: number) => void) => {
    let t = 0;
    let n = 0;
    return { clock: () => t, sleep: async (ms: number) => (t += ms, onPoll?.(++n)) };
  };
  const run = (d: string, over: Partial<Parameters<typeof updateLiveHub>[0]> = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const ask = over.ask ?? (async () => ({ installed: "1.3.0", waitingFor: 0 }));
    return updateLiveHub({ dir: d, env: {}, stdout: (s) => out.push(s), stderr: (s) => err.push(s), alive: () => true, probe: async () => {}, ...over, ask }).then((code) => ({ code, out: out.join(""), err: err.join("") }));
  };

  it("asks the live Hub to install, then restart; active turns: prints the wait and returns 0", async () => {
    const d = withDaemon();
    const asks: [number, string, boolean][] = [];
    const r = await run(d, { ask: async (port, tok, now) => (asks.push([port, tok, now]), { installed: "9.9.9", waitingFor: 2 }) });
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(asks).toEqual([[4280, token, false]]);
    expect(r.out).toBe("Installed 9.9.9; the running Agent Deck (pid 1111) restarts when 2 session(s) are idle.\n");
  });

  it("--now passes now to update.restart, waits for the old pid to exit and the new daemon to answer /auth with the installed version", async () => {
    const d = withDaemon();
    const alive = new Set([1111]);
    const probes: [number, string][] = [];
    let sawNow: boolean | undefined;
    const time = fakeTime((n) => {
      if (n === 1) alive.delete(1111);
      if (n === 2) {
        writeDaemonFile(d, dfile({ port: 4281, pid: 2222, version: "1.3.0", startedAt: "2026-01-01T00:00:01.000Z" }));
        alive.add(2222);
      }
    });
    const r = await run(d, {
      now: true,
      ask: async (_port, _tok, now) => ((sawNow = now), { installed: "1.3.0", waitingFor: 0 }),
      alive: (pid) => alive.has(pid),
      probe: async (port, tok) => void probes.push([port, tok]),
      clock: time.clock,
      sleep: time.sleep,
      pollMs: 1,
    });
    expect(r.code).toBe(0);
    expect(sawNow).toBe(true);
    expect(probes).toEqual([[4281, token]]);
    expect(r.out).toBe("Installed 1.3.0; the Agent Deck restarted (pid 2222).\n");
  });

  it("idle: keeps waiting while the new daemon does not answer /auth yet", async () => {
    const d = withDaemon();
    const alive = new Set([1111]);
    let probes = 0;
    const time = fakeTime((n) => {
      if (n === 1) {
        alive.delete(1111);
        writeDaemonFile(d, dfile({ port: 4281, pid: 2222, version: "1.3.0", startedAt: "2026-01-01T00:00:01.000Z" }));
        alive.add(2222);
      }
    });
    const r = await run(d, {
      ask: async () => ({ installed: "1.3.0", waitingFor: 0 }),
      alive: (pid) => alive.has(pid),
      probe: async () => {
        if (++probes === 1) throw new CtlError(3, "not_running", "still starting");
      },
      clock: time.clock,
      sleep: time.sleep,
      pollMs: 1,
    });
    expect(r.code).toBe(0);
    expect(probes).toBe(2);
    expect(r.out).toBe("Installed 1.3.0; the Agent Deck restarted (pid 2222).\n");
  });

  it("a new daemon that answers but rejects the token fails at once instead of waiting out the timeout", async () => {
    const d = withDaemon();
    const alive = new Set([1111]);
    const time = fakeTime((n) => {
      if (n === 1) {
        alive.delete(1111);
        writeDaemonFile(d, dfile({ port: 4281, pid: 2222, version: "1.3.0", startedAt: "2026-01-01T00:00:01.000Z" }));
        alive.add(2222);
      }
    });
    const r = await run(d, {
      ask: async () => ({ installed: "1.3.0", waitingFor: 0 }),
      alive: (pid) => alive.has(pid),
      probe: async () => {
        throw new CtlError(3, "token_rejected", "token rejected by the daemon on 127.0.0.1:4281");
      },
      clock: time.clock,
      sleep: time.sleep,
      pollMs: 1,
      timeoutMs: 60_000,
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("token rejected");
    expect(time.clock()).toBeLessThan(60_000);
  });

  it("launcher rollback: the new daemon comes back with the old version, exit 1", async () => {
    const d = withDaemon();
    const alive = new Set([1111]);
    const time = fakeTime((n) => {
      if (n === 1) {
        alive.delete(1111);
        writeDaemonFile(d, dfile({ port: 4280, pid: 2222, version: "1.2.3", startedAt: "2026-01-01T00:00:01.000Z" }));
        alive.add(2222);
      }
    });
    const r = await run(d, {
      ask: async () => ({ installed: "1.3.0", waitingFor: 0 }),
      alive: (pid) => alive.has(pid),
      clock: time.clock,
      sleep: time.sleep,
      pollMs: 1,
    });
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toContain("installed 1.3.0, but the Agent Deck came back as 1.2.3");
    expect(r.err).toContain("rolled back");
  });

  it("open terminals only: prints the wait and returns without blocking", async () => {
    const d = withDaemon();
    const r = await run(d, { ask: async () => ({ installed: "1.3.0", waitingFor: 0, terminals: 2 }) });
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.out).toBe('Installed 1.3.0; the running Agent Deck (pid 1111) restarts when 2 open terminal(s) close; run "agent-deck update --now" to restart now.\n');
  });

  it("times out when the old daemon never exits", async () => {
    const d = withDaemon();
    const time = fakeTime();
    const r = await run(d, {
      ask: async () => ({ installed: "1.3.0", waitingFor: 0 }),
      clock: time.clock,
      sleep: time.sleep,
      pollMs: 100,
      timeoutMs: 1_000,
    });
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toContain("did not restart within 1 s");
    expect(r.err).toContain("agent-deck update --now");
  });

  it("times out when the old daemon exited and no new daemon came back", async () => {
    const d = withDaemon();
    const alive = new Set([1111]);
    const time = fakeTime((n) => {
      if (n === 1) alive.delete(1111);
    });
    const r = await run(d, {
      ask: async () => ({ installed: "1.3.0", waitingFor: 0 }),
      alive: (pid) => alive.has(pid),
      clock: time.clock,
      sleep: time.sleep,
      pollMs: 100,
      timeoutMs: 1_000,
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("did not come back within 1 s");
    expect(r.err).toContain("agent-deck start");
  });

  it.each([
    "systemctl --user restart agent-deck.service",
    'stop this Agent Deck and start it again ("agent-deck stop && agent-deck start")',
  ])("manual restart hint %j: prints it, returns 0 and does not wait", async (manual) => {
    const d = withDaemon();
    const r = await run(d, { ask: async () => ({ installed: "1.3.0", waitingFor: 0, manual }) });
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.out).toBe(`Installed 1.3.0; restart it to use it: ${manual}\n`);
  });

  it("an attach-started Hub retires: prints the attach message and returns 0 without waiting", async () => {
    const d = withDaemon({ startedBy: "attach", launcher: undefined });
    const now = await run(d, { ask: async () => ({ installed: "1.2.3", waitingFor: 0 }) });
    expect(now.code).toBe(0);
    expect(now.out).toBe("The Agent Deck started by another computer's attach (pid 1111) ends now; the next attach starts the current build.\n");
    const busy = await run(d, { ask: async () => ({ installed: "1.2.3", waitingFor: 2 }) });
    expect(busy.code).toBe(0);
    expect(busy.out).toBe("The Agent Deck started by another computer's attach (pid 1111) ends when 2 running turn(s) end; the next attach starts the current build.\n");
  });

  it("no live daemon.json: undefined, nothing asked", async () => {
    const ask = vi.fn();
    expect(await updateLiveHub({ dir: tmp("cu-ulh-"), env: {}, stdout: () => {}, stderr: () => {}, ask })).toBeUndefined();
    expect(await updateLiveHub({ dir: withDaemon(), env: {}, stdout: () => {}, stderr: () => {}, alive: () => false, ask })).toBeUndefined();
    expect(ask).not.toHaveBeenCalled();
  });

  it.each([[1, "update_unavailable"], [3, "not_running"]] as const)(
    "a Hub without an updater or not answering (exit %i, %s): undefined, so main installs directly",
    async (exit, code) => {
      const r = await run(withDaemon(), {
        ask: async () => {
          throw new CtlError(exit, code, "nope");
        },
      });
      expect(r.code).toBeUndefined();
      expect(r.err).toBe("");
    },
  );

  it("a failed install reports the daemon error and returns 1", async () => {
    const r = await run(withDaemon(), {
      ask: async () => {
        throw new CtlError(1, "update_failed", "the update tarball failed its SHA-256 check");
      },
    });
    expect(r.code).toBe(1);
    expect(r.err).toBe("agent-deck: the update tarball failed its SHA-256 check\n");
  });
});

describe("askUpdate", () => {
  const fakeHub = async (reply: (m: { type: string }) => unknown) => {
    const seen: { type: string; now?: boolean }[] = [];
    const http = createServer();
    new WebSocketServer({ server: http }).on("connection", (ws) =>
      ws.on("message", (d) => {
        const m = JSON.parse(String(d));
        seen.push({ type: m.type, ...(m.now !== undefined && { now: m.now }) });
        ws.send(JSON.stringify({ type: "reply", reqId: m.reqId, result: reply(m) }));
      }),
    );
    const p = await listen(http);
    return { p, seen, close: () => http.close() };
  };
  it("sends update.install then update.restart { now } and returns the manual hint", async () => {
    const hub = await fakeHub((m) => (m.type === "update.install" ? { installed: "9.9.9" } : { waitingFor: 0, manual: "systemctl --user restart agent-deck.service" }));
    try {
      expect(await askUpdate(hub.p, token, true)).toEqual({ installed: "9.9.9", waitingFor: 0, manual: "systemctl --user restart agent-deck.service" });
      expect(hub.seen).toEqual([{ type: "update.install" }, { type: "update.restart", now: true }]);
    } finally {
      hub.close();
    }
  });
  it("without now, omits the now flag", async () => {
    const hub = await fakeHub((m) => (m.type === "update.install" ? { installed: "9.9.9" } : { waitingFor: 2 }));
    try {
      expect(await askUpdate(hub.p, token)).toEqual({ installed: "9.9.9", waitingFor: 2 });
      expect(hub.seen).toEqual([{ type: "update.install" }, { type: "update.restart" }]);
    } finally {
      hub.close();
    }
  });
});

describe("daemon.json extra fields", () => {
  it("attach, schema and startedBy round-trip", () => {
    const d = tmp("cu-df-");
    const info = { port: 1, pid: 2, version: "v", startedAt: "a", attach: "/tmp/s.sock", schema: [1, 2] as [number, number], startedBy: "attach" as const };
    writeDaemonFile(d, info);
    expect(readDaemonFile(d)).toEqual(info);
  });
});
