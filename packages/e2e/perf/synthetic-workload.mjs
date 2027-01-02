#!/usr/bin/env node
// Deterministic synthetic workload fixtures for the workbench performance harness (ADR-0050, ADR-0054).
// The only shared helper file allowed in packages/e2e/perf: fixed-seed JSONL Transcript (50 MiB / 5,000 Parts),
// synthetic git Repository (2,000 changed files) and adapter-contract synthetic Hook Event sequence. Imported by
// fake-tui.mjs and dynamically by reconnect-burst.ts. `--self-check` is the preflight determinism check run by
// `npm run test:perf` (not a Vitest test; it never runs under `npm test`).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_SEED = 219;
export const TARGET_TRANSCRIPT_BYTES = 50 * 1024 * 1024;
export const TARGET_PARTS = 5000;
export const TARGET_CHANGED_FILES = 2000;

/** Fixed logical cwd recorded in fixture rows: keeps fixture hashes independent of the temporary output directory. */
const LOGICAL_CWD = "/workspace/perf-demo";
const BASE_TIME = Date.parse("2027-01-01T00:00:00.000Z");
const WORDS = [
  "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet",
  "kilo", "lima", "mike", "november", "oscar", "papa", "quebec", "romeo", "sierra", "tango",
  "uniform", "victor", "whiskey", "xray", "yankee", "zulu", "amber", "basalt", "cedar", "dune",
  "ember", "flint", "granite", "harbor", "ivory", "jasper", "kelp", "lumen", "moss", "north",
];

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** Small deterministic PRNG (mulberry32); same seed always yields the same stream. */
export function createPrng(seed) {
  let a = (Number(seed) >>> 0) || 1;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic lowercase UUID-shaped id (passes the daemon's UUID session-id rule). */
export function deterministicUuid(seed, label, index = 0) {
  const h = createHash("sha256").update(`${seed}:${label}:${index}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The Claude CLI project folder rule (same algorithm as the daemon's transcript-reader). */
export function projectFolder(cwd) {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (name.length <= 200) return name;
  let h = 0;
  for (let i = 0; i < cwd.length; i++) h = ((h << 5) - h + cwd.charCodeAt(i)) | 0;
  return `${name.slice(0, 200)}-${Math.abs(h).toString(36)}`;
}

function textUnit(seed, length) {
  const rand = createPrng((Number(seed) ^ 0x9e3779b9) >>> 0);
  let s = "";
  while (s.length < length) s += `${WORDS[Math.floor(rand() * WORDS.length)]} `;
  return s.slice(0, length);
}

function transcriptRow({ cwd, sessionId, index, uuid, parentUuid, text }) {
  const base = { isSidechain: false, userType: "external", cwd, sessionId, version: "2.0.0" };
  const timestamp = new Date(BASE_TIME + index * 1000).toISOString();
  if (index % 2 === 0) {
    return { ...base, parentUuid, type: "user", uuid, timestamp, message: { role: "user", content: text } };
  }
  return {
    ...base,
    parentUuid,
    type: "assistant",
    uuid,
    timestamp,
    message: {
      id: `msg_${uuid.replace(/-/g, "")}`,
      type: "message",
      role: "assistant",
      model: "claude-haiku-4-5",
      content: [{ type: "text", text }],
    },
  };
}

/**
 * Writes the fixed-seed Transcript JSONL: `parts` message rows (each one Part after Claude conversion) whose total
 * size reaches `targetBytes` (50 MiB default). Returns the file path, id and hashes; content is independent of the
 * destination folder so two runs with the same seed produce the same hash.
 */
export function writeTranscriptFixture({ projectsDir, cwd, seed = DEFAULT_SEED, parts = TARGET_PARTS, targetBytes = TARGET_TRANSCRIPT_BYTES, sessionId } = {}) {
  if (typeof projectsDir !== "string" || typeof cwd !== "string") throw new Error("writeTranscriptFixture needs projectsDir and cwd");
  const id = sessionId ?? deterministicUuid(seed, "session", 0);
  const file = join(projectsDir, projectFolder(cwd), `${id}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  const unit = textUnit(seed, 24_000);
  const firstUuid = deterministicUuid(seed, "part", 0);
  const secondUuid = deterministicUuid(seed, "part", 1);
  const userSample = JSON.stringify(transcriptRow({ cwd: LOGICAL_CWD, sessionId: id, index: 0, uuid: firstUuid, parentUuid: firstUuid, text: "" })).length + 1;
  const assistantSample = JSON.stringify(transcriptRow({ cwd: LOGICAL_CWD, sessionId: id, index: 1, uuid: secondUuid, parentUuid: firstUuid, text: "" })).length + 1;
  const userCount = Math.ceil(parts / 2);
  const assistantCount = parts - userCount;
  const overhead = userCount * userSample + assistantCount * assistantSample;
  const payloadChars = Math.max(32, Math.ceil((targetBytes - overhead + 256) / parts));

  const fd = openSync(file, "w");
  const hash = createHash("sha256");
  let bytes = 0;
  let parentUuid = null;
  let lastUuid = "";
  try {
    let chunk = "";
    for (let i = 0; i < parts; i++) {
      const uuid = deterministicUuid(seed, "part", i);
      const prefix = `Part ${i}: `;
      const text = prefix + unit.slice(0, Math.max(0, payloadChars - prefix.length));
      const line = `${JSON.stringify(transcriptRow({ cwd: LOGICAL_CWD, sessionId: id, index: i, uuid, parentUuid, text }))}\n`;
      chunk += line;
      parentUuid = uuid;
      lastUuid = uuid;
      if ((i + 1) % 16 === 0 || i === parts - 1) {
        const buf = Buffer.from(chunk, "utf8");
        writeSync(fd, buf);
        hash.update(buf);
        bytes += buf.length;
        chunk = "";
      }
    }
  } finally {
    closeSync(fd);
  }
  if (bytes < targetBytes) throw new Error(`transcript fixture is ${bytes} bytes, below target ${targetBytes}`);
  return {
    file,
    id,
    cwd: LOGICAL_CWD,
    parts,
    rows: parts,
    bytes,
    sha256: hash.digest("hex"),
    firstUuid,
    lastUuid,
    nextIndex: parts,
  };
}

/**
 * Appends `count` new valid message rows continuing the linear parentUuid chain of a fixture (streaming append input).
 * Returns the marker strings written into each row and the updated chain cursor.
 */
export function appendTranscriptRows({ file, seed = DEFAULT_SEED, sessionId, startIndex, parentUuid, count = 2, cwd = LOGICAL_CWD } = {}) {
  if (typeof file !== "string" || !existsSync(file)) throw new Error(`appendTranscriptRows: transcript file not found: ${String(file)}`);
  if (!Number.isInteger(startIndex) || startIndex < 0) throw new Error("appendTranscriptRows: startIndex must be a non-negative integer");
  const id = sessionId ?? deterministicUuid(seed, "session", 0);
  const unit = textUnit(seed, 512);
  let parent = parentUuid ?? null;
  const markers = [];
  for (let k = 0; k < count; k++) {
    const index = startIndex + k;
    const uuid = deterministicUuid(seed, "part", index);
    const marker = `Streamed part ${index}`;
    const text = `${marker}: ${unit.slice(0, 160)}`;
    appendFileSync(file, `${JSON.stringify(transcriptRow({ cwd, sessionId: id, index, uuid, parentUuid: parent, text }))}\n`);
    markers.push(marker);
    parent = uuid;
  }
  return { rows: count, markers, lastUuid: parent, nextIndex: startIndex + count };
}

function walkFiles(dir, base = dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    if (name === ".git") continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, base, out);
    else out.push(relative(base, full).split(sep).join("/"));
  }
  return out;
}

function gitEnv() {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: existsSync("/dev/null") ? "/dev/null" : "NUL",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Agent Deck Perf",
    GIT_AUTHOR_EMAIL: "perf@example.com",
    GIT_COMMITTER_NAME: "Agent Deck Perf",
    GIT_COMMITTER_EMAIL: "perf@example.com",
    GIT_AUTHOR_DATE: "2027-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2027-01-01T00:00:00Z",
  };
}

