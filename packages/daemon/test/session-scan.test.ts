// @module-tag contract
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTranscriptStampCache, FIRST_TAIL_BYTES, lastEntryTime, patchScan, transcriptStamp } from "../src/session-scan.ts";
import { clearTranscriptReaderCache, getTranscriptInfo, listTranscripts } from "../src/transcript-reader.ts";

const dirs: string[] = [];
afterEach(() => {
  clearTranscriptReaderCache();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const entry = (type: string, at: string, extra = "") => JSON.stringify({ type, cwd: "/tmp/p", sessionId: "s", timestamp: at, message: { role: type, content: "hello there" + extra } });
const config = (n = 1) => {
  const root = mkdtempSync(join(tmpdir(), "scan-"));
  dirs.push(root);
  mkdirSync(join(root, "projects", "-tmp-p"), { recursive: true });
  for (let i = 0; i < n; i++) {
    const id = `4b2c3d4e-5f60-4718-8a9b-${String(i).padStart(12, "0")}`;
    writeFileSync(join(root, "projects", "-tmp-p", `${id}.jsonl`), [entry("user", "2026-01-01T00:00:00.000Z")].join("\n") + "\n");
  }
  return root;
};
const file = (text: string) => {
  const root = mkdtempSync(join(tmpdir(), "scan-"));
  dirs.push(root);
  const f = join(root, "t.jsonl");
  writeFileSync(f, text);
  return f;
};

describe("transcript scan support", () => {
  it("transcriptStamp changes when a transcript is added, grows or is touched; undefined without the folder", async () => {
    const root = config();
    const dir = join(root, "projects");
    const stamp = async (d: string) => (await transcriptStamp(d))!;
    const a = await stamp(dir);
    expect(a.get("-tmp-p/4b2c3d4e-5f60-4718-8a9b-000000000000.jsonl")).toBeTruthy();
    const f = join(dir, "-tmp-p", "4b2c3d4e-5f60-4718-8a9b-000000000000.jsonl");
    writeFileSync(f, "{}\n{}\n");
    const b = await stamp(dir);
    expect(b).not.toEqual(a);
    utimesSync(f, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
    const c = await stamp(dir);
    expect(c).not.toEqual(b);
    writeFileSync(join(dir, "-tmp-p", "5b2c3d4e-5f60-4718-8a9b-000000000000.jsonl"), "{}\n");
    expect(await stamp(dir)).not.toEqual(c);
    expect(await transcriptStamp(join(root, "none"))).toBeUndefined();
  });

  describe("createTranscriptStampCache", () => {
    const stampOf = (n: number) => new Map([["-p/a.jsonl", `${n}:${n}`]]);

    it("reuses a walk inside the window, walks again after it, and drops the reuse on invalidate", async () => {
      let clock = 0;
      let walks = 0;
      const cache = createTranscriptStampCache({ ttlMs: 1000, now: () => clock, walk: async () => (walks++, stampOf(walks)) });
      expect(await cache.stamp("/projects")).toEqual(stampOf(1));
      clock = 999;
      expect(await cache.stamp("/projects")).toEqual(stampOf(1));
      expect(walks).toBe(1);
      clock = 1000;
      expect(await cache.stamp("/projects")).toEqual(stampOf(2));
      expect(walks).toBe(2);
      cache.invalidate();
      expect(await cache.stamp("/projects")).toEqual(stampOf(3));
      expect(walks).toBe(3);
    });

    it("shares one walk between concurrent lists", async () => {
      let walks = 0;
      let release: (() => void) | undefined;
      const cache = createTranscriptStampCache({ walk: () => (walks++, new Promise((r) => (release = () => r(stampOf(walks))))) });
      const [a, b] = [cache.stamp("/projects"), cache.stamp("/projects")];
      expect(walks).toBe(1);
      release!();
      expect(await a).toEqual(stampOf(1));
      expect(await b).toEqual(stampOf(1));
      expect(walks).toBe(1);
    });

    it("does not keep a walk that was in flight when it was invalidated", async () => {
      let walks = 0;
      const gates: (() => void)[] = [];
      const cache = createTranscriptStampCache({
        walk: () =>
          new Promise((r) => {
            const n = ++walks;
            gates.push(() => r(stampOf(n)));
          }),
      });
      const stale = cache.stamp("/projects");
      cache.invalidate();
      gates[0]!();
      await stale;
      const fresh = cache.stamp("/projects");
      expect(walks).toBe(2);
      gates[1]!();
      expect(await fresh).toEqual(stampOf(2));
    });

    it("returns undefined for a missing transcript folder", async () => {
      expect(await createTranscriptStampCache().stamp(join(tmpdir(), "no-such-projects"))).toBeUndefined();
    });
  });

  it("lastEntryTime finds the last user or assistant entry in the last 32 KB", { tags: ["regression"] }, async () => {
    const f = file(
      [entry("user", "2026-01-01T00:00:00.000Z"), entry("assistant", "2026-01-01T00:05:00.000Z"), '{"type":"last-prompt"}', '{"type":"cost-state"}', entry("attachment", "2026-01-02T00:00:00.000Z")].join("\n") + "\n",
    );
    const r = await lastEntryTime(f, 256 * 1024);
    expect(r?.at).toBe(Date.parse("2026-01-01T00:05:00.000Z"));
    const st = statSync(f);
    expect(r?.version).toBe(`${st.mtimeMs}:${st.size}`);
  });

  it("lastEntryTime reads the full tail only when the last 32 KB hold no entry", { tags: ["regression"] }, async () => {
    const filler = '{"type":"progress","n":1}\n';
    const user = entry("user", "2026-01-01T00:00:00.000Z") + "\n";
    const near = file(user + filler.repeat(Math.ceil((64 * 1024) / filler.length)));
    expect(64 * 1024).toBeGreaterThan(FIRST_TAIL_BYTES);
    expect((await lastEntryTime(near, 256 * 1024))?.at).toBe(Date.parse("2026-01-01T00:00:00.000Z"));
    const far = file(user + filler.repeat(Math.ceil((300 * 1024) / filler.length)));
    expect((await lastEntryTime(far, 256 * 1024))?.at).toBeUndefined();
    expect(await lastEntryTime(join(tmpdir(), "no-such-transcript.jsonl"), 256 * 1024)).toBeUndefined();
  });

  describe("patchScan", () => {
    const id = (n: number) => `4b2c3d4e-5f60-4718-8a9b-${String(n).padStart(12, "0")}`;
    const path = (root: string, n: number | string, folder = "-tmp-p") => join(root, "projects", folder, typeof n === "number" ? `${id(n)}.jsonl` : n);
    const at = (f: string, sec: number) => utimesSync(f, new Date(sec * 1000), new Date(sec * 1000));
    const base = async (root: string) => ({ stamp: (await transcriptStamp(join(root, "projects")))!, result: await listTranscripts(join(root, "projects")) });
    const patch = async (root: string, last: Awaited<ReturnType<typeof base>>) =>
      patchScan(last, (await transcriptStamp(join(root, "projects")))!, join(root, "projects"), (s) => getTranscriptInfo(join(root, "projects"), s));
    const list = (root: string) => listTranscripts(join(root, "projects"));

    it("gives the same list as a full scan after transcripts are added, changed and removed", async () => {
      clearTranscriptReaderCache();
      const root = config(3);
      for (let i = 0; i < 3; i++) at(path(root, i), 1_700_000_000 + i * 10);
      const last = await base(root);
      writeFileSync(path(root, 10), entry("user", "2026-02-01T00:00:00.000Z", " new") + "\n");
      at(path(root, 10), 1_700_000_100);
      writeFileSync(path(root, 11), "");
      writeFileSync(path(root, 12), JSON.stringify({ type: "user", isSidechain: true, cwd: "/tmp/p", sessionId: "s", timestamp: "2026-02-01T00:00:00.000Z", message: { role: "user", content: "side" } }) + "\n");
      writeFileSync(path(root, "not-a-uuid.jsonl"), entry("user", "2026-02-01T00:00:00.000Z") + "\n");
      writeFileSync(path(root, 1), entry("user", "2026-01-01T00:00:00.000Z") + "\n" + entry("assistant", "2026-01-01T00:00:05.000Z") + "\n");
      at(path(root, 1), 1_700_000_200);
      rmSync(path(root, 2));
      const got = await patch(root, last);
      expect(got).toHaveLength(3);
      expect(got!.map((s) => s.sessionId)).toEqual((await list(root)).map((s) => s.sessionId));
      const ids = got!.map((s) => s.sessionId);
      expect(ids).toContain(id(10));
      expect(ids).not.toContain(id(2));
      // Empty and sidechain files are touched but read as no session: the patch falls back to the full scan.
      expect(ids.filter((x) => x !== id(10))).toHaveLength(2);
    });

    it("leaves a duplicate session id and a continued-in transcript to the full scan", async () => {
      const root = config(1);
      const last = await base(root);
      mkdirSync(join(root, "projects", "-tmp-q"));
      writeFileSync(path(root, 0, "-tmp-q"), entry("user", "2026-02-01T00:00:00.000Z") + "\n");
      expect(await patch(root, last)).toBeUndefined();
      // The duplicate stays, one copy is removed.
      const dup = await base(root);
      rmSync(path(root, 0, "-tmp-q"));
      expect(await patch(root, dup)).toBeUndefined();

      clearTranscriptReaderCache();
      const root2 = config(1);
      const last2 = await base(root2);
      const A = id(20);
      const B = id(21);
      writeFileSync(path(root2, 20), entry("user", "2026-02-01T00:00:00.000Z") + "\n" + JSON.stringify({ type: "continued-in", continuedInSessionId: B }) + "\n");
      writeFileSync(path(root2, 21), JSON.stringify({ ...JSON.parse(entry("user", "2026-02-02T00:00:00.000Z")), parentUuid: null }) + "\n");
      expect(await patch(root2, last2)).toBeUndefined();
      expect((await list(root2)).map((s) => s.sessionId)).not.toContain(A);
    });
  });
});