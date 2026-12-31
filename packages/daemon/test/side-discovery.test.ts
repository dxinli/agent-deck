// @module-tag user-visible
// ADR-0046: Settings Side discovery through the Hub's WebSocket + in-process sides seam: handshake gating, Self clearing,
// fingerprint merging, on-demand probing and no leakage into the normal side list.
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type ServerMessage, type SideCheck, type SideDiscoveryResult, type SideListResult } from "@agent-deck/protocol";
import { createProjects } from "../src/projects.ts";
import { createDaemon } from "../src/server.ts";
import { createSides, dockerSide, wslSide, type SideProcess } from "../src/sides.ts";
import { sideTarget } from "../src/side-kinds.ts";
import type { SideHandshakeResult } from "../src/side-handshake.ts";

const dir = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const webRoot = dir("web-");
writeFileSync(join(webRoot, "index.html"), "<h1>app</h1>");
const root = dir("root-");
const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";
const FP_DEV = "d".repeat(64);
const FP_BOX = "b".repeat(64);
const FP_SELF = "c".repeat(64);

async function client(p: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${p}/ws`, [WS_PROTOCOL, TOKEN_PROTOCOL_PREFIX + token], { origin: `http://127.0.0.1:${p}` });
  const inbox: ServerMessage[] = [];
  ws.on("message", (d) => inbox.push(JSON.parse(String(d))));
  await new Promise((r) => ws.once("open", r));
  const waitFor = (pred: (m: ServerMessage) => boolean) =>
    new Promise<ServerMessage>((resolve) => {
      const t = setInterval(() => {
        const m = inbox.find(pred);
        if (m) clearInterval(t), resolve(m);
      }, 5);
    });
  const request = async (msg: object): Promise<any> => {
    const reqId = Math.random().toString(36);
    ws.send(JSON.stringify({ ...msg, reqId }));
    return waitFor((m) => (m.type === "reply" || m.type === "error") && m.reqId === reqId);
  };
  return { ws, inbox, request };
}