/**
 * Creates a deterministic synthetic git Repository with `changedFiles` modified tracked files (2,000 default) against
 * a fixed base commit, plus committed `.scratch` Work fixture files. Returns the status count and content hash.
 */
export function createSyntheticRepo({ dir, seed = DEFAULT_SEED, changedFiles = TARGET_CHANGED_FILES } = {}) {
  if (typeof dir !== "string") throw new Error("createSyntheticRepo needs dir");
  const root = resolve(dir);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const unit = textUnit(seed, 4096);
  const paths = [];
  const relOf = (i) => `src/d${String(Math.floor(i / 100)).padStart(2, "0")}/f${String(i).padStart(4, "0")}.txt`;
  const contentOf = (i, modified) => {
    const lineNo = (i * 37) % 2000;
    const body = unit.slice(lineNo, lineNo + 240).trimEnd();
    const head = modified ? `modified ${i}` : `base ${i}`;
    return `${head}\n${body}\n`;
  };
  for (let i = 0; i < changedFiles; i++) {
    const rel = relOf(i);
    paths.push(rel);
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, contentOf(i, false));
  }
  mkdirSync(join(root, ".scratch", "perf-demo", "issues"), { recursive: true });
  writeFileSync(join(root, ".scratch", "perf-demo", "spec.md"), "# Perf Demo Spec\n\nSynthetic spec for the workbench benchmark.\n");
  writeFileSync(join(root, ".scratch", "perf-demo", "issues", "01-demo.md"), "# 01: Demo ticket\n\n- [ ] Synthetic work item.\n");

  const git = (args) =>
    execFileSync(
      "git",
      ["-c", "user.name=Agent Deck Perf", "-c", "user.email=perf@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", "core.filemode=false", ...args],
      { cwd: root, env: gitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  git(["init", "-q"]);
  try {
    git(["symbolic-ref", "HEAD", "refs/heads/main"]);
  } catch {}
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "perf: synthetic base"]);
  for (let i = 0; i < changedFiles; i++) writeFileSync(join(root, relOf(i)), contentOf(i, true));
  const status = git(["status", "--porcelain"]).split("\n").filter(Boolean);
  if (status.length !== changedFiles) throw new Error(`synthetic repo has ${status.length} changed files, expected ${changedFiles}`);
  const hash = createHash("sha256");
  for (const rel of walkFiles(root)) {
    hash.update(rel);
    hash.update("\0");
    hash.update(readFileSync(join(root, rel)));
    hash.update("\0");
  }
  return {
    dir: root,
    changedFiles: status.length,
    sha256: hash.digest("hex"),
    head: git(["rev-parse", "HEAD"]).trim(),
  };
}

