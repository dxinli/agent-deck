// @module-tag user-visible
// @module-tag contract
// The daemon lifecycle protocol (daemon.stop / daemon.restart) through createDaemon's real dispatch: the reply goes out
// first, then the lifecycle callback runs; systemd-managed and non-launcher restarts are refused; closeClients() closes
// sockets only and stopAll() closes the TUI manager (saving the registry, never killing tmux sessions).
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type ServerMessage } from "@agent-deck/protocol";
import { createDaemon } from "../src/server.ts";
import type { Conn } from "../src/server.ts";
import type { DaemonLifecycle } from "../src/daemon-context.ts";
import type { DaemonInfo } from "../src/ctl/daemon-file.ts";

const token = "lifecycle-token_for_tests_abcdefghijklmnop";
const root = realpathSync(mkdtempSync(join(tmpdir(), "cu-life-")));

/** The TUI manager seam: every close is recorded; nothing touches tmux. */
const fakeTui = (calls: string[]) =>
  ({
    create: async () => ({ session: {} }),
    attach: async () => ({ scrollback: "", cols: 80, rows: 24, flush: () => {} }),
    detach: () => {},
    detachAll: () => {},
    terminal: () => undefined,
    list: () => [],
    dismissedConversationIds: () => new Set(),
    hook: () => "ok",
    transcript: async () => ({ parts: [] }),
    context: async () => ({}),
    transcriptMedia: async () => ({ code: "not_found", message: "no image" }),
    image: () => ({ code: "not_found", message: "no image" }),
    attachImage: () => undefined,
    hooksReady: () => {},
    sessionCwd: () => undefined,
    start: async () => {},
    ready: Promise.resolve(),
    restart: async () => ({ session: {} }),
    rename: () => {},
    delete: async () => {},
    onFifoChunk: () => {},
    close: () => calls.push("tui.close"),
    closeProcess: () => calls.push("tui.closeProcess"),
    adapter: {},
  }) as never;

type Frame = ServerMessage & { reqId?: string };

/** A connection through the daemon's accept seam, with no socket or port (tests). */
function fakeConn() {
  const sent: Frame[] = [];
  const conn = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    send: (data: string) => void sent.push(JSON.parse(data) as Frame),
    close: () => void ((conn.readyState = 3), conn.emit("close", 1000)),
    terminate: () => void ((conn.readyState = 3), conn.emit("close", 1000)),
    ping: () => {},
  });
  return { conn, sent };
}