describe("side discovery in the Hub", () => {
  const cleanups: (() => unknown)[] = [];
  afterAll(() => cleanups.splice(0).forEach((f) => f()));

  it("side.discover hands back only reachable, non-Self candidates; merges aliases; clears saved Self; is on demand and leaves the normal list alone", async () => {
    const saves: unknown[] = [];
    const attachedWrites: string[][] = [];
    let attached = ["ssh:selfalias"];
    let sourceCalls = 0;
    const handshakeCalls: string[] = [];
    const handshakes: Record<string, SideHandshakeResult | undefined> = {
      "ssh:selfalias": { fingerprint: FP_SELF, platform: "linux", hostname: "hubbox" },
      "wsl:Ubuntu": { fingerprint: FP_SELF, platform: "linux", hostname: "hubbox" },
      "docker:dev": { fingerprint: FP_DEV, platform: "linux", hostname: "devbox", agentDeck: { version: "1.2.3", schema: [2, 2], compatible: true } },
      "docker:dev2": { fingerprint: FP_DEV, platform: "linux", hostname: "devbox" },
      "ssh:box": { fingerprint: FP_BOX, platform: "linux", hostname: "box" },
      "ssh:box-alias": { fingerprint: FP_BOX, platform: "linux", hostname: "box" },
      "ssh:down": undefined,
    };
    const sides = createSides({
      targets: [wslSide("Ubuntu"), wslSide("Kept")],
      saved: [{ id: "ssh:selfalias" }],
      save: (list) => saves.push(list),
      attached: { read: () => attached, write: (ids) => ((attached = ids), attachedWrites.push(ids)) },
      spawn: () => Promise.reject(new Error("unused")),
      candidates: async () => {
        sourceCalls += 1;
        return [wslSide("Ubuntu"), dockerSide("dev"), dockerSide("dev2"), sideTarget("ssh", "box"), sideTarget("ssh", "box-alias"), sideTarget("ssh", "selfalias"), sideTarget("ssh", "down")];
      },
      handshake: async (id) => {
        handshakeCalls.push(id);
        return handshakes[id];
      },
      selfFingerprint: async () => FP_SELF,
      discoverMs: 0,
    });
    const hub = createDaemon({ webRoot, token, roots: [root], projects: createProjects(), sides });
    await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
    const { port } = hub.address() as AddressInfo;
    cleanups.push(() => hub.close(), () => sides.close());
    const c = await client(port);
    cleanups.push(() => c.ws.close());

    // Nothing is probed until Settings asks: the Hub never background-polls uninstalled candidates.
    expect(sourceCalls).toBe(0);
    expect(handshakeCalls).toEqual([]);
    const sidesBefore = await c.request({ type: "side.list" });
    expect(sidesBefore.type, JSON.stringify(sidesBefore)).toBe("reply");
    expect((sidesBefore.result.sides as { id: string }[]).map((s) => s.id)).toContain("wsl:Ubuntu");
    // session.list is per node now: no Hub-wide discovery fields and no candidate probing.
    const listBefore = await c.request({ type: "session.list" });
    expect(listBefore.type, JSON.stringify(listBefore)).toBe("reply");
    expect(listBefore.result).not.toHaveProperty("sides");
    expect(listBefore.result).not.toHaveProperty("docker");
    expect(listBefore.result).not.toHaveProperty("ssh");
    expect(sourceCalls).toBe(0);

    const first = await c.request({ type: "side.discover" });
    expect(first.type, JSON.stringify(first)).toBe("reply");
    const discovered = first.result as SideDiscoveryResult;
    expect(discovered.candidates.map((x) => x.id)).toEqual(["docker:dev", "ssh:box"]);
    expect(discovered.candidates.some((x) => x.hostname === "hubbox")).toBe(false);
    expect(discovered.candidates[0]).toMatchObject({
      fingerprint: FP_DEV,
      platform: "linux",
      hostname: "devbox",
      agentDeck: { version: "1.2.3", schema: [2, 2], compatible: true },
      aliases: [
        { id: "docker:dev", kind: "docker", name: "dev", label: "Docker: dev" },
        { id: "docker:dev2", kind: "docker", name: "dev2", label: "Docker: dev2" },
      ],
    });
    expect(discovered.candidates[1]).toMatchObject({
      fingerprint: FP_BOX,
      hostname: "box",
      aliases: [
        { id: "ssh:box", kind: "ssh", name: "box", label: "SSH: box" },
        { id: "ssh:box-alias", kind: "ssh", name: "box-alias", label: "SSH: box-alias" },
      ],
    });
    expect(discovered.candidates[1]!.agentDeck).toBeUndefined();
    expect(sourceCalls).toBe(1);
    expect(handshakeCalls.sort()).toEqual(["docker:dev", "docker:dev2", "ssh:box", "ssh:box-alias", "ssh:down", "ssh:selfalias", "wsl:Ubuntu"]);

    // The saved Self record is cleared (both stores), and the Self target disappears from the normal list.
    expect(saves.at(-1)).toEqual([]);
    expect(attachedWrites.at(-1)).toEqual([]);
    expect(attached).toEqual([]);
    const listAfter = await c.request({ type: "side.list" });
    expect(listAfter.type).toBe("reply");
    const normalIds = (listAfter.result.sides as { id: string }[]).map((s) => s.id);
    expect(normalIds).toEqual(["local", "wsl:Kept"]);
    expect(sides.has("wsl:Ubuntu")).toBe(false);
    expect(sides.has("ssh:selfalias")).toBe(false);
    expect(sides.list().map((s) => s.id)).toEqual(["local", "wsl:Kept"]);
    // session.list did not trigger candidate handshakes.
    expect(sourceCalls).toBe(1);
    expect(handshakeCalls).toHaveLength(7);

    // Refresh (another Settings panel open) probes again on demand.
    const second = await c.request({ type: "side.discover" });
    expect(second.type).toBe("reply");
    expect((second.result as SideDiscoveryResult).candidates.map((x) => x.id)).toEqual(["docker:dev", "ssh:box"]);
    expect(sourceCalls).toBe(2);
    expect(handshakeCalls).toHaveLength(14);
  });

  it("a failed discovery replies side_discover_failed", async () => {
    const sides = createSides({
      targets: [],
      spawn: () => Promise.reject(new Error("unused")),
      candidates: async () => Promise.reject(new Error("docker exploded")),
      handshake: async () => undefined,
      selfFingerprint: async () => FP_SELF,
    });
    const hub = createDaemon({ webRoot, token, roots: [root], projects: createProjects(), sides });
    await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
    const { port } = hub.address() as AddressInfo;
    cleanups.push(() => hub.close(), () => sides.close());
    const c = await client(port);
    cleanups.push(() => c.ws.close());
    const r = await c.request({ type: "side.discover" });
    expect(r).toMatchObject({ type: "error", code: "side_discover_failed", message: "docker exploded" });
  });
});


