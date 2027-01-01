// @module-tag contract
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CODEX_MISSING_HINT, codexBin, findCodexBin } from "../../src/codex-bin.ts";
import { codexStartCommand, createCodexAdapter, meetsCodexBaseline } from "../../src/cli/codex.ts";
import type { CliVersionRun } from "../../src/cli/adapter.ts";
import { quote } from "../../src/tui-session/quote.ts";
import { zstdCompressSync } from "node:zlib";

const dirs: string[] = [];
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
const flockAvailable = !spawnSync("flock", ["--version"], { stdio: "ignore" }).error;
const spawned: ChildProcess[] = [];
const stopHolder = async (p: ChildProcess) => {
  if (p.exitCode === null && p.signalCode === null) {
    const done = new Promise<void>((resolve) => p.once("exit", () => resolve()));
    p.kill("SIGKILL");
    await done;
  }
  spawned.splice(spawned.indexOf(p), 1);
};
afterEach(async () => {
  for (const p of spawned.splice(0)) await stopHolder(p);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ID = "aaaaaaaa-1111-2222-3333-444444444444";
const ID2 = "bbbbbbbb-1111-2222-3333-444444444444";
const CHILD = "cccccccc-1111-2222-3333-444444444444";
const PNG_BYTES = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

const ok = (stdout: string): Promise<CliVersionRun> => Promise.resolve({ status: 0, stdout, stderr: "" });

const writeRollout = (home: string, id: string, cwd: string, o: { meta?: Record<string, unknown>; firstPrompt?: string; mtime?: number } = {}) => {
  const day = join(home, "sessions", "2026", "12", "18");
  mkdirSync(day, { recursive: true });
  const file = join(day, `rollout-2026-12-18T00-00-00-${id}.jsonl`);
  const lines = [
    JSON.stringify({ type: "session_meta", payload: { id, cwd, thread_source: "user", source: "cli", ...o.meta } }),
    ...(o.firstPrompt
      ? [JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "input_text", text: o.firstPrompt }] } } })]
      : []),
  ];
  writeFileSync(file, lines.join("\n") + "\n");
  if (o.mtime !== undefined) utimesSync(file, o.mtime / 1000, o.mtime / 1000);
  return file;
};

describe("Codex binary resolution", () => {
  it("prefers CODEX_UI_CODEX_BIN and otherwise finds an executable codex on PATH", () => {
    const root = temp("codex-bin-");
    const dir = join(root, "bin");
    mkdirSync(dir);
    const file = join(dir, process.platform === "win32" ? "codex.exe" : "codex");
    writeFileSync(file, "#!/bin/sh\n");
    if (process.platform !== "win32") chmodSync(file, 0o755);
    const env = { PATH: dir } as NodeJS.ProcessEnv;
    expect(findCodexBin(env, process.platform)).toBe(file);
    expect(codexBin(env, process.platform)).toBe(file);
    const override = join(root, "custom-codex");
    writeFileSync(override, "");
    expect(findCodexBin({ ...env, CODEX_UI_CODEX_BIN: override }, process.platform)).toBe(override);
  });

  it("ignores non-executable files and reports codex_missing with an install hint", () => {
    const root = temp("codex-bin-");
    const dir = join(root, "bin");
    mkdirSync(dir);
    const file = join(dir, "codex");
    writeFileSync(file, "not executable");
    if (process.platform !== "win32") chmodSync(file, 0o644);
    if (process.platform !== "win32") expect(findCodexBin({ PATH: dir }, process.platform)).toBeUndefined();
    expect(() => codexBin({ PATH: join(root, "empty") }, process.platform)).toThrow(/not installed|CODEX_UI_CODEX_BIN/);
    const adapter = createCodexAdapter({ codexBin: () => join(root, "missing") });
    expect(adapter.resolveBinary()).toMatchObject({ code: "codex_missing", message: expect.stringContaining(CODEX_MISSING_HINT) });
  });
});