/**
 * Fixed-seed synthetic Claude adapter-contract Hook Event sequence. Includes SessionStart (startup and clear),
 * UserPromptSubmit, PreToolUse/PostToolUse (Read and Bash), Stop and Notification (idle_prompt): enough to drive
 * tui.state changes, transcript.changed via the clear SessionStart and sessions.changed -> session.list delta.
 */
export function createHookSequence({ seed = DEFAULT_SEED, sessionId, cwd = LOGICAL_CWD, transcriptPath } = {}) {
  const id = sessionId ?? deterministicUuid(seed, "session", 0);
  const prompt1 = `prompt-${seed}-1`;
  const prompt2 = `prompt-${seed}-2`;
  const toolRead = `toolu_${deterministicUuid(seed, "tool", 1).replace(/-/g, "").slice(0, 24)}`;
  const toolBash = `toolu_${deterministicUuid(seed, "tool", 2).replace(/-/g, "").slice(0, 24)}`;
  const transcript = transcriptPath ? { transcript_path: transcriptPath } : {};
  const base = { session_id: id, cwd };
  const readInput = { file_path: `${cwd}/src/example.txt` };
  const bashInput = { command: "echo perf" };
  return [
    { hook_event_name: "SessionStart", ...base, ...transcript, source: "startup" },
    { hook_event_name: "UserPromptSubmit", ...base, prompt_id: prompt1 },
    { hook_event_name: "PreToolUse", ...base, prompt_id: prompt1, tool_name: "Read", tool_use_id: toolRead, tool_input: readInput },
    { hook_event_name: "PostToolUse", ...base, prompt_id: prompt1, tool_name: "Read", tool_use_id: toolRead, tool_input: readInput },
    { hook_event_name: "SessionStart", ...base, ...transcript, source: "clear" },
    { hook_event_name: "UserPromptSubmit", ...base, prompt_id: prompt2 },
    { hook_event_name: "PreToolUse", ...base, prompt_id: prompt2, tool_name: "Bash", tool_use_id: toolBash, tool_input: bashInput },
    { hook_event_name: "PostToolUse", ...base, prompt_id: prompt2, tool_name: "Bash", tool_use_id: toolBash, tool_input: bashInput },
    { hook_event_name: "Stop", ...base, prompt_id: prompt2 },
    { hook_event_name: "Notification", ...base, notification_type: "idle_prompt" },
  ];
}

