// @module-tag user-visible
// ADR-0046: Settings Side discovery through the Hub's WebSocket + in-process sides seam: handshake gating, Self clearing,
// fingerprint merging, on-demand probing and no leakage into the normal side list.
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type ServerMessage, type SideDiscoveryResult } from "@agent-deck/protocol";
import { createProjects } from "../src/projects.ts";
import { createDaemon } from "../src/server.ts";
import { createSides, dockerSide, wslSide } from "../src/sides.ts";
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
    const listBefore = await c.request({ type: "session.list" });
    expect(listBefore.type, JSON.stringify(listBefore)).toBe("reply");
    expect((listBefore.result.sides as { id: string }[]).map((s) => s.id)).toContain("wsl:Ubuntu");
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
    const listAfter = await c.request({ type: "session.list" });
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