describe("Codex launch command", () => {
  it("starts the interactive TUI with --no-daemon in the recorded cwd for a new session, with no driver subcommand", () => {
    const cmd = codexStartCommand({ cwd: "/p/a b", bin: "/usr/local/bin/codex", cliSessionId: ID });
    expect(cmd).toBe(`unset PATH; exec "$SHELL" -lic ${quote("cd '/p/a b' && exec '/usr/local/bin/codex' --no-daemon")}`);
    expect(cmd).toContain("--no-daemon");
    expect(cmd).not.toContain("--json");
    expect(cmd).not.toContain("app-server");
    expect(cmd).not.toContain("acp");
    expect(cmd).not.toContain(" resume ");
    expect(cmd).not.toContain("codex' exec");
  });

  it("exports the per-session hook guard env var when the adapter installed hooks (GH-52)", () => {
    const cmd = codexStartCommand({ cwd: "/p/a b", bin: "/usr/local/bin/codex", cliSessionId: ID, env: { CODEX_UI_HOOK_SESSION: ID } });
    expect(cmd).toBe(`unset PATH; export CODEX_UI_HOOK_SESSION='${ID}'; exec "$SHELL" -lic ${quote("cd '/p/a b' && exec '/usr/local/bin/codex' --no-daemon")}`);
    expect(cmd.indexOf("export CODEX_UI_HOOK_SESSION")).toBeLessThan(cmd.indexOf("exec \"$SHELL\""));
  });

  it("exports the Project's Codex account API key into the launch command (account switching)", () => {
    const adapter = createCodexAdapter({
      codexBin: () => "/usr/local/bin/codex",
      envFor: (cwd): Record<string, string> => (cwd === "/p/a b" ? { CODEX_API_KEY: "sk-test'key" } : {}),
    });
    const cmd = adapter.launchCommand({ cwd: "/p/a b", bin: "/usr/local/bin/codex", sessionId: ID, cliSessionId: ID });
    expect(cmd).toContain("export CODEX_API_KEY='sk-test'\\''key'");
    expect(cmd).toContain("/usr/local/bin/codex");
    expect(cmd).toContain("--no-daemon");
    expect(adapter.launchCommand({ cwd: "/p/other", bin: "/usr/local/bin/codex", sessionId: ID, cliSessionId: ID })).not.toContain("CODEX_API_KEY");
  });

  it("resumes with `codex --no-daemon resume -C <recorded-cwd> <id>`", () => {
    const cmd = codexStartCommand({ cwd: "/p/a b", bin: "/usr/local/bin/codex", cliSessionId: ID, resume: true });
    expect(cmd).toBe(`unset PATH; exec "$SHELL" -lic ${quote(`cd '/p/a b' && exec '/usr/local/bin/codex' --no-daemon resume -C '/p/a b' '${ID}'`)}`);
    expect(codexStartCommand({ cwd: "/p", bin: "codex", cliSessionId: ID2, resume: ID2 })).toBe(`unset PATH; exec "$SHELL" -lic ${quote(`cd '/p' && exec 'codex' --no-daemon resume -C '/p' '${ID2}'`)}`);
    const fresh = codexStartCommand({ cwd: "/p", bin: "codex", cliSessionId: ID, resume: "new" });
    expect(fresh).toContain("--no-daemon");
    expect(fresh).not.toContain(" resume ");
  });
});

describe("Codex preflight", () => {
  const preflight = async (version: string, features = "hooks stable true\n") =>
    createCodexAdapter({
      codexBin: () => process.execPath,
      versionRun: () => ok(version),
      featuresRun: () => ok(features),
    }).preflight!(process.execPath);

  it("accepts codex-cli >= 0.179.0 when hooks is stable and enabled", async () => {
    expect(meetsCodexBaseline("0.179.0")).toBe(true);
    expect(meetsCodexBaseline("0.179.1")).toBe(true);
    expect(meetsCodexBaseline("1.0.0")).toBe(true);
    expect(meetsCodexBaseline("0.178.9")).toBe(false);
    expect(meetsCodexBaseline("0.179.0-alpha.1")).toBe(false);
    expect(await preflight("codex-cli 0.179.0\n")).toBeUndefined();
  });

  it("refuses a version below the spike baseline or an unreadable version", async () => {
    expect(await preflight("codex-cli 0.178.0\n")).toMatchObject({ code: "codex_version_unsupported", message: />= 0\.179\.0/ });
    expect(await preflight("codex-cli 0.179.0-alpha.1\n")).toMatchObject({ code: "codex_version_unsupported" });
    const bad = createCodexAdapter({ versionRun: async () => ({ status: 1, stdout: "", stderr: "x" }), featuresRun: () => ok("hooks stable true\n") });
    expect(await bad.preflight!(process.execPath)).toMatchObject({ code: "codex_version_unsupported" });
  });

  it("refuses a CLI whose hooks feature is not stable and enabled or whose features list fails", async () => {
    expect(await preflight("codex-cli 0.179.0\n", "hooks stable false\n")).toMatchObject({ code: "codex_hooks_unsupported", message: /hooks stable/ });
    expect(await preflight("codex-cli 0.179.0\n", "hooks under development true\n")).toMatchObject({ code: "codex_hooks_unsupported" });
    expect(await preflight("codex-cli 0.179.0\n", "other stable true\n")).toMatchObject({ code: "codex_hooks_unsupported" });
    const failing = createCodexAdapter({ versionRun: () => ok("codex-cli 0.179.0\n"), featuresRun: async () => ({ status: 1, stdout: "", stderr: "boom" }) });
    expect(await failing.preflight!(process.execPath)).toMatchObject({ code: "codex_hooks_unsupported" });
  });
});

