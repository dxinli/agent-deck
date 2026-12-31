// What a side may write to its stdout (GH-278). A side is another process: every line is untrusted input of the hub.
// Anything that is not one of the frames below is dropped and logged; a new frame type is one more branch in
// `parseSideFrame`. Validated by hand: the side pipe carries every message and every terminal output frame of a Side,
// so the parser runs on the hot path (a schema library's union/record walk cost far more than the shape check itself).
import type { PushPayload, ServerMessage } from "@agent-deck/protocol";

/**
 * Longest side -> hub line (characters). The hub accepts WebSocket frames up to 64 MiB (server.ts MAX_FRAME_BYTES: a prompt with
 * images), a side echoes that prompt back as one `user_text` event, and git output of a side may reach 86 MiB of base64 (GH-275):
 * 128 MiB covers the largest of them. Only a line above it is hostile or broken.
 */
export const MAX_SIDE_LINE_CHARS = 128 * 1024 * 1024;

/** The range `[min, max]` of side frame schemas this build speaks (ADR 0023 / ADR 0046: the contract between independently updated Hubs). Bump `max` when a frame is added, `min` when one is dropped. */
export type Schema = readonly [number, number];
// shortcut: AGENT_DECK_TEST_SCHEMA="min,max" is a test hook (e2e: a Hub of an incompatible schema); no other use.
const testSchema = /^(\d+),(\d+)$/.exec(process.env.AGENT_DECK_TEST_SCHEMA ?? "");
// ADR-0046: the Side frame schema is [2, 2] as the baseline for Side full support (Side sessions, explicit side routing, media proxy, database relay).
// Old [1, x] Sides are not supported (Settings shows they need an update; no downgrade branch).
export const SIDE_SCHEMA: Schema = testSchema ? [Number(testSchema[1]), Number(testSchema[2])] : [2, 2];
export const schemaOverlap = (a: Schema, b: Schema) => a[0] <= b[1] && b[0] <= a[1];

export type SideMachine = { platform: "linux" | "darwin" | "win32" | "other"; home?: string; roots: string[] };
export type SideGitError = { message: string; code?: string | number; killed?: boolean; signal?: string | null };

/** One validated stdout line. Unknown keys are not carried (only the fields the hub reads). */
/** One database relay byte chunk: raw 64 KiB frames as base64 (~87 KiB), bounded well below the line limit. */
export const DB_RELAY_CHUNK_BYTES = 64 * 1024;
export const DB_RELAY_DATA_CHARS = 256 * 1024;

/** The Hub endpoint relay on the Side pipe (ADR-0046): bytes of one browser TCP connection to the Hub endpoint travel through the attached Hub's pipe to a target source on the Side. */
export type SideDbFrame =
  | { kind: "db"; r: number; ok: true }
  | { kind: "db"; r: number; error: string }
  | { kind: "db"; r: number; data: string }
  | { kind: "db"; r: number; close: true };

/** A validated Hub -> Side database relay line (open, data, close). */
export type HubDbFrame = { kind: "open"; r: number; sourceKey: string } | { kind: "data"; r: number; data: string } | { kind: "close"; r: number };

export type SideFrame =
  | { kind: "ready"; killTree: boolean; hb: boolean; build: string | undefined; schema: Schema | undefined; version: string | undefined; startedBy: "attach" | undefined; machine: SideMachine | undefined }
  | { kind: "hb" }
  | { kind: "running"; running: boolean }
  | { kind: "push"; push: PushPayload }
  | { kind: "message"; c: number; m: ServerMessage }
  | { kind: "git"; g: number; out: string; err: string; error?: SideGitError }
  | SideDbFrame;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Non-negative integer (JSON only produces finite numbers, so Number.isInteger is enough). */
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const PLATFORMS = new Set(["linux", "darwin", "win32", "other"]);
const MACHINE_MAX = 4096;

function parseSchema(v: unknown): Schema | undefined {
  return Array.isArray(v) && v.length === 2 && isCount(v[0]) && isCount(v[1]) ? [v[0], v[1]] : undefined;
}

function parseMachine(v: unknown): SideMachine | undefined {
  if (!isRecord(v)) return undefined;
  if (typeof v.platform !== "string" || !PLATFORMS.has(v.platform)) return undefined;
  if (v.home !== undefined && !isText(v.home, MACHINE_MAX)) return undefined;
  if (!Array.isArray(v.roots) || v.roots.length > MACHINE_MAX) return undefined;
  for (const root of v.roots) if (!isText(root, MACHINE_MAX)) return undefined;
  return { platform: v.platform as SideMachine["platform"], ...(v.home !== undefined && { home: v.home }), roots: v.roots as string[] };
}

function parsePush(v: unknown): PushPayload | undefined {
  if (!isRecord(v)) return undefined;
  if (typeof v.sessionId !== "string" || typeof v.title !== "string" || typeof v.body !== "string") return undefined;
  if (v.tag !== undefined && typeof v.tag !== "string") return undefined;
  if (v.silent !== undefined && typeof v.silent !== "boolean") return undefined;
  if (v.replace !== undefined && typeof v.replace !== "boolean") return undefined;
  if (v.side !== undefined && !isText(v.side, 4096)) return undefined;
  return {
    sessionId: v.sessionId,
    title: v.title,
    body: v.body,
    ...(v.tag !== undefined && { tag: v.tag }),
    ...(v.silent !== undefined && { silent: v.silent }),
    ...(v.replace !== undefined && { replace: v.replace }),
    ...(v.side !== undefined && { side: v.side }),
  };
}

