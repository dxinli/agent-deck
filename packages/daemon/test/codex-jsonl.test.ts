// @module-tag contract
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { readRolloutPrefix, streamRolloutJsonl } from "../src/codex-jsonl.ts";
import { createJsonlLineSource } from "../src/tui-hooks/transcript-stream.ts";

// Compressed Codex rollout input (GH-80): concatenated zstd frames, bounded decompressed bytes/line size, bounded
// metadata prefix on rollout expansion, and corrupt-data fallback. Plain JSONL delegation stays covered by the
// Codex transcript and adapter contract tests.

const dirs: string[] = [];
const tempFile = (data: Buffer) => {
  const d = mkdtempSync(join(tmpdir(), "codex-jsonl-"));
  dirs.push(d);
  const file = join(d, "rollout-2026-12-18T00-00-00-11111111-1111-4111-8111-111111111111.jsonl.zst");
  writeFileSync(file, data);
  return file;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("compressed Codex rollout input", () => {
  it("streams concatenated zstd frames as one JSONL stream", async () => {
    const file = tempFile(
      Buffer.concat([
        zstdCompressSync(Buffer.from(JSON.stringify({ n: 1 }) + "\n")),
        zstdCompressSync(Buffer.from(JSON.stringify({ n: 2 }) + "\n")),
      ]),
    );
    const rows: unknown[] = [];
    const stats = await streamRolloutJsonl(file, ({ row }) => {
      rows.push(row);
    });
    expect(rows).toEqual([{ n: 1 }, { n: 2 }]);
    expect(stats.stopped).toBe(false);
    expect(stats.trailingRow).toBe(false);
  });

  it("caps decompressed bytes and yields only complete rows within the cap", async () => {
    const lines = Array.from({ length: 100 }, (_, i) => JSON.stringify({ n: i }) + "\n");
    const file = tempFile(zstdCompressSync(Buffer.from(lines.join(""))));
    const rows: unknown[] = [];
    const stats = await streamRolloutJsonl(
      file,
      ({ row }) => {
        rows.push(row);
      },
      { maxDecompressedBytes: 42 },
    );
    // Each `{"n":i}\n` row is 8 bytes: five complete rows fit in 42 bytes; the sixth is cut and not emitted.
    expect(rows).toEqual([0, 1, 2, 3, 4].map((n) => ({ n })));
    expect(stats.stopped).toBe(true);
  });

  it("skips a decompressed line longer than the line cap and keeps following rows", async () => {
    const data = [JSON.stringify({ a: 1 }), JSON.stringify({ big: "x".repeat(100) }), JSON.stringify({ b: 2 })].join("\n") + "\n";
    const file = tempFile(zstdCompressSync(Buffer.from(data)));
    const rows: unknown[] = [];
    await streamRolloutJsonl(
      file,
      ({ row }) => {
        rows.push(row);
      },
      { maxLineBytes: 20 },
    );
    expect(rows).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("reads a bounded decompressed prefix even when the rollout expands past the cap", async () => {
    const first = JSON.stringify({ type: "session_meta", payload: { id: "11111111-1111-4111-8111-111111111111" } });
    const body = Array.from({ length: 4000 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n");
    const file = tempFile(zstdCompressSync(Buffer.from(first + "\n" + body + "\n")));
    const cap = 128 * 1024;
    const prefix = readRolloutPrefix(file, cap);
    expect(prefix).toBeDefined();
    expect(Buffer.byteLength(prefix!, "utf8")).toBeGreaterThan(0);
    expect(Buffer.byteLength(prefix!, "utf8")).toBeLessThanOrEqual(cap);
    expect(prefix!.split("\n")[0]).toBe(first);
  });

  it("reads the whole decompressed prefix when it fits the cap", async () => {
    const first = JSON.stringify({ type: "session_meta", payload: { id: "11111111-1111-4111-8111-111111111111" } });
    const file = tempFile(zstdCompressSync(Buffer.from(first + "\n")));
    expect(readRolloutPrefix(file, 1024)).toBe(first + "\n");
  });

  it("truncates a multi-block compressed prefix to the exact byte cap in one bounded decompression", () => {
    const first = JSON.stringify({ type: "session_meta", payload: { id: "11111111-1111-4111-8111-111111111111" } });
    const body = Array.from({ length: 20_000 }, (_, i) => JSON.stringify({ type: "response_item", payload: { ordinal: i, text: `row ${i} ${"y".repeat(120)}` } })).join("\n");
    const data = Buffer.from(first + "\n" + body + "\n");
    const file = tempFile(zstdCompressSync(data));
    for (const cap of [1024, 128 * 1024 + 17, 2 * 1024 * 1024]) {
      expect(cap).toBeLessThan(data.length);
      const prefix = readRolloutPrefix(file, cap);
      expect(prefix).toBe(data.subarray(0, cap).toString("utf8"));
      expect(prefix!.split("\n")[0]).toBe(first);
    }
  });

  it("salvages a valid over-limit JSON line with bounded skeleton memory and drops corrupt over-limit lines", async () => {
    const rows: unknown[] = [];
    const source = createJsonlLineSource({ start: 0, maxLineBytes: 1024, sliceMs: 0, onRow: ({ row }) => { rows.push(row); } });
    const blob = "A".repeat(64 * 1024);
    await source.push(Buffer.from(JSON.stringify({ type: "user", text: "hello", blob }) + "\n"));
    await source.push(Buffer.from("x".repeat(64 * 1024) + "\n"));
    await source.push(Buffer.from(JSON.stringify({ type: "assistant", text: "after" }) + "\n"));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ type: "user", text: "hello" });
    expect(rows[1]).toMatchObject({ type: "assistant", text: "after" });
    expect(JSON.stringify(rows[0]).length).toBeLessThan(4096);
    expect(source.droppedOversized).toBe(1);
  });

  it("lets timers run while scanning an over-long line without a newline and recovers after the next newline", async () => {
    const rows: unknown[] = [];
    const source = createJsonlLineSource({ start: 0, maxLineBytes: 1024, sliceMs: 1, onRow: ({ row }) => { rows.push(row); } });
    let timerRan = false;
    const timer = setTimeout(() => {
      timerRan = true;
    }, 0);
    const garbage = Buffer.from("x".repeat(2 * 1024 * 1024));
    await source.push(garbage);
    await new Promise((r) => setTimeout(r, 0));
    clearTimeout(timer);
    expect(timerRan).toBe(true);
    await source.push(Buffer.from("\n" + JSON.stringify({ ok: true }) + "\n"));
    expect(rows).toEqual([{ ok: true }]);
    expect(source.droppedOversized).toBe(1);
  });

  it("reads metadata and the first prompt across concatenated compressed frames", () => {
    const meta = JSON.stringify({ type: "session_meta", payload: { id: "11111111-1111-4111-8111-111111111111" } }) + "\n";
    const prompt = JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: "first prompt" }] } } }) + "\n";
    const file = tempFile(Buffer.concat([zstdCompressSync(Buffer.from(meta)), zstdCompressSync(Buffer.from(prompt))]));
    expect(readRolloutPrefix(file, 4096)).toBe(meta + prompt);
  });

  it("degrades on corrupt compressed data instead of throwing from prefix reads or yielding rows", async () => {
    const file = tempFile(Buffer.from("not zstd at all"));
    expect(readRolloutPrefix(file)).toBeUndefined();
    await expect(streamRolloutJsonl(file, () => {})).rejects.toThrow();
  });
});