describe("Codex rollouts, titles and holders", () => {
  it("reads main rollouts only, excludes subagent children, and titles from session_index then the first user prompt", async () => {
    const home = temp("codex-home-");
    const cwd = temp("codex-cwd-");
    writeRollout(home, ID, cwd, { firstPrompt: "Explain this repo" });
    writeRollout(home, CHILD, cwd, { meta: { thread_source: "subagent" }, firstPrompt: "child" });
    writeRollout(home, ID2, cwd, { meta: { source: { subagent: { thread_spawn: { depth: 1 } } } }, firstPrompt: "child 2" });
    const adapter = createCodexAdapter({ codexHome: home });
    const listed = await adapter.transcript.list();
    expect(listed.map((t) => t.sessionId)).toEqual([ID]);
    expect(listed[0]).toMatchObject({ summary: "Explain this repo", cwd, firstPrompt: "Explain this repo" });
    expect(await adapter.transcript.find(CHILD, cwd)).toBeUndefined();

    writeFileSync(join(home, "session_index.jsonl"), JSON.stringify({ id: ID, thread_name: "Indexed title", updated_at: 1 }) + "\n");
    expect((await adapter.transcript.list())[0]).toMatchObject({ sessionId: ID, summary: "Indexed title" });
    expect(await adapter.transcript.info(ID, { cwd })).toMatchObject({ summary: "Indexed title" });
  });

  it("reuses the parsed session_index titles without re-reading an unchanged index file", async () => {
    const home = temp("codex-index-");
    const cwd = temp("codex-index-cwd-");
    const file = writeRollout(home, ID, cwd, { firstPrompt: "Fallback prompt" });
    const index = join(home, "session_index.jsonl");
    writeFileSync(index, JSON.stringify({ id: ID, thread_name: "First title" }) + "\n");
    let indexStats = 0;
    let indexReads = 0;
    const adapter = createCodexAdapter({
      codexHome: home,
      fs: {
        statSync: (p) => {
          if (p === index) indexStats++;
          return statSync(p);
        },
        readFileSync: (p, encoding) => {
          if (p === index) indexReads++;
          return readFileSync(p, encoding);
        },
      },
    });
    for (let i = 0; i < 4; i++) expect(await adapter.transcript.info(ID, { cwd })).toMatchObject({ summary: "First title" });
    expect(indexReads).toBe(1);
    expect(indexStats).toBeGreaterThanOrEqual(4);
    const reader = adapter.transcript.reader!;
    expect(await reader.title({ file, id: ID, cwd })).toBe("First title");
    expect(await reader.title({ file, id: ID, cwd })).toBe("First title");
    expect(indexReads).toBe(1);
    expect(indexStats).toBeGreaterThanOrEqual(6);

    // A changed fingerprint reloads the index and serves the new title; unchanged queries reuse that map too.
    writeFileSync(index, JSON.stringify({ id: ID, thread_name: "Renamed index title" }) + "\n");
    expect(await adapter.transcript.info(ID, { cwd })).toMatchObject({ summary: "Renamed index title" });
    expect(indexReads).toBe(2);
    expect(await reader.title({ file, id: ID, cwd })).toBe("Renamed index title");
    expect(indexReads).toBe(2);
  });

  it("caches a located rollout path and backs off unknown ids for 5s", async () => {
    const home = temp("codex-locate-");
    const cwd = temp("codex-locate-cwd-");
    const sessionsDir = join(home, "sessions");
    const file = writeRollout(home, ID, cwd, { firstPrompt: "hi" });
    const missing = "ffffffff-1111-2222-3333-444444444444";
    let clock = 10_000;
    let scans = 0;
    const adapter = createCodexAdapter({
      codexHome: home,
      now: () => clock,
      fs: {
        readdirSync: ((p: string, o?: { withFileTypes?: boolean }) => {
          if (p === sessionsDir) scans++;
          return o?.withFileTypes ? readdirSync(p, { withFileTypes: true }) : readdirSync(p);
        }) as never,
      },
    });
    expect(adapter.transcript.file(cwd, ID)).toBe(file);
    const afterKnown = scans;
    expect(afterKnown).toBeGreaterThan(0);
    expect(adapter.transcript.file(cwd, ID)).toBe(file);
    expect(adapter.transcript.exists(cwd, ID)).toBe(true);
    expect(scans).toBe(afterKnown);

    expect(adapter.transcript.file(cwd, missing)).toBeUndefined();
    const afterMissing = scans;
    expect(afterMissing).toBe(afterKnown + 1);
    clock += 4_999;
    expect(adapter.transcript.file(cwd, missing)).toBeUndefined();
    expect(adapter.transcript.exists(cwd, missing)).toBe(false);
    expect(scans).toBe(afterMissing);

    const late = writeRollout(home, missing, cwd, { firstPrompt: "late" });
    clock += 1;
    expect(adapter.transcript.file(cwd, missing)).toBe(late);
    const afterLate = scans;
    expect(afterLate).toBe(afterMissing + 1);
    expect(adapter.transcript.file(cwd, missing)).toBe(late);
    expect(scans).toBe(afterLate);

    // A vanished cached path invalidates and rescans instead of sticking to a removed file.
    rmSync(late);
    expect(adapter.transcript.file(cwd, missing)).toBeUndefined();
    expect(scans).toBe(afterLate + 1);
  });

  it("lists, stamps, patches and owns compressed .jsonl.zst rollouts, ignoring corrupt compressed files", async () => {
    const home = temp("codex-home-");
    const cwd = temp("codex-cwd-");
    const day = join(home, "sessions", "2026", "12", "18");
    mkdirSync(day, { recursive: true });
    const writeCompressed = (id: string, prompt: string, stamp = "00-00-00") => {
      const file = join(day, `rollout-2026-12-18T${stamp}-${id}.jsonl.zst`);
      const lines = [
        JSON.stringify({ type: "session_meta", payload: { id, cwd, thread_source: "user", source: "cli" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "input_text", text: prompt }] } } }),
      ];
      writeFileSync(file, zstdCompressSync(Buffer.from(lines.join("\n") + "\n")));
      return file;
    };
    const file = writeCompressed(ID, "Compressed prompt");
    const CORRUPT = "dddddddd-1111-2222-3333-444444444444";
    writeFileSync(join(day, `rollout-2026-12-18T01-00-00-${CORRUPT}.jsonl.zst`), "not zstd at all");
    const adapter = createCodexAdapter({ codexHome: home });

    const listed = await adapter.transcript.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ sessionId: ID, summary: "Compressed prompt", firstPrompt: "Compressed prompt", cwd, filePath: file });
    expect(adapter.transcript.file(cwd, ID)).toBe(file);
    expect(adapter.transcript.exists(cwd, ID)).toBe(true);
    expect(adapter.transcript.ownsPath(file, cwd, ID)).toBe(true);
    expect(await adapter.transcript.find(ID, cwd)).toEqual({ file, cwd });
    const s1 = await adapter.transcript.stamp();
    expect(s1 && [...s1.keys()].find((k) => k.endsWith(`${ID}.jsonl.zst`))).toBeDefined();

    // Patch picks up a new compressed rollout without dropping the existing row or tripping over the corrupt file.
    const ID3 = "eeeeeeee-1111-2222-3333-444444444444";
    const file3 = writeCompressed(ID3, "second compressed", "02-00-00");
    const s2 = await adapter.transcript.stamp();
    const patched = await adapter.transcript.patch({ stamp: s1!, result: listed }, s2!);
    expect(patched?.find((t) => t.sessionId === ID3)).toMatchObject({ summary: "second compressed", firstPrompt: "second compressed", filePath: file3 });
    expect(patched?.find((t) => t.sessionId === ID)).toMatchObject({ summary: "Compressed prompt", filePath: file });
    expect(patched?.some((t) => t.sessionId === CORRUPT)).toBe(false);

    // session_index title wins for a compressed rollout too.
    writeFileSync(join(home, "session_index.jsonl"), JSON.stringify({ id: ID, thread_name: "Compressed index title", updated_at: 1 }) + "\n");
    expect((await adapter.transcript.list()).find((t) => t.sessionId === ID)).toMatchObject({ summary: "Compressed index title" });
  });

  it("excludes a rollout with parent_thread_id and falls back to the file UUID when session_meta has no id", async () => {
    const home = temp("codex-home-");
    const cwd = temp("codex-cwd-");
    writeRollout(home, CHILD, cwd, { meta: { parent_thread_id: ID }, firstPrompt: "child" });
    const day = join(home, "sessions", "2026", "12", "18");
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, `rollout-2026-12-18T00-00-00-${ID2}.jsonl`), JSON.stringify({ type: "session_meta", payload: { cwd } }) + "\n");
    const adapter = createCodexAdapter({ codexHome: home });
    expect((await adapter.transcript.list()).map((t) => t.sessionId)).toEqual([ID2]);
  });

  it("detects active holders from thread-writer-locks by non-blocking flock, never by file existence", async () => {
    if (!flockAvailable) return;
    const home = temp("codex-home-");
    const cwd = temp("codex-cwd-");
    writeRollout(home, ID, cwd);
    const locksDir = join(home, "thread-writer-locks");
    mkdirSync(locksDir, { recursive: true });
    const live = join(locksDir, `${ID}.lock`);
    const stale = join(locksDir, `${ID2}.lock`);
    const missing = join(locksDir, `${CHILD}.lock`);
    writeFileSync(live, "");
    writeFileSync(stale, "");
    chmodSync(live, 0o444);
    const before = statSync(live);
    // No lock table seam: the probe must detect the flock without depending on /proc/locks.
    const adapter = createCodexAdapter({ codexHome: home, procLocksPath: join(home, "missing-proc-locks") });
    // A lock file left behind by a dead process is not held.
    expect(adapter.liveHolders().size).toBe(0);
    expect(existsSync(missing)).toBe(false);

    const holder = spawn("flock", ["-F", live, "sleep", "30"], { stdio: "ignore" });
    spawned.push(holder);
    try {
      const deadline = Date.now() + 2000;
      while (!adapter.liveHolders().has(ID)) {
        if (Date.now() > deadline) throw new Error("flock holder did not take the lock");
        await new Promise((r) => setTimeout(r, 10));
      }
      const holders = adapter.liveHolders();
      expect(holders.has(ID)).toBe(true);
      expect(holders.has(ID2)).toBe(false);
      expect(holders.get(ID)).toEqual({ sdk: false });
      const after = statSync(live);
      expect({ size: after.size, mtimeMs: after.mtimeMs, ctimeMs: after.ctimeMs, ino: after.ino }).toEqual({ size: before.size, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs, ino: before.ino });
      expect(readdirSync(locksDir).sort()).toEqual([`${ID}.lock`, `${ID2}.lock`]);
    } finally {
      await stopHolder(holder);
    }
    await vi.waitFor(() => expect(adapter.liveHolders().size).toBe(0), { timeout: 2_000 });
    expect(existsSync(missing)).toBe(false);
  });

  it("reads FLOCK inodes from a lock table whose device numbers contain hex letters", { tags: ["regression"] }, () => {
    const home = temp("codex-home-");
    const cwd = temp("codex-cwd-");
    writeRollout(home, ID, cwd);
    const locksDir = join(home, "thread-writer-locks");
    mkdirSync(locksDir, { recursive: true });
    const lock = join(locksDir, `${ID}.lock`);
    writeFileSync(lock, "");
    const ino = statSync(lock).ino;
    const table = join(home, "proc-locks");
    writeFileSync(table, `1: FLOCK  ADVISORY  WRITE 4321 00:1a:${ino} 0 EOF\n2: POSIX  ADVISORY  WRITE 4322 00:1a:${ino + 1} 0 EOF\n`);
    let tableReads = 0;
    const adapter = createCodexAdapter({
      codexHome: home,
      procLocksPath: table,
      fs: {
        readFileSync: (p, encoding) => {
          if (p === table) tableReads++;
          return readFileSync(p, encoding);
        },
      },
    });
    expect(adapter.liveHolders().get(ID)).toEqual({ sdk: false });
    expect(tableReads).toBe(1);
    expect(adapter.liveHolders().get(ID)).toEqual({ sdk: false });
    expect(tableReads).toBe(2);
  });

  it("probes the holder fallback asynchronously in bounded batches and serves a coalesced snapshot", async () => {
    const home = temp("codex-holders-async-");
    const locksDir = join(home, "thread-writer-locks");
    mkdirSync(locksDir, { recursive: true });
    const ids = [ID, ID2, CHILD, "dddddddd-1111-2222-3333-444444444444", "eeeeeeee-1111-2222-3333-444444444444", "ffffffff-1111-2222-3333-444444444444"];
    for (const id of ids) writeFileSync(join(locksDir, `${id}.lock`), "");
    let active = 0;
    let maxActive = 0;
    let probes = 0;
    const adapter = createCodexAdapter({
      codexHome: home,
      procLocksPath: join(home, "missing-proc-locks"),
      now: () => 1_000,
      flockTimeoutMs: 500,
      flock: async (path) => {
        probes++;
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 15));
        active--;
        return path.endsWith(`${ID}.lock`);
      },
    });
    expect(adapter.liveHolders().size).toBe(0);
    adapter.liveHolders();
    adapter.liveHolders();
    await vi.waitFor(() => expect(adapter.liveHolders().get(ID)).toEqual({ sdk: false }), { timeout: 500 });
    expect(adapter.liveHolders().get(ID2)).toBeUndefined();
    expect(probes).toBe(ids.length);
    expect(maxActive).toBeLessThanOrEqual(4);
    expect(maxActive).toBeGreaterThan(1);
    expect(await adapter.transcript.probe!.heldBy("/cwd", ID)).toBe(true);
    expect(probes).toBe(ids.length);
  });

  it("times out a hanging flock fallback probe without wedging the snapshot", async () => {
    const home = temp("codex-holders-timeout-");
    const locksDir = join(home, "thread-writer-locks");
    mkdirSync(locksDir, { recursive: true });
    writeFileSync(join(locksDir, `${ID2}.lock`), "");
    let clock = 1_000;
    let hang = true;
    let calls = 0;
    const adapter = createCodexAdapter({
      codexHome: home,
      procLocksPath: join(home, "missing-proc-locks"),
      now: () => clock,
      flockTimeoutMs: 20,
      flock: async (path) => {
        calls++;
        if (hang) return new Promise(() => {});
        return path.endsWith(`${ID2}.lock`);
      },
    });
    adapter.liveHolders();
    await new Promise((r) => setTimeout(r, 60));
    expect(adapter.liveHolders().size).toBe(0);
    clock += 150;
    hang = false;
    adapter.liveHolders();
    await vi.waitFor(() => expect(adapter.liveHolders().get(ID2)).toEqual({ sdk: false }), { timeout: 500 });
    expect(calls).toBe(2);
  });

  it("discovers a new conversation first from the lock file, then from its rollout, and follows a /clear to the new id", async () => {
    const home = temp("codex-home-");
    const cwd = temp("codex-cwd-");
    const adapter = createCodexAdapter({ codexHome: home });
    const discover = adapter.discover!;
    const now = Date.now();
    const snap = discover.snapshot(cwd);
    const base = { cwd, since: now - 10_000, snapshot: snap, current: ID, claimed: () => false };
    expect(await discover.find(base)).toBeUndefined();

    const locksDir = join(home, "thread-writer-locks");
    mkdirSync(locksDir, { recursive: true });
    writeFileSync(join(locksDir, `${ID2}.lock`), "");
    expect(await discover.find(base)).toEqual({ cliSessionId: ID2 });

    const rollout = writeRollout(home, ID2, cwd, { firstPrompt: "hi" });
    expect(await discover.find(base)).toEqual({ cliSessionId: ID2, transcriptPath: rollout });
    expect(await discover.find({ ...base, claimed: (id) => id === ID2 })).toBeUndefined();

    // /clear: the current ID becomes ID2 and a new rollout appears for CHILD.
    const clearFile = writeRollout(home, CHILD, cwd, { firstPrompt: "fresh" });
    expect(await discover.find({ ...base, current: ID2 })).toEqual({ cliSessionId: CHILD, transcriptPath: clearFile });
  });

  it("does not adopt a new lock whose rollout belongs to another cwd", { tags: ["regression"] }, async () => {
    const home = temp("codex-home-");
    const cwd = temp("codex-cwd-");
    const other = temp("codex-other-");
    const adapter = createCodexAdapter({ codexHome: home });
    const discover = adapter.discover!;
    const now = Date.now();
    const base = { cwd, since: now - 10_000, snapshot: discover.snapshot(cwd), current: ID, claimed: () => false };

    const locksDir = join(home, "thread-writer-locks");
    mkdirSync(locksDir, { recursive: true });
    writeFileSync(join(locksDir, `${ID2}.lock`), "");
    writeRollout(home, ID2, other, { firstPrompt: "elsewhere" });
    expect(await discover.find(base)).toBeUndefined();

    // A lock with no rollout yet still works (the launch-time hint before the first prompt).
    writeFileSync(join(locksDir, `${CHILD}.lock`), "");
    expect(await discover.find(base)).toEqual({ cliSessionId: CHILD });
  });

  it("resolves resume targets: fresh, newest in cwd, skipping claimed/held conversations, then stored by id across directories", async () => {
    const home = temp("codex-home-");
    const cwd = temp("codex-cwd-");
    const other = temp("codex-other-");
    let clock = 1_000_000;
    const adapter = createCodexAdapter({ codexHome: home, now: () => clock });
    const rt = { cwd, stored: ID, fresh: false, createdAt: 1_000_000, newId: () => ID2 };
    expect(await adapter.transcript.resumeTarget({ ...rt, fresh: true })).toEqual({ cliSessionId: ID2, resumed: false, reason: "fresh" });
    expect(await adapter.transcript.resumeTarget(rt)).toEqual({ cliSessionId: ID2, resumed: false, reason: "no-file" });

    writeRollout(home, ID, cwd);
    expect(await adapter.transcript.resumeTarget(rt)).toMatchObject({ cliSessionId: ID, resumed: true });
    const claimed = writeRollout(home, CHILD, cwd);
    expect(await adapter.transcript.resumeTarget({ ...rt, claimed: (id) => id === CHILD })).toMatchObject({ cliSessionId: ID, resumed: true });
    expect(await adapter.transcript.resumeTarget({ ...rt, held: async (id) => id === CHILD })).toMatchObject({ cliSessionId: ID, resumed: true });
    writeRollout(home, ID2, other);
    expect(await adapter.transcript.resumeTarget({ ...rt, cwd: other, stored: undefined })).toMatchObject({ cliSessionId: ID2, resumed: true, reason: "newest" });
    const empty = temp("codex-empty-");
    // The stored id's rollout lives under another cwd (the record moved directories): still resolvable by id once the
    // 5s negative lookup window expires.
    clock += 5_000;
    expect(await adapter.transcript.resumeTarget({ ...rt, cwd: empty, stored: ID })).toEqual({ cliSessionId: ID, resumed: true, reason: "stored" });
    // A stored id with no rollout anywhere reports no-file (a fresh id, never --resume <unknown>).
    const missing = "ffffffff-1111-2222-3333-444444444444";
    expect(await adapter.transcript.resumeTarget({ ...rt, cwd: empty, stored: missing })).toMatchObject({ cliSessionId: ID2, resumed: false, reason: "no-file" });
    expect(await adapter.transcript.resumeTarget({ ...rt, cwd: empty, stored: undefined })).toMatchObject({ cliSessionId: ID2, resumed: false, reason: "fresh" });
    expect(await adapter.transcript.file(cwd, ID)).toBeDefined();
  });

  it("reports transcript.names/ownership from rollout metadata", async () => {
    const home = temp("codex-home-");
    const cwd = temp("codex-cwd-");
    const file = writeRollout(home, ID, cwd, { firstPrompt: "hello" });
    const adapter = createCodexAdapter({ codexHome: home });
    expect(adapter.transcript.available).toBe(true);
    expect(adapter.transcript.file(cwd, ID)).toBe(file);
    expect(adapter.transcript.exists(cwd, ID)).toBe(true);
    expect(adapter.transcript.exists(cwd, ID2)).toBe(false);
    expect(adapter.transcript.ownsPath(file, cwd, ID)).toBe(true);
    expect(adapter.transcript.ownsPath(file, cwd, ID2)).toBe(false);
    expect(await adapter.transcript.probe!.heldByAny(cwd, ID)).toBe(false);
  });

  it("locates a validated Codex clipboard image for a pasted-image marker, picks the marker occurrence, and rejects paths outside its image storage", async () => {
    const home = temp("codex-home-");
    const cwd = temp("codex-cwd-");
    const imageDir = temp("codex-images-");
    const img = join(imageDir, "codex-clipboard-AbC123.png");
    const img2 = join(imageDir, "codex-clipboard-Two222.png");
    const other = join(imageDir, "not-a-clipboard-image.png");
    const outside = join(temp("codex-outside-"), "codex-clipboard-Out999.png");
    const linked = join(imageDir, "codex-clipboard-Link99.png");
    for (const p of [img, img2, other, outside]) writeFileSync(p, PNG_BYTES);
    try {
      symlinkSync(outside, linked);
    } catch {}
    const file = writeRollout(home, ID, cwd, { firstPrompt: "look" });
    const row = (ordinal: number, payload: unknown) => JSON.stringify({ timestamp: "2026-12-18T00:00:00.000Z", ordinal, type: "response_item", payload });
    appendFileSync(
      file,
      [
        row(1, {
          type: "message",
          id: "msg_img",
          role: "user",
          content: [
            { type: "input_text", text: `<image name=[Image #1] path="${img}">` },
            { type: "input_text", text: `<image name=[Image #2] path="${other}">` },
            { type: "input_text", text: `<image name=[Image #3] path="${outside}">` },
            { type: "input_text", text: `</image>`, },
          ],
        }),
        // A second turn reuses marker number #1 with a different Codex clipboard file.
        row(2, {
          type: "message",
          id: "msg_img2",
          role: "user",
          content: [{ type: "input_text", text: `<image name=[Image #1] path="${img2}">` }],
        }),
        row(3, {
          type: "message",
          id: "msg_link",
          role: "user",
          content: [{ type: "input_text", text: `<image name=[Image #4] path="${linked}">` }],
        }),
      ].join("\n") + "\n",
    );
    const adapter = createCodexAdapter({ codexHome: home, imageBases: [imageDir] });
    expect(adapter.findImage(cwd, ID, 1)).toEqual({ path: realpathSync(img2), root: realpathSync(imageDir) });
    expect(adapter.findImage(cwd, ID, 1, 0)).toEqual({ path: realpathSync(img), root: realpathSync(imageDir) });
    expect(adapter.findImage(cwd, ID, 1, 1)).toEqual({ path: realpathSync(img2), root: realpathSync(imageDir) });
    expect(adapter.findImage(cwd, ID, 1, 2)).toBeUndefined();
    expect(adapter.findImage(cwd, ID, 2)).toBeUndefined();
    expect(adapter.findImage(cwd, ID, 3)).toBeUndefined();
    expect(adapter.findImage(cwd, ID, 3, 0)).toBeUndefined();
    expect(adapter.findImage(cwd, ID, 4)).toBeUndefined();
    expect(adapter.findImage(cwd, ID, 4, 0)).toBeUndefined();
    expect(adapter.findImage(cwd, ID2, 1)).toBeUndefined();
  });

  it("previews uploaded images for unsubmitted [Image #N] markers until the prompt is submitted", () => {
    const home = temp("codex-home-");
    const cwd = temp("codex-cwd-");
    const uploadDir = temp("codex-uploads-");
    const files = join(uploadDir, "u-AbCdEf");
    mkdirSync(files, { recursive: true });
    const png = join(files, "shot.png");
    const png2 = join(files, "other.png");
    writeFileSync(png, PNG_BYTES);
    writeFileSync(png2, PNG_BYTES);
    const adapter = createCodexAdapter({ codexHome: home });
    const attach = adapter.attachImage!;
    const ctx = { sessionId: "s1", cliSessionId: ID, cwd, uploadDir };
    expect(attach(png, ctx)).toEqual({ input: `'${png}' ` });
    expect(adapter.findImage(cwd, ID, 1, undefined, { sessionId: "s1", uploadDir })).toEqual({ path: realpathSync(png), root: realpathSync(uploadDir) });
    expect(adapter.findImage(cwd, ID, 2, undefined, { sessionId: "s1", uploadDir })).toBeUndefined();
    expect(attach(png2, ctx)).toEqual({ input: `'${png2}' ` });
    expect(adapter.findImage(cwd, ID, 2, undefined, { sessionId: "s1", uploadDir })).toEqual({ path: realpathSync(png2), root: realpathSync(uploadDir) });
    // Submitting clears the pending prompt: the rollout owns marker resolution from then on.
    adapter.hooks.parse({ hook_event_name: "UserPromptSubmit", session_id: ID, cwd });
    expect(adapter.findImage(cwd, ID, 1, undefined, { sessionId: "s1", uploadDir })).toBeUndefined();
  });

  it("prepares an uploaded image path for Codex with shell quoting and refuses unsupported files", () => {
    const dir = temp("codex-attach-");
    const plain = join(dir, "shot.png");
    const spaced = join(dir, "Screenshot 2026 'x'.png");
    const jpeg = join(dir, "photo.jpeg");
    const gif = join(dir, "anim.gif");
    const webp = join(dir, "photo.webp");
    const linked = join(dir, "link.png");
    writeFileSync(plain, PNG_BYTES);
    writeFileSync(spaced, PNG_BYTES);
    writeFileSync(jpeg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]));
    writeFileSync(gif, Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1"));
    writeFileSync(webp, Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]));
    try {
      symlinkSync(plain, linked);
    } catch {}
    const text = join(dir, "notes.txt");
    const bmp = join(dir, "image.bmp");
    const fake = join(dir, "fake.png");
    writeFileSync(text, "not an image");
    writeFileSync(bmp, PNG_BYTES);
    writeFileSync(fake, "not an image");
    const adapter = createCodexAdapter({ codexHome: temp("codex-home-") });
    const attach = adapter.attachImage!;
    // Codex's TUI parses shell-style quotes; always quoting handles spaces and quotes (verified against real 0.179.0).
    expect(attach(plain)).toEqual({ input: `'${plain}' ` });
    expect(attach(spaced)).toEqual({ input: `'${spaced.replaceAll("'", "'\\''")}' ` });
    expect(attach(jpeg)).toEqual({ input: `'${jpeg}' ` });
    expect(attach(gif)).toEqual({ input: `'${gif}' ` });
    expect(attach(webp)).toEqual({ input: `'${webp}' ` });
    for (const bad of [text, bmp, fake, linked]) {
      const out = attach(bad);
      expect(out).toMatchObject({ code: "image_unsupported" });
      expect("message" in out && out.message).toMatch(/PNG, JPEG, GIF or WebP|image/i);
    }
    expect(attach(join(dir, "missing.png"))).toMatchObject({ code: "image_unsupported" });
    expect(attach("relative.png")).toMatchObject({ code: "bad_request" });
    expect(attach(join(dir, "line\nbreak.png"))).toMatchObject({ code: "bad_request" });
  });
});