/** A side process that says ready and answers requests with `answer`. */
function scriptedProc(answer: (m: { type: string; [k: string]: unknown }) => unknown = () => ({}), schema: [number, number] = [2, 2]): SideProcess {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const exit = new EventEmitter();
  let buf = "";
  stdin.on("data", (d) => {
    buf += d;
    const parts = buf.split("\n");
    buf = parts.pop()!;
    for (const line of parts) {
      let f: { c?: number; m?: { type: string; reqId: string } };
      try {
        f = JSON.parse(line);
      } catch {
        continue;
      }
      if (f && typeof f.c === "number" && f.m) stdout.write(JSON.stringify({ c: f.c, m: { type: "reply", reqId: f.m.reqId, result: answer(f.m) } }) + "\n");
    }
  });
  queueMicrotask(() => !stdin.destroyed && stdout.write(JSON.stringify({ ready: true, killTree: true, schema, version: "1.0.0", startedBy: "attach" }) + "\n"));
  return { stdin, stdout, stderr: new PassThrough(), kill: () => exit.emit("exit", 0), on: (e: "exit", l: (c: number | null) => void) => exit.on(e, l) } satisfies SideProcess;
}

describe("Configured Side lifecycle (ADR-0046)", () => {
  const cleanups: (() => unknown)[] = [];
  afterAll(() => cleanups.splice(0).forEach((f) => f()));

  it("a candidate blocked for tmux or no supported CLI cannot be added; a passing check saves, starts, attaches and lists it; unconfigured candidates stay hidden", async () => {
    let checkResult: SideCheck = { verdict: "blocked", reason: "tmux_missing", message: "WSL: Ubuntu has no tmux.", key: "k", facts: { reachable: true, installed: "none" } };
    const spawn = vi.fn(() => scriptedProc());
    const saves: unknown[] = [];
    const attachedWrites: string[][] = [];
    const sides = createSides({
      targets: [],
      localLabel: "Linux",
      localHostname: "hubbox",
      spawn,
      check: async () => checkResult,
      saved: [],
      save: (l) => saves.push(l),
      attached: { read: () => [], write: (ids) => attachedWrites.push(ids) },
      candidates: async () => [wslSide("Ubuntu"), dockerSide("dev")],
      handshake: async (id) => (id === "wsl:Ubuntu" ? { fingerprint: "a".repeat(64), platform: "linux", hostname: "ubox" } : { fingerprint: "b".repeat(64), platform: "linux", hostname: "dbox" }),
      selfFingerprint: async () => "c".repeat(64),
      discoverMs: 0,
    });
    const hub = createDaemon({ webRoot, token, roots: [root], projects: createProjects(), sides });
    await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
    const { port } = hub.address() as AddressInfo;
    cleanups.push(() => hub.close(), () => sides.close());
    const c = await client(port);
    cleanups.push(() => c.ws.close());

    // Local first with its hostname hint; only local until a candidate is added.
    expect(await c.request({ type: "side.list" })).toMatchObject({ type: "reply", result: { sides: [{ id: "local", label: "Linux", state: "ready", hostname: "hubbox" }] } });
    const disc = await c.request({ type: "side.discover" });
    expect(disc).toMatchObject({ type: "reply" });
    expect((disc.result as SideDiscoveryResult).candidates.map((x) => x.id)).toEqual(["wsl:Ubuntu", "docker:dev"]);

    // tmux missing: blocked and not addable (no start, no save, not listed).
    expect(await c.request({ type: "side.check", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply", result: { verdict: "blocked", reason: "tmux_missing" } });
    expect(await c.request({ type: "side.start", side: "wsl:Ubuntu", setup: "needed" })).toMatchObject({ type: "error", code: "side_failed", message: expect.stringContaining("tmux") });
    expect(spawn).not.toHaveBeenCalled();
    expect(saves).toEqual([]);
    expect((await c.request({ type: "side.list" })).result.sides.map((s: { id: string }) => s.id)).toEqual(["local"]);

    // No supported CLI is blocked the same way.
    checkResult = { verdict: "blocked", reason: "cli_missing", message: "WSL: Ubuntu has no supported CLI.", key: "k", facts: { reachable: true, installed: "none" } };
    expect(await c.request({ type: "side.check", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply", result: { verdict: "blocked", reason: "cli_missing" } });
    expect(await c.request({ type: "side.start", side: "wsl:Ubuntu", setup: "needed" })).toMatchObject({ type: "error", code: "side_failed" });
    expect(spawn).not.toHaveBeenCalled();

    // One supported CLI missing is fine: the check reports the CLIs found and the candidate can be added.
    checkResult = { verdict: "install", message: "Install agent-deck there.", key: "k", facts: { reachable: true, installed: "none", tmux: "tmux 3.4", clis: { claude: "2.0.0" } } };
    expect(await c.request({ type: "side.check", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply", result: { verdict: "install", facts: { tmux: "tmux 3.4", clis: { claude: "2.0.0" } } } });
    expect(await c.request({ type: "side.prefs", side: "wsl:Ubuntu", start: true })).toMatchObject({ type: "reply", result: {} });
    expect(await c.request({ type: "side.start", side: "wsl:Ubuntu", setup: "needed" })).toMatchObject({ type: "reply", result: {} });
    expect(spawn).toHaveBeenCalledTimes(1);
    await expect.poll(() => sides.list().find((s) => s.id === "wsl:Ubuntu")?.state).toBe("ready");
    const listed = await c.request({ type: "side.list" });
    expect(listed).toMatchObject({ type: "reply" });
    expect((listed.result as SideListResult).sides.map((s) => s.id)).toEqual(["local", "wsl:Ubuntu"]);
    expect((listed.result as SideListResult).sides[1]).toMatchObject({ id: "wsl:Ubuntu", state: "ready", autoStart: true });
    expect(saves.at(-1)).toMatchObject([{ id: "wsl:Ubuntu" }]);
    // The other, unconfigured candidate stays out of the normal list; the configured one is no longer an Add candidate.
    expect((await c.request({ type: "side.list" })).result.sides.map((s: { id: string }) => s.id)).toEqual(["local", "wsl:Ubuntu"]);
    expect(((await c.request({ type: "side.discover" })).result as SideDiscoveryResult).candidates.map((x) => x.id)).toEqual(["docker:dev"]);
  });

  it("a saved blocked Side stays in Settings and is not auto-started; Retry starts it after the dependency is fixed; old schema Sides show an update row", async () => {
    let checkResult: SideCheck = { verdict: "blocked", reason: "tmux_missing", message: "WSL: Ubuntu has no tmux.", key: "k", facts: { reachable: true, installed: "none" } };
    const spawn = vi.fn(() => scriptedProc());
    const sides = createSides({
      targets: [wslSide("Ubuntu")],
      localLabel: "Linux",
      spawn,
      check: async () => checkResult,
      saved: [{ id: "wsl:Ubuntu" }],
      save: () => {},
      attached: { read: () => [], write: () => {} },
    });
    const hub = createDaemon({ webRoot, token, roots: [root], projects: createProjects(), sides });
    await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
    const { port } = hub.address() as AddressInfo;
    cleanups.push(() => hub.close(), () => sides.close());
    const c = await client(port);
    cleanups.push(() => c.ws.close());

    const row = () => sides.list().find((s) => s.id === "wsl:Ubuntu")!;
    await expect.poll(() => row().blocked?.reason).toBe("tmux_missing");
    expect(spawn).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ state: "off", autoStart: true, blocked: { reason: "tmux_missing", message: expect.stringContaining("tmux") } });
    expect((await c.request({ type: "side.list" })).result.sides[1]).toMatchObject({ id: "wsl:Ubuntu", state: "off", blocked: { reason: "tmux_missing" } });

    // Still blocked on Retry: stays off, nothing spawned.
    expect(await c.request({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "error", code: "side_failed", message: expect.stringContaining("tmux") });
    expect(spawn).not.toHaveBeenCalled();

    // Dependency fixed: Retry starts and clears the blocked reason.
    checkResult = { verdict: "installed", key: "k", facts: { reachable: true, installed: "current", tmux: "tmux 3.4", clis: { claude: "2.0.0" } } };
    expect(await c.request({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply", result: {} });
    expect(spawn).toHaveBeenCalledTimes(1);
    await expect.poll(() => row().state).toBe("ready");
    expect(row().blocked).toBeUndefined();

    // A configured Side that speaks an old frame schema is a mismatch row: Settings shows Update there.
    const old = createSides({ targets: [wslSide("Old")], spawn: () => scriptedProc(() => ({}), [1, 1]), saved: [{ id: "wsl:Old" }], save: () => {}, attached: { read: () => [], write: () => {} }, version: "2.0.0" });
    await expect.poll(() => old.list().find((s) => s.id === "wsl:Old")?.state).toBe("error");
    expect(old.list().find((s) => s.id === "wsl:Old")).toMatchObject({ state: "error", mismatch: { remoteOlder: true, localSchema: [2, 2], remoteSchema: [1, 1] } });
    old.close();
  });

  it("Remove Side clears saved, attached and connection but keeps Hub labels and project overrides; re-adding restores remote data", async () => {
    const sessionId = "9d1e2f3a-4b5c-4d6e-8f70-81a2b3c4d5e9";
    const cwd = "/work/remote";
    const answer = (m: { type: string }) => (m.type === "session.list" ? { sessions: [{ id: sessionId, cwd, lastActivity: 1 }], projects: [cwd], recentProjects: [] } : {});
    const saves: unknown[] = [];
    let attached: string[] = [];
    const spawned: SideProcess[] = [];
    const sides = createSides({
      targets: [wslSide("Ubuntu")],
      localLabel: "Linux",
      spawn: () => {
        const p = scriptedProc(answer);
        spawned.push(p);
        return p;
      },
      saved: [{ id: "wsl:Ubuntu" }],
      save: (l) => saves.push(l),
      attached: { read: () => [...attached], write: (ids) => (attached = ids) },
      discoverMs: 0,
    });
    const hub = createDaemon({ webRoot, token, roots: [root], projects: createProjects(), sides });
    await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
    const { port } = hub.address() as AddressInfo;
    cleanups.push(() => hub.close(), () => sides.close());
    const c = await client(port);
    cleanups.push(() => c.ws.close());

    await expect.poll(() => sides.list().find((s) => s.id === "wsl:Ubuntu")?.state).toBe("ready");
    // Hub labels and project overrides for the Side.
    expect(
      await c.request({ type: "settings.set", patch: { labels: { projects: {}, sides: { "wsl:Ubuntu": { name: "Lab" } } }, projects: { overrides: { "wsl:Ubuntu": { "/work/remote": { cli: "codex" } } } } } }),
    ).toMatchObject({ type: "reply" });
    // A Side's sessions arrive only through its own per-node list; the Hub's own list stays local.
    expect((await c.request({ type: "session.list", side: "wsl:Ubuntu" })).result.sessions.map((s: { id: string }) => s.id)).toContain(sessionId);
    expect((await c.request({ type: "session.list" })).result.sessions.map((s: { id: string }) => s.id)).not.toContain(sessionId);

    expect(await c.request({ type: "side.remove", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply", result: {} });
    expect(saves.at(-1)).toEqual([]);
    expect(attached).toEqual([]);
    expect(sides.list().map((s) => s.id)).toEqual(["local"]);
    expect((await c.request({ type: "side.list" })).result.sides.map((s: { id: string }) => s.id)).toEqual(["local"]);
    expect((await c.request({ type: "session.list" })).result.sessions.map((s: { id: string }) => s.id)).not.toContain(sessionId);
    // The removed Side is disconnected: its list is not served from a cache.
    expect(await c.request({ type: "session.list", side: "wsl:Ubuntu" })).toMatchObject({ type: "error", code: "side_not_ready" });
    // Hub-side labels and overrides stay.
    const got = await c.request({ type: "settings.get" });
    expect(got.result.settings.labels.sides["wsl:Ubuntu"]).toEqual({ name: "Lab" });
    expect(got.result.settings.projects.overrides["wsl:Ubuntu"]).toEqual({ "/work/remote": { cli: "codex" } });
    expect(await c.request({ type: "side.remove", side: "wsl:Nope" })).toMatchObject({ type: "error", code: "unknown_side" });

    // Re-adding the same machine saves, starts and sees its remote sessions again.
    expect(await c.request({ type: "side.prefs", side: "wsl:Ubuntu", start: true })).toMatchObject({ type: "reply" });
    expect(await c.request({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
    await expect.poll(() => sides.list().find((s) => s.id === "wsl:Ubuntu")?.state).toBe("ready");
    expect(spawned.length).toBeGreaterThanOrEqual(2);
    expect((await c.request({ type: "session.list", side: "wsl:Ubuntu" })).result.sessions.map((s: { id: string }) => s.id)).toContain(sessionId);
    expect((await c.request({ type: "session.list" })).result.sessions.map((s: { id: string }) => s.id)).not.toContain(sessionId);
  });
});