function parseGitError(v: unknown): SideGitError | undefined {
  if (!isRecord(v) || typeof v.message !== "string") return undefined;
  if (v.code !== undefined && typeof v.code !== "string" && typeof v.code !== "number") return undefined;
  if (v.killed !== undefined && typeof v.killed !== "boolean") return undefined;
  if (v.signal !== undefined && v.signal !== null && typeof v.signal !== "string") return undefined;
  return {
    message: v.message,
    ...(v.code !== undefined && { code: v.code }),
    ...(v.killed !== undefined && { killed: v.killed }),
    ...(v.signal !== undefined && { signal: v.signal }),
  };
}

function parseReady(j: Record<string, unknown>): SideFrame | undefined {
  if (j.ready !== true) return undefined;
  if (j.killTree !== undefined && j.killTree !== true) return undefined;
  if (j.hb !== undefined && j.hb !== true) return undefined;
  if (j.build !== undefined && !isText(j.build, 200)) return undefined;
  if (j.version !== undefined && !isText(j.version, 100)) return undefined;
  if (j.startedBy !== undefined && j.startedBy !== "attach") return undefined;
  let schema: Schema | undefined;
  if (j.schema !== undefined) {
    schema = parseSchema(j.schema);
    if (!schema) return undefined;
  }
  let machine: SideMachine | undefined;
  if (j.machine !== undefined) {
    machine = parseMachine(j.machine);
    if (!machine) return undefined;
  }
  return {
    kind: "ready",
    killTree: j.killTree === true,
    hb: j.hb === true,
    build: j.build as string | undefined,
    schema,
    version: j.version as string | undefined,
    startedBy: j.startedBy as "attach" | undefined,
    machine,
  };
}

const isBase64 = (s: string): boolean => s.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(s);

function parseSideDb(v: unknown): SideDbFrame | undefined {
  if (!isRecord(v) || !isCount(v.r)) return undefined;
  if (v.ok === true) return { kind: "db", r: v.r, ok: true };
  if (v.close === true) return { kind: "db", r: v.r, close: true };
  if (typeof v.error === "string" && v.error.length <= 4096) return { kind: "db", r: v.r, error: v.error };
  if (typeof v.data === "string" && v.data.length <= DB_RELAY_DATA_CHARS && isBase64(v.data)) return { kind: "db", r: v.r, data: v.data };
  return undefined;
}

/** Validates a Hub -> Side database relay line; unknown/malformed lines are ignored by the Side (untrusted input). */
export function parseHubDbFrame(v: unknown): HubDbFrame | undefined {
  if (!isRecord(v) || !isCount(v.r)) return undefined;
  if (v.op === "open" && typeof v.sourceKey === "string" && v.sourceKey.length > 0 && v.sourceKey.length <= 4096 && !v.sourceKey.includes("\0")) return { kind: "open", r: v.r, sourceKey: v.sourceKey };
  if (v.close === true) return { kind: "close", r: v.r };
  if (typeof v.data === "string" && v.data.length <= DB_RELAY_DATA_CHARS && isBase64(v.data)) return { kind: "data", r: v.r, data: v.data };
  return undefined;
}

function parseGit(j: Record<string, unknown>): SideFrame | undefined {
  if (!isCount(j.g) || typeof j.out !== "string" || typeof j.err !== "string") return undefined;
  let error: SideGitError | undefined;
  if (j.error !== undefined) {
    error = parseGitError(j.error);
    if (!error) return undefined;
  }
  return { kind: "git", g: j.g, out: j.out, err: j.err, ...(error !== undefined && { error }) };
}

/** Cut at `n` and JSON-quoted (control characters escaped, no terminal escape reaches the log): a frame may hold prompts, so a log line never carries more than a short prefix. */
export const logPrefix = (s: string, n = 32) => JSON.stringify(s.slice(0, n)) + (s.length > n ? "…" : "");

/** Parses one stdout line: the frame, or why it is none. Branches are tried in the wire's declaration order, so a
 *  frame carrying fields of two kinds is read as the first kind (the same choice the union schema made). */
export function parseSideFrame(line: string): { frame: SideFrame } | { error: "not JSON" | "unknown frame" } {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return { error: "not JSON" }; // also JSON nested too deep to parse
  }
  if (!isRecord(json)) return { error: "unknown frame" };
  const ready = parseReady(json);
  if (ready) return { frame: ready };
  if (json.hb === 1) return { frame: { kind: "hb" } };
  if (typeof json.running === "boolean") return { frame: { kind: "running", running: json.running } };
  const push = parsePush(json.push);
  if (push) return { frame: { kind: "push", push } };
  if (isCount(json.c) && isRecord(json.m)) return { frame: { kind: "message", c: json.c, m: json.m as unknown as ServerMessage } };
  const git = parseGit(json);
  if (git) return { frame: git };
  if (json.db !== undefined) {
    const db = parseSideDb(json.db);
    return db ? { frame: db } : { error: "unknown frame" };
  }
  return { error: "unknown frame" };
}
