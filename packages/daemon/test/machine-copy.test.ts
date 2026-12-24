// @module-tag user-visible
// @module-tag contract
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { ServerMessage } from "@agent-deck/protocol";
import { createRouter, createSides, wslSide, type SideProcess } from "../src/sides.ts";

describe("cross-Side Filesystem copy (ADR 0015)", () => {
  type Answer = (m: { type: string; [k: string]: unknown }) => { result?: unknown; code?: string; message?: string };
  function scripted(answer: Answer, log: unknown[]): SideProcess {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const exit = new EventEmitter();
    let buf = "";
    stdin.on("data", (d) => {
      buf += d;
      const parts = buf.split("\n");
      buf = parts.pop()!;
      for (const line of parts) {
        const f = JSON.parse(line) as { c: number; m?: { type: string; reqId: string } };
        if (!f.m) continue;
        log.push(f.m);
        const a = answer(f.m);
        const m =
          a.code !== undefined
            ? { type: "error", reqId: f.m.reqId, code: a.code, message: a.message ?? "" }
            : { type: "reply", reqId: f.m.reqId, result: a.result ?? {} };
        stdout.write(JSON.stringify({ c: f.c, m }) + "\n");
      }
    });
    stdout.write(JSON.stringify({ ready: true, schema: [1, 1], version: "1.0.0" }) + "\n");
    return { stdin, stdout, stderr: new PassThrough(), kill: () => {}, on: (e, l) => exit.on(e, l) };
  }

  const setup = async (src: Answer, dst: Answer, started = ["wsl:Ubuntu", "wsl:Debian"]) => {
    const srcLog: { type: string; [k: string]: unknown }[] = [];
    const dstLog: { type: string; [k: string]: unknown }[] = [];
    const s = createSides({
      targets: [wslSide("Ubuntu"), wslSide("Debian")],
      discoverMs: 0,
      discover: async () => [],
      spawn: (id) => (id === "wsl:Ubuntu" ? scripted(src, srcLog as unknown[]) : scripted(dst, dstLog as unknown[])),
    });
    await s.refresh();
    for (const id of started) await s.start(id);
    const sent: ServerMessage[] = [];
    const router = createRouter({
      sides: s,
      send: (m) => sent.push(m),
      local: async () => {},
      localCall: async (m) => ({ type: "reply", reqId: m.reqId, result: {} }),
      isLocalSession: async () => false,
    });
    const copy = async (msg: Record<string, unknown>) => {
      sent.length = 0;
      await router.handle({ type: "machine.copy", reqId: "r1", side: "wsl:Ubuntu", ...msg } as never);
      // A same-Side copy is forwarded to its Side and answers asynchronously.
      for (let i = 0; i < 200 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 1));
      return sent[0]!;
    };
    return { s, copy, srcLog, dstLog };
  };

  it("walks and streams the source through the Hub to the target Side, preserving the reqId", async () => {
    const { s, copy, srcLog, dstLog } = await setup(
      (m) =>
        m.type === "machine.walk"
          ? { result: { entries: [{ rel: "", kind: "file", size: 3, mode: 0o644 }], bytes: 3 } }
          : m.type === "machine.readChunk"
            ? { result: { data: Buffer.from("abc").toString("base64"), size: 3 } }
            : { code: "bad_request" },
      () => ({ result: {} }),
    );
    const r = await copy({ from: "/src/a.txt", to: "/dst/a.txt", toSide: "wsl:Debian" });
    expect(r).toMatchObject({ type: "reply", reqId: "r1", result: { path: "/dst/a.txt" } });
    expect(srcLog.find((m) => m.type === "machine.walk")).toMatchObject({ side: "wsl:Ubuntu", path: "/src/a.txt" });
    expect(dstLog.find((m) => m.type === "machine.writeChunk")).toMatchObject({ side: "wsl:Debian", path: "/dst/a.txt", offset: 0, data: Buffer.from("abc").toString("base64") });
    s.close();
  });

  it("rejects a source tree with a symbolic link and sends no write to the target", async () => {
    const { s, copy, dstLog } = await setup(
      (m) =>
        m.type === "machine.walk"
          ? { result: { entries: [{ rel: "", kind: "dir", size: 0, mode: 0o755 }, { rel: "l", kind: "link", size: 0, mode: 0o777 }], bytes: 0 } }
          : { result: {} },
      () => ({ result: {} }),
    );
    expect(await copy({ from: "/src", to: "/dst", toSide: "wsl:Debian" })).toMatchObject({ type: "error", code: "not_a_file" });
    expect(dstLog).toHaveLength(0);
    s.close();
  });

  it("passes a target exists error through and never deletes the existing destination", async () => {
    const { s, copy, dstLog } = await setup(
      (m) =>
        m.type === "machine.walk"
          ? { result: { entries: [{ rel: "", kind: "dir", size: 0, mode: 0o755 }], bytes: 0 } }
          : { result: {} },
      (m) => (m.type === "machine.create" ? { code: "exists", message: "already exists" } : { result: {} }),
    );
    expect(await copy({ from: "/src", to: "/dst", toSide: "wsl:Debian" })).toMatchObject({ type: "error", code: "exists" });
    expect(dstLog.some((m) => m.type === "machine.delete")).toBe(false);
    s.close();
  });

  it("rolls back everything it created in reverse order when a later write fails, keeping the original error", async () => {
    let writes = 0;
    const { s, copy, dstLog } = await setup(
      (m) =>
        m.type === "machine.walk"
          ? {
              result: {
                entries: [
                  { rel: "", kind: "dir", size: 0, mode: 0o755 },
                  { rel: "sub", kind: "dir", size: 0, mode: 0o755 },
                  { rel: "a.txt", kind: "file", size: 1, mode: 0o644 },
                  { rel: "sub/b.txt", kind: "file", size: 1, mode: 0o644 },
                ],
                bytes: 2,
              },
            }
          : m.type === "machine.readChunk"
            ? { result: { data: Buffer.from("x").toString("base64"), size: 1 } }
            : { result: {} },
      (m) => (m.type === "machine.writeChunk" && ++writes === 2 ? { code: "fs_error", message: "disk full" } : { result: {} }),
    );
    expect(await copy({ from: "/src", to: "/dst", toSide: "wsl:Debian" })).toMatchObject({ type: "error", code: "fs_error", message: "disk full" });
    const deleted = dstLog.filter((m) => m.type === "machine.delete").map((m) => m.path);
    expect(deleted).toEqual(["/dst/a.txt", "/dst/sub", "/dst"]);
    s.close();
  });

  it("refuses an unknown or not-ready target Side without implicitly starting it", async () => {
    const { s, copy } = await setup(
      (m) => (m.type === "machine.walk" ? { result: { entries: [{ rel: "", kind: "dir", size: 0, mode: 0o755 }], bytes: 0 } } : { result: {} }),
      () => ({ result: {} }),
      ["wsl:Ubuntu"],
    );
    expect(await copy({ from: "/src", to: "/dst", toSide: "wsl:Nope" })).toMatchObject({ type: "error", code: "unknown_side" });
    expect(await copy({ from: "/src", to: "/dst", toSide: "wsl:Debian" })).toMatchObject({ type: "error", code: "side_not_ready" });
    expect(s.wslReady("Debian")).toBeUndefined();
    s.close();
  });

  it("a `toSide` equal to the source Side is an ordinary same-Side copy, not a Hub transfer", async () => {
    const { s, copy, srcLog } = await setup(
      () => ({ result: { path: "/dst/a.txt" } }),
      () => ({ result: {} }),
    );
    expect(await copy({ from: "/src/a.txt", to: "/dst/a.txt", toSide: "wsl:Ubuntu" })).toMatchObject({ type: "reply", result: { path: "/dst/a.txt" } });
    expect(srcLog.some((m) => m.type === "machine.copy")).toBe(true);
    s.close();
  });
});