function daemon(lifecycle: DaemonLifecycle, calls: string[] = []) {
  const http = createDaemon({ webRoot: root, roots: [root], token, privateDir: mkdtempSync(join(tmpdir(), "cu-life-state-")), lifecycle, tui: fakeTui(calls) });
  const { conn, sent } = fakeConn();
  http.accept(conn as unknown as Conn);
  const request = async (msg: { type: string }) => {
    const reqId = `life-${Math.random().toString(36).slice(2)}`;
    conn.emit("message", { ...msg, reqId });
    await vi.waitFor(() => expect(sent.some((m) => m.reqId === reqId)).toBe(true));
    return sent.find((m) => m.reqId === reqId)!;
  };
  return { http, conn, sent, request };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

describe("daemon lifecycle protocol", () => {
  it("daemon.stop replies {} before triggering the lifecycle stop", async () => {
    const stop = vi.fn();
    const restart = vi.fn();
    const d = daemon({ stop, restart, managedBySystemd: false, launcher: false, attached: false });
    try {
      expect(await d.request({ type: "daemon.stop" })).toMatchObject({ type: "reply", result: {} });
      await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
      expect(restart).not.toHaveBeenCalled();
    } finally {
      d.http.close();
    }
  });

  it("daemon.restart without the launcher answers restart_unavailable and never restarts", async () => {
    const restart = vi.fn();
    const d = daemon({ stop: vi.fn(), restart, managedBySystemd: false, launcher: false, attached: false });
    try {
      const r = await d.request({ type: "daemon.restart" });
      expect(r).toMatchObject({ type: "error", code: "restart_unavailable" });
      await settle();
      expect(restart).not.toHaveBeenCalled();
    } finally {
      d.http.close();
    }
  });

  it("daemon.restart under the launcher replies {} and triggers the lifecycle restart", async () => {
    const stop = vi.fn();
    const restart = vi.fn();
    const d = daemon({ stop, restart, managedBySystemd: false, launcher: true, attached: false });
    try {
      expect(await d.request({ type: "daemon.restart" })).toMatchObject({ type: "reply", result: {} });
      await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
      expect(stop).not.toHaveBeenCalled();
    } finally {
      d.http.close();
    }
  });

  it("an attach-started daemon refuses restart with restart_unavailable even when a launcher marked it", async () => {
    const restart = vi.fn();
    const d = daemon({ stop: vi.fn(), restart, managedBySystemd: false, launcher: true, attached: true });
    try {
      const r = await d.request({ type: "daemon.restart" });
      expect(r).toMatchObject({ type: "error", code: "restart_unavailable" });
      await settle();
      expect(restart).not.toHaveBeenCalled();
    } finally {
      d.http.close();
    }
  });

  it("a systemd-managed daemon refuses both commands and names the systemctl commands to run", async () => {
    const stop = vi.fn();
    const restart = vi.fn();
    const d = daemon({ stop, restart, managedBySystemd: true, launcher: true, attached: false });
    try {
      const a = await d.request({ type: "daemon.stop" });
      const b = await d.request({ type: "daemon.restart" });
      expect(a).toMatchObject({ type: "error", code: "managed_by_systemd" });
      expect((a as { message?: string }).message).toContain("systemctl --user stop agent-deck.service");
      expect(b).toMatchObject({ type: "error", code: "managed_by_systemd" });
      expect((b as { message?: string }).message).toContain("systemctl --user restart agent-deck.service");
      await settle();
      expect(stop).not.toHaveBeenCalled();
      expect(restart).not.toHaveBeenCalled();
    } finally {
      d.http.close();
    }
  });

  it("closeClients closes connected clients without touching the TUI manager", () => {
    const calls: string[] = [];
    const d = daemon({ stop: vi.fn(), restart: vi.fn(), managedBySystemd: false, launcher: false, attached: false }, calls);
    try {
      d.http.closeClients();
      expect(d.conn.readyState).not.toBe(d.conn.OPEN);
      expect(calls).toEqual([]);
    } finally {
      d.http.close();
    }
  });

  it("stopAll closes the TUI manager (saving the registry) and never kills tmux sessions", async () => {
    const calls: string[] = [];
    const d = daemon({ stop: vi.fn(), restart: vi.fn(), managedBySystemd: false, launcher: false, attached: false }, calls);
    try {
      await d.http.stopAll();
      expect(calls).toEqual(["tui.close"]);
    } finally {
      d.http.close();
    }
  });
});

/** The real entry point (main.ts); these tests spawn it and use real sockets (no real Claude/Codex/pi binaries run). */
const main = join(import.meta.dirname, "../src/main.ts");
const dirs: string[] = [];
afterEach(() => void dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

async function startMain(env: Record<string, string> = {}, args: string[] = []) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "cu-lc-")));
  dirs.push(home);
  const cfg = join(home, "cfg");
  const dir = join(cfg, "agent-deck");
  // CI runners are systemd services and inherit INVOCATION_ID; only the explicit systemd test sets it below.
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AGENT_DECK_") && k !== "INVOCATION_ID"));
  const child = spawn(process.execPath, ["--import", "tsx", main, "--no-open", "--port", "0", ...args], {
    env: { ...cleanEnv, HOME: home, XDG_CONFIG_HOME: cfg, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (b) => (out += b));
  child.stderr.on("data", (b) => (err += b));
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  const waitFor = async (ok: () => boolean, what: string) => {
    for (let i = 0; i < 300; i++) {
      if (ok()) return;
      if (child.exitCode !== null) throw new Error(`daemon exited ${child.exitCode} while waiting for ${what}: ${err}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`timed out waiting for ${what}: ${err}`);
  };
  // The listen callback writes daemon.json, then the non-TTY startup summary (no token, no QR).
  await waitFor(() => existsSync(join(dir, "daemon.json")) && out.includes("agent-deck open --print"), "the daemon to start");
  const info = JSON.parse(readFileSync(join(dir, "daemon.json"), "utf8")) as DaemonInfo;
  const token = readFileSync(join(dir, "token"), "utf8").trim();
  const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { origin: `http://127.0.0.1:${info.port}` });
  await new Promise<void>((resolve, reject) => (ws.once("open", resolve), ws.once("error", reject)));
  const request = (msg: { type: string }) =>
    new Promise<Frame>((resolve) => {
      const reqId = `main-${Math.random().toString(36).slice(2)}`;
      const onMessage = (data: unknown) => {
        const m = JSON.parse(String(data)) as Frame;
        if (m.reqId !== reqId) return;
        ws.off("message", onMessage);
        resolve(m);
      };
      ws.on("message", onMessage);
      ws.send(JSON.stringify({ ...msg, reqId }));
    });
  const kill = async () => {
    try {
      ws.terminate();
    } catch {}
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  };
  return { child, out: () => out, err: () => err, info, token, dir, ws, request, exited, waitFor, kill };
}

describe("daemon lifecycle in a real daemon process", () => {
  it("starts without printing the token or pairing URL on a non-TTY; daemon.stop replies and exits 0", async () => {
    const p = await startMain();
    try {
      expect(p.out()).not.toContain(p.token);
      expect(p.out()).not.toContain("Pair a browser: open http");
      expect(p.info.origins).toEqual([`http://127.0.0.1:${p.info.port}`]);
      expect(await p.request({ type: "daemon.stop" })).toMatchObject({ type: "reply", result: {} });
      expect(await p.exited).toBe(0);
      expect(existsSync(join(p.dir, "daemon.json"))).toBe(false);
    } finally {
      await p.kill();
    }
  });

  it("records the configured HTTPS hostname first in daemon.json origins", async () => {
    const p = await startMain({}, ["--hostname", "app.example.com"]);
    try {
      expect(p.info.origins).toEqual(["https://app.example.com", `http://127.0.0.1:${p.info.port}`]);
    } finally {
      await p.kill();
    }
  });

  it("daemon.restart replies and exits 75 under the launcher; daemon.json records launcher", async () => {
    const p = await startMain({ AGENT_DECK_LAUNCHER: "1" });
    try {
      expect(p.info).toMatchObject({ launcher: true });
      expect(await p.request({ type: "daemon.restart" })).toMatchObject({ type: "reply", result: {} });
      expect(await p.exited).toBe(75);
    } finally {
      await p.kill();
    }
  });

  it("an attach-started daemon never records launcher (even with AGENT_DECK_LAUNCHER=1) and refuses daemon.restart", async () => {
    const p = await startMain({ AGENT_DECK_STARTED_BY: "attach", AGENT_DECK_LAUNCHER: "1" });
    try {
      expect(p.info).toMatchObject({ startedBy: "attach" });
      expect(p.info).not.toHaveProperty("launcher");
      expect(await p.request({ type: "daemon.restart" })).toMatchObject({ type: "error", code: "restart_unavailable" });
      await new Promise((r) => setTimeout(r, 200));
      expect(p.child.exitCode).toBeNull();
    } finally {
      await p.kill();
    }
  });

  it("a systemd-managed daemon refuses stop and restart and keeps running; daemon.json records managedBy", async () => {
    const p = await startMain({ INVOCATION_ID: "0123456789abcdef0123456789abcdef" });
    try {
      expect(p.info).toMatchObject({ managedBy: "systemd" });
      expect(await p.request({ type: "daemon.stop" })).toMatchObject({ type: "error", code: "managed_by_systemd" });
      expect(await p.request({ type: "daemon.restart" })).toMatchObject({ type: "error", code: "managed_by_systemd" });
      await new Promise((r) => setTimeout(r, 200));
      expect(p.child.exitCode).toBeNull();
    } finally {
      await p.kill();
    }
  });

  it.skipIf(process.platform === "win32")("SIGTERM runs the graceful stop and exits 128 + SIGTERM, removing daemon.json", async () => {
    const p = await startMain();
    try {
      p.child.kill("SIGTERM");
      expect(await p.exited).toBe(143);
      expect(existsSync(join(p.dir, "daemon.json"))).toBe(false);
    } finally {
      await p.kill();
    }
  });
});

describe("WebSocket keepalive pinger", () => {
  const pingerDaemon = (pingMs: number) => {
    const http = createDaemon({
      webRoot: root,
      roots: [root],
      token,
      privateDir: mkdtempSync(join(tmpdir(), "cu-life-ping-")),
      lifecycle: { stop: vi.fn(), restart: vi.fn(), managedBySystemd: false, launcher: false, attached: false } as never,
      tui: fakeTui([]),
      pingMs,
    });
    const { conn, sent } = fakeConn();
    http.accept(conn as unknown as Conn);
    return { http, conn, sent };
  };

  it("keeps a connection whose bufferedAmount is slowly draining, and drops a dead one only after two silent ticks", async () => {
    vi.useFakeTimers();
    const d = pingerDaemon(1000);
    try {
      // Tick 1 only records the baseline (initial ponged state counts as alive); slow drain is not terminated.
      d.conn.bufferedAmount = 10_000;
      await vi.advanceTimersByTimeAsync(1000);
      for (const b of [8000, 6000, 4000, 2000]) {
        d.conn.bufferedAmount = b;
        await vi.advanceTimersByTimeAsync(1000);
        expect(d.conn.readyState, `buffered ${b}`).toBe(1);
      }
      // A fresh dead connection with constant backlog survives the first silent tick, then is terminated after the second.
      const dead = pingerDaemon(1000);
      dead.conn.bufferedAmount = 500;
      await vi.advanceTimersByTimeAsync(1000); // baseline tick
      await vi.advanceTimersByTimeAsync(1000); // first silent tick
      expect(dead.conn.readyState).toBe(1);
      await vi.advanceTimersByTimeAsync(1000); // second consecutive silent tick
      expect(dead.conn.readyState).toBe(3);
      dead.http.close();
    } finally {
      d.http.close();
      vi.useRealTimers();
    }
  });

  it("counts an upstream message in the period as liveness and still terminates after two consecutive silent ticks", async () => {
    vi.useFakeTimers();
    const d = pingerDaemon(1000);
    try {
      d.conn.bufferedAmount = 500;
      await vi.advanceTimersByTimeAsync(1000); // baseline tick
      d.conn.emit("message", Buffer.from(JSON.stringify({ type: "ping", reqId: "m1" })));
      await vi.advanceTimersByTimeAsync(1000); // message in the period: kept
      expect(d.conn.readyState).toBe(1);
      await vi.advanceTimersByTimeAsync(1000); // one silent tick after the message
      expect(d.conn.readyState).toBe(1);
      await vi.advanceTimersByTimeAsync(1000); // second consecutive silent tick
      expect(d.conn.readyState).toBe(3);
    } finally {
      d.http.close();
      vi.useRealTimers();
    }
  });
});