/** Runs the determinism + size-target self-check (two fresh generations in separate temporary roots). */
export function selfCheck({ seed = DEFAULT_SEED } = {}) {
  const roots = [mkdtempSync(join(tmpdir(), "adeck-workload-a-")), mkdtempSync(join(tmpdir(), "adeck-workload-b-"))];
  try {
    const generate = (root) => {
      const repo = createSyntheticRepo({ dir: join(root, "repo"), seed });
      const transcript = writeTranscriptFixture({ projectsDir: join(root, "claude", "projects"), cwd: repo.dir, seed });
      const hooks = createHookSequence({ seed, sessionId: transcript.id, cwd: LOGICAL_CWD, transcriptPath: join(LOGICAL_CWD, "transcript.jsonl") });
      const hookSha = sha256(JSON.stringify(hooks));
      const digest = sha256(
        JSON.stringify({
          seed,
          transcriptSha: transcript.sha256,
          transcriptBytes: transcript.bytes,
          parts: transcript.parts,
          repoSha: repo.sha256,
          changedFiles: repo.changedFiles,
          hookSha,
        }),
      );
      return { repo, transcript, hooks, hookSha, digest };
    };
    const a = generate(roots[0]);
    const b = generate(roots[1]);
    const checks = {
      digestEqual: a.digest === b.digest,
      transcriptHashEqual: a.transcript.sha256 === b.transcript.sha256,
      repoHashEqual: a.repo.sha256 === b.repo.sha256,
      repoHeadEqual: a.repo.head === b.repo.head,
      hookHashEqual: a.hookSha === b.hookSha,
      transcriptSizeOk: a.transcript.bytes >= TARGET_TRANSCRIPT_BYTES && a.transcript.bytes <= TARGET_TRANSCRIPT_BYTES * 1.05,
      transcriptPartsOk: a.transcript.parts === TARGET_PARTS && a.transcript.rows === TARGET_PARTS,
      repoChangedFilesOk: a.repo.changedFiles === TARGET_CHANGED_FILES && b.repo.changedFiles === TARGET_CHANGED_FILES,
    };
    const ok = Object.values(checks).every(Boolean);
    console.log(
      JSON.stringify(
        {
          ok,
          seed,
          checks,
          transcript: { bytes: a.transcript.bytes, parts: a.transcript.parts, rows: a.transcript.rows, sha256: a.transcript.sha256 },
          repo: { changedFiles: a.repo.changedFiles, sha256: a.repo.sha256, head: a.repo.head },
          hook: { events: a.hooks.length, sha256: a.hookSha },
          digest: a.digest,
        },
        null,
        2,
      ),
    );
    return ok ? 0 : 1;
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const seed = argv.includes("--seed") ? Number(argv[argv.indexOf("--seed") + 1]) : DEFAULT_SEED;
  if (!Number.isFinite(seed)) {
    console.error("synthetic-workload: --seed needs a number");
    process.exit(2);
  }
  if (argv.includes("--self-check")) process.exit(selfCheck({ seed }));
  console.error("usage: node packages/e2e/perf/synthetic-workload.mjs --self-check [--seed <n>]");
  process.exit(2);
}
