// Codex hooks (GH-52, ADR-0012 fallback, docs/terminal-first/codex-cli-spike.md): Codex has no native per-session hook
// injection and no HTTP hook transport. The adapter merges ONE static command hook per Codex event into
// `$CODEX_HOME/hooks.json` (env-guarded, removable, idempotent), and every claude-ui tmux launch exports
// `CODEX_UI_HOOK_SESSION=<sessionId>`. The command runs a shared node bridge that exits 0 immediately unless that env
// var is set (ordinary terminal codex skips it), then POSTs the hook payload to the session's loopback endpoint using
// the URL/token in a 0600 per-session marker (`codex-<sessionId>.json`). The command string is static across sessions
// and daemon ports (the per-session part lives in env/marker) so Codex's hook trust hash stays stable.
// This module is Codex-only: no Claude settings, event names or payload fields are assumed here.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { PermissionCard } from "@claude-ui/protocol";
import { quote } from "../tui-session/quote.ts";
import type { CliHookEffect, CliHookEvent, CliHookEventKind, CliHookLive, CliHookReduceContext, CliHookReduceResult, CliHookState } from "./adapter.ts";

/** The shared Codex bridge script's file name (one per hooks folder, rewritten only when its text differs). */
export const CODEX_HOOK_SCRIPT_NAME = "codex-hook.mjs";
/** The launch env var that selects the per-session marker; absent in an ordinary terminal codex. */
export const CODEX_HOOK_SESSION_ENV = "CODEX_UI_HOOK_SESSION";
/** The command hook's default timeout in seconds (async: the TUI never waits for it). */
export const CODEX_HOOK_TIMEOUT_S = 10;
/** Codex caps SessionEnd and Interrupt hook timeouts at 3 s (higher values are clamped with a warning). */
export const CODEX_HOOK_MAX_TIMEOUT_S = 3;

/** The twelve Codex hook events wired to the bridge (spike: no Notification/PostToolUseFailure; model-request events are
 *  not needed for Session State/Activity and would spawn a process per model call). */
export const CODEX_HOOK_EVENTS = [
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "Stop",
  "Interrupt",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
] as const;

/** Per-event handler settings Codex accepts without warnings: SessionEnd always runs synchronously (3 s cap),
 *  Interrupt supports async but shares the 3 s cap; every other event is async with the 10 s default. */
export const codexHookSpec = (event: (typeof CODEX_HOOK_EVENTS)[number]): { async: boolean; timeout: number } =>
  event === "SessionEnd"
    ? { async: false, timeout: CODEX_HOOK_MAX_TIMEOUT_S }
    : event === "Interrupt"
      ? { async: true, timeout: CODEX_HOOK_MAX_TIMEOUT_S }
      : { async: true, timeout: CODEX_HOOK_TIMEOUT_S };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MARKER_RE = /^codex-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/i;

/** The loopback URL of one Codex session's hook endpoint (same path/token shape as every hook). */
export const codexHookUrl = (base: string, sessionId: string, token: string): string => `${base.replace(/\/+$/, "")}/api/hooks/${sessionId}/${token}`;

/** The static command Codex runs for each event: node + the shared bridge script, shlex-safe (single quoted). */
export const codexHookCommand = (node: string, script: string): string => `${quote(node)} ${quote(script)}`;

/** Creates `dir` 0700; `tighten` chmods an existing looser private folder (never a user folder like `$CODEX_HOME`). */
const ensureDir = (dir: string, tighten = true) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!tighten) return;
  try {
    if ((statSync(dir).mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
  } catch {}
};

/** Writes one file atomically (temp + rename), 0600; `tighten` applies to its parent folder (see ensureDir). */
const writeAtomic = (file: string, text: string, tighten = true) => {
  ensureDir(dirname(file), tighten);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw e;
  }
};

/**
 * The shared Codex bridge: exits 0 immediately unless CODEX_UI_HOOK_SESSION names a valid session (ordinary terminal
 * codex has no env var and never reads a marker or posts), reads the JSON payload on stdin, POSTs it to the marker's URL
 * with a 4 s fetch timeout and a 5 s hard exit, swallows every error and always exits 0. It writes nothing to
 * stdout/stderr (hook output can reach the model) and never prints the token/URL.
 */
export const CODEX_HOOK_SCRIPT = `import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const id = process.env.${CODEX_HOOK_SESSION_ENV};
if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) process.exit(0);
let body = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (body += d));
const hard = setTimeout(() => process.exit(0), 5000);
hard.unref();
process.stdin.on("end", async () => {
  try {
    const cfg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), \`codex-\${id}.json\`), "utf8"));
    if (cfg && typeof cfg.url === "string") {
      await fetch(cfg.url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(4000) });
    }
  } catch {}
  process.exit(0);
});
`;

/** Writes `<dir>/codex-hook.mjs` 0600 when missing or different; returns its path. */
export function writeCodexHookScript(dir: string): string {
  ensureDir(dir);
  const file = join(dir, CODEX_HOOK_SCRIPT_NAME);
  try {
    if (existsSync(file) && readFileSync(file, "utf8") === CODEX_HOOK_SCRIPT) {
      if ((statSync(file).mode & 0o777) !== 0o600) chmodSync(file, 0o600);
      return file;
    }
  } catch {}
  writeFileSync(file, CODEX_HOOK_SCRIPT, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {}
  return file;
}

type HooksDoc = { hooks?: Record<string, { hooks?: Record<string, unknown>[]; [k: string]: unknown }[]>; [k: string]: unknown };

/** Reads and validates `$CODEX_HOME/hooks.json`; a missing file is `{}`, a malformed or wrongly shaped one throws. */
const readHooksDoc = (file: string): { doc: HooksDoc; exists: boolean } => {
  if (!existsSync(file)) return { doc: {}, exists: false };
  const doc = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("hooks.json must be a JSON object");
  const d = doc as HooksDoc;
  if (d.hooks !== undefined && (!d.hooks || typeof d.hooks !== "object" || Array.isArray(d.hooks))) throw new Error("hooks.json hooks must be an object");
  if (d.hooks) {
    for (const [event, groups] of Object.entries(d.hooks)) {
      if (!Array.isArray(groups)) throw new Error(`hooks.json hooks.${event} must be an array`);
    }
  }
  return { doc: d, exists: true };
};

/** Adds our static command group to each Codex event (idempotent, preserving every user key/group/order); an
 *  existing handler of ours is refreshed to the current per-event timeout/async settings. */
const mergeHooksDoc = (codexHome: string, command: string, script: string) => {
  const file = join(codexHome, "hooks.json");
  const { doc, exists } = readHooksDoc(file);
  const hooks = (doc.hooks ??= {});
  let changed = !exists;
  for (const event of CODEX_HOOK_EVENTS) {
    const spec = codexHookSpec(event);
    const groups = (hooks[event] ??= []);
    let has = false;
    for (const g of groups) {
      if (!Array.isArray(g?.hooks)) continue;
      for (const h of g.hooks) {
        if (!h || typeof h !== "object" || typeof (h as { command?: unknown }).command !== "string" || !(h as { command: string }).command.includes(script)) continue;
        has = true;
        const own = h as { async?: unknown; timeout?: unknown };
        if (own.async !== spec.async || own.timeout !== spec.timeout) {
          own.async = spec.async;
          own.timeout = spec.timeout;
          changed = true;
        }
      }
    }
    if (!has) {
      groups.push({ hooks: [{ type: "command", command, async: spec.async, timeout: spec.timeout }] });
      changed = true;
    }
  }
  if (!changed) return;
  writeAtomic(file, `${JSON.stringify(doc, null, 2)}\n`, false);
};

/** Removes only our handlers (identified by our bridge script path) from hooks.json; deletes the file if only ours. */
const stripHooksDoc = (codexHome: string, script: string) => {
  const file = join(codexHome, "hooks.json");
  if (!existsSync(file)) return;
  let doc: HooksDoc;
  try {
    ({ doc } = readHooksDoc(file));
  } catch {
    return; // malformed user file: never clobber it
  }
  const hooks = doc.hooks;
  if (!hooks) return;
  let changed = false;
  for (const event of Object.keys(hooks)) {
    const groups: { hooks?: Record<string, unknown>[]; [k: string]: unknown }[] = hooks[event]!;
    const kept: { hooks?: Record<string, unknown>[]; [k: string]: unknown }[] = [];
    for (const g of groups) {
      const handlers = Array.isArray(g?.hooks) ? g.hooks : [];
      const remaining = handlers.filter((h: Record<string, unknown>) => !(h && typeof h === "object" && typeof h.command === "string" && h.command.includes(script)));
      if (remaining.length === handlers.length) kept.push(g);
      else {
        changed = true;
        if (remaining.length) kept.push({ ...g, hooks: remaining });
      }
    }
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  if (!changed) return;
  if (Object.keys(hooks).length === 0 && Object.keys(doc).every((k) => k === "hooks")) {
    rmSync(file, { force: true });
    return;
  }
  writeAtomic(file, `${JSON.stringify(doc, null, 2)}\n`, false);
};

export type CodexHookTrust = "pending" | "trusted" | "unknown";

const snakeEvent = (event: string) => event.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** Parses the `[hooks.state."<key>"]` tables of config.toml (read-only, no writes); undefined on a malformed header. */
const parseTrustEntries = (text: string): Map<string, string> | undefined => {
  const out = new Map<string, string>();
  let key: string | undefined;
  let hash: string | undefined;
  const flush = () => {
    if (key !== undefined && hash) out.set(key, hash);
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      flush();
      key = undefined;
      hash = undefined;
      const m = /^\[\s*hooks\s*\.\s*state\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*\]\s*(?:#.*)?$/.exec(line);
      if (m) key = m[1] !== undefined ? m[1].replace(/\\(["\\])/g, "$1") : m[2];
      else if (/^\[\s*hooks\s*\.\s*state\b/.test(line)) return undefined;
      continue;
    }
    if (key === undefined) continue;
    const h = /^trusted_hash\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(line);
    if (h) hash = h[1] ?? h[2];
  }
  flush();
  return out;
};

/** Splits a Codex trust key `<hooks.json path>:<event_snake>:<group>:<handler>` into its parts. */
const splitTrustKey = (raw: string): { file: string; event: string; group: number; index: number } | undefined => {
  const parts = raw.split(":");
  if (parts.length < 4) return undefined;
  const index = Number(parts.pop());
  const group = Number(parts.pop());
  const event = parts.pop()!;
  const file = parts.join(":");
  if (!Number.isInteger(index) || !Number.isInteger(group) || index < 0 || group < 0) return undefined;
  return { file, event, group, index };
};

/**
 * Read-only check whether Codex still awaits the first trust confirmation for our static handlers: pending when
 * `$CODEX_HOME/hooks.json` holds ours but `config.toml` has no trusted_hash for every one of their
 * `hooks.state."<hooks.json>:<event>:<group>:<index>"` tables, trusted when all are present, unknown when the inputs
 * are missing/unreadable/malformed. Never writes config.toml and never trusts or bypasses anything.
 */
export function codexHookTrustStatus(codexHome: string, script: string): CodexHookTrust {
  const hooksFile = join(codexHome, "hooks.json");
  let doc: HooksDoc;
  try {
    ({ doc } = readHooksDoc(hooksFile));
  } catch {
    return "unknown";
  }
  const hooks = doc.hooks;
  if (!hooks) return "unknown";
  const positions: { event: string; group: number; index: number }[] = [];
  for (const event of CODEX_HOOK_EVENTS) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) return "unknown";
    let found: { event: string; group: number; index: number } | undefined;
    for (let gi = 0; gi < groups.length && !found; gi++) {
      const handlers = groups[gi]?.hooks;
      if (!Array.isArray(handlers)) continue;
      for (let hi = 0; hi < handlers.length; hi++) {
        const h = handlers[hi];
        if (h && typeof h === "object" && typeof (h as { command?: unknown }).command === "string" && (h as { command: string }).command.includes(script)) {
          found = { event: snakeEvent(event), group: gi, index: hi };
          break;
        }
      }
    }
    if (!found) return "unknown";
    positions.push(found);
  }
  let toml: string;
  try {
    toml = readFileSync(join(codexHome, "config.toml"), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "pending" : "unknown";
  }
  const entries = parseTrustEntries(toml);
  if (!entries) return "unknown";
  const hooksReal = resolve(hooksFile);
  const trusted = new Set<string>();
  for (const [rawKey, hash] of entries) {
    if (!hash) continue;
    const p = splitTrustKey(rawKey);
    if (!p) continue;
    let same = p.file === hooksFile;
    if (!same) {
      try {
        same = resolve(p.file) === hooksReal;
      } catch {}
    }
    if (same) trusted.add(`${p.event}:${p.group}:${p.index}`);
  }
  return positions.every((p) => trusted.has(`${p.event}:${p.group}:${p.index}`)) ? "trusted" : "pending";
}

const markerFile = (hooksDir: string, sessionId: string) => join(hooksDir, `codex-${sessionId}.json`);

/** True when any Codex per-session marker exists in `hooksDir` (a missing folder means none). */
const hasMarkers = (hooksDir: string): boolean => {
  try {
    return readdirSync(hooksDir).some((n) => MARKER_RE.test(n));
  } catch {
    return false;
  }
};

export type CodexHookInstall = { settingsFile: string; env: Record<string, string> };

/** Installs one session's marker and ensures the shared script and hooks.json entries; throws on failure. */
export function installCodexHooks(o: { sessionId: string; token: string; baseUrl: string; hooksDir: string; codexHome: string; node?: string }): CodexHookInstall {
  if (!UUID_RE.test(o.sessionId)) throw new Error("invalid Codex hook session id");
  const script = writeCodexHookScript(o.hooksDir);
  const marker = markerFile(o.hooksDir, o.sessionId);
  writeAtomic(marker, `${JSON.stringify({ url: codexHookUrl(o.baseUrl, o.sessionId, o.token) })}\n`);
  try {
    mergeHooksDoc(o.codexHome, codexHookCommand(o.node ?? process.execPath, script), script);
  } catch (e) {
    rmSync(marker, { force: true });
    throw e;
  }
  return { settingsFile: join(o.codexHome, "hooks.json"), env: { [CODEX_HOOK_SESSION_ENV]: o.sessionId } };
}

/** Removes one session's marker; strips our hooks.json handlers once no Codex marker remains. Best-effort. */
export function removeCodexHooks(hooksDir: string, codexHome: string, sessionId: string): void {
  rmSync(markerFile(hooksDir, sessionId), { force: true });
  if (!hasMarkers(hooksDir)) stripHooksDoc(codexHome, join(hooksDir, CODEX_HOOK_SCRIPT_NAME));
}

/** Removes orphan Codex markers (never Claude files) and strips our hooks.json handlers when no marker remains. */
export function sweepCodexHooks(hooksDir: string, codexHome: string, keep: (sessionId: string) => boolean): void {
  let names: string[] = [];
  try {
    names = readdirSync(hooksDir);
  } catch {}
  for (const name of names) {
    const m = MARKER_RE.exec(name);
    if (m && !keep(m[1]!)) rmSync(join(hooksDir, name), { force: true });
  }
  if (!hasMarkers(hooksDir)) stripHooksDoc(codexHome, join(hooksDir, CODEX_HOOK_SCRIPT_NAME));
}

// ---- Payload parsing and state reduction ------------------------------------------------------------------------------

const HOOK_FIELD_MAX = 512;
const HOOK_SUMMARY_MAX = 200;
const CODEX_KINDS = new Set<string>(CODEX_HOOK_EVENTS);

const str = (v: unknown): string | undefined => (typeof v === "string" ? (v.length > HOOK_FIELD_MAX ? v.slice(0, HOOK_FIELD_MAX) : v) : undefined);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** The useful Codex tool-input fields, in order: the first non-empty string names the tool call on one line. */
const INPUT_FIELDS = ["command", "description", "file_path", "path", "pattern", "query", "url", "prompt"] as const;

/** One line naming the Codex tool and its most useful input, capped at 200 chars (no newlines). */
export function summarizeCodexTool(tool: string, input: unknown): string {
  const obj = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : undefined;
  let detail: string | undefined;
  for (const field of INPUT_FIELDS) {
    const v = obj?.[field];
    if (typeof v === "string" && v.trim()) {
      detail = v;
      break;
    }
  }
  const text = oneLine(`${tool}${detail ? `: ${detail}` : ""}`);
  return text.length > HOOK_SUMMARY_MAX ? text.slice(0, HOOK_SUMMARY_MAX) : text;
}

/** Parses one untrusted Codex hook payload; undefined for anything that is not a known Codex event. Never throws. */
export function parseCodexHook(raw: unknown): CliHookEvent | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const kind = r.hook_event_name;
  if (typeof kind !== "string" || !CODEX_KINDS.has(kind)) return undefined;
  const event: CliHookEvent = { kind: kind as CliHookEventKind };
  const sessionId = str(r.session_id);
  const transcriptPath = str(r.transcript_path);
  const cwd = str(r.cwd);
  const toolName = str(r.tool_name);
  const toolUseId = str(r.tool_use_id);
  const promptId = str(r.turn_id);
  const source = str(r.source);
  const reason = str(r.reason);
  if (sessionId !== undefined) event.sessionId = sessionId;
  if (transcriptPath !== undefined) event.transcriptPath = transcriptPath;
  if (cwd !== undefined) event.cwd = cwd;
  if (toolName !== undefined) event.toolName = toolName;
  if (toolUseId !== undefined) event.toolUseId = toolUseId;
  if (promptId !== undefined) event.promptId = promptId;
  if (source !== undefined) event.source = source;
  if (reason !== undefined) event.reason = reason;
  if (toolName !== undefined) event.summary = summarizeCodexTool(toolName, r.tool_input);
  if (kind === "PermissionRequest" && r.tool_input !== undefined) event.toolInput = r.tool_input;
  return event;
}

export const initialCodexHookState = (): CliHookState => ({ live: "idle" });

const same = (a: CliHookState, b: CliHookState) => a.live === b.live && a.activity === b.activity && a.card?.cardId === b.card?.cardId && !!a.turn === !!b.turn;

const basename = (cwd: string | undefined) => (cwd ? (cwd.split("/").filter(Boolean).pop() ?? cwd) : undefined);

/** Resolve the open card as `decision` (the reducer keeps the rest of the state). */
const closeCard = (prev: CliHookState, decision: "allow" | "deny" | "timeout"): { next: CliHookState; effect: CliHookEffect } =>
  prev.card ? { next: { ...prev, card: undefined }, effect: { resolveCard: { cardId: prev.card.cardId, decision } } } : { next: prev, effect: {} };

/** A SessionEnd reason that means the pane is over (Codex 0.179.0 reports `other`; unknown/clear/resume do not exit). */
export const isCodexExitReason = (reason: string | undefined): boolean => reason === "other";

/** Reduces one Codex hook event: pure, idempotent, out-of-order safe; at most one display-only card. */
export function reduceCodexHook(prev: CliHookState, ev: CliHookEvent, ctx: CliHookReduceContext): CliHookReduceResult {
  switch (ev.kind) {
    case "SessionStart": {
      const cleared = ev.source === "clear";
      // SessionStart fires on the first prompt, not at TUI startup, and may land after a turn began: keep running then.
      const closed = closeCard(prev, "timeout");
      const live: CliHookLive = closed.next.turn ? "running" : "idle";
      const next: CliHookState = { ...closed.next, live, activity: cleared ? "cleared" : "started" };
      const effect: CliHookEffect = { ...closed.effect, state: live, activity: next.activity };
      if (ev.sessionId) effect.adopt = { cliSessionId: ev.sessionId, ...(ev.transcriptPath !== undefined && { transcriptPath: ev.transcriptPath }) };
      if (cleared) {
        const title = basename(ev.cwd);
        if (title) effect.titleReset = title;
        effect.transcriptChanged = true;
      }
      return { next, effect, changed: !same(prev, next) || !!effect.resolveCard || !!effect.adopt };
    }

    case "UserPromptSubmit": {
      const closed = closeCard(prev, "timeout");
      const next: CliHookState = { ...closed.next, live: "running", turn: true, activity: "prompt", ...(ev.promptId !== undefined && { promptId: ev.promptId }) };
      return { next, effect: { ...closed.effect, state: "running", activity: "prompt" }, changed: !same(prev, next) || !!closed.effect.resolveCard };
    }

    case "PreToolUse": {
      // A late tool event of the turn Stop/Interrupt ended is stale, not a new turn.
      if (ev.promptId !== undefined && prev.stoppedPromptId !== undefined && ev.promptId === prev.stoppedPromptId) return { next: prev, effect: {}, changed: false };
      // The TUI's own approval dialog owns the answer: keep needs_input and the card while it is open.
      if (prev.card) return { next: prev, effect: {}, changed: false };
      const activity = ev.summary ?? ev.toolName ?? "tool";
      const next: CliHookState = { ...prev, live: "running", turn: true, activity };
      return { next, effect: { state: "running", activity }, changed: !same(prev, next) };
    }

    case "PermissionRequest": {
      // Codex has no tool_use_id on PermissionRequest and no approval/denial hook: the card is keyed by tool + input
      // summary and cleared by PostToolUse/Stop/Interrupt/new prompt (or the display TTL).
      const closed = closeCard(prev, "timeout");
      const card: PermissionCard = {
        cardId: ctx.newId(),
        tool: ev.toolName ?? "tool",
        summary: ev.summary ?? ev.toolName ?? "tool",
        requestedAt: ctx.now,
        ...(ev.toolInput !== undefined && { input: ev.toolInput }),
      };
      const activity = ev.toolName ? `${ev.toolName} needs input` : "needs input";
      const next: CliHookState = { ...closed.next, live: "needs_input", turn: true, activity, card };
      return { next, effect: { ...closed.effect, state: "needs_input", activity, openCard: card }, changed: true };
    }

    case "PostToolUse": {
      // Codex fires PostToolUse for completed, failed and sandbox-denied runs alike: it ends the card/needs_input wait
      // (the TUI dialog was answered) and returns to running. Another tool's PostToolUse must not close this card.
      const card = prev.card;
      if (card && ev.toolName !== undefined && (card.tool !== ev.toolName || (ev.summary !== undefined && card.summary !== ev.summary))) return { next: prev, effect: {}, changed: false };
      const closed = closeCard(prev, "allow");
      const activity = `${ev.summary ?? ev.toolName ?? "tool"} done`;
      const next: CliHookState = { ...closed.next, live: "running", turn: true, activity };
      return { next, effect: { ...closed.effect, state: "running", activity }, changed: !same(prev, next) || !!closed.effect.resolveCard };
    }

    case "Stop": {
      const closed = closeCard(prev, "timeout");
      const next: CliHookState = { ...closed.next, live: "idle", turn: false, activity: undefined, ...(ev.promptId !== undefined && { stoppedPromptId: ev.promptId }) };
      const effect: CliHookEffect = { ...closed.effect, state: "idle", activity: null };
      const changed = !same(prev, next) || !!closed.effect.resolveCard || (ev.promptId !== undefined && ev.promptId !== prev.stoppedPromptId);
      return { next: changed ? next : prev, effect, changed };
    }

    case "Interrupt": {
      // Esc aborts the turn (Codex emits Interrupt, not Stop): back to idle at the prompt, close any open card as timeout.
      const closed = closeCard(prev, "timeout");
      const next: CliHookState = { ...closed.next, live: "idle", turn: false, activity: "interrupted", ...(ev.promptId !== undefined && { stoppedPromptId: ev.promptId }) };
      const effect: CliHookEffect = { ...closed.effect, state: "idle", activity: "interrupted" };
      return { next, effect, changed: !same(prev, next) || !!closed.effect.resolveCard };
    }

    case "SubagentStart": {
      const next: CliHookState = { ...prev, live: "running", turn: true, activity: "subagent" };
      return { next, effect: { state: "running", activity: "subagent" }, changed: !same(prev, next) };
    }

    case "SubagentStop": {
      const next: CliHookState = { ...prev, live: "idle", activity: "subagent done" };
      return { next, effect: { state: "idle", activity: "subagent done" }, changed: !same(prev, next) };
    }

    case "PreCompact": {
      const next: CliHookState = { ...prev, live: "running", turn: true, activity: "compacting" };
      return { next, effect: { state: "running", activity: "compacting" }, changed: !same(prev, next) };
    }

    case "PostCompact": {
      const live: CliHookLive = prev.turn ? "running" : "idle";
      const next: CliHookState = { ...prev, live, activity: "compacted" };
      return { next, effect: { state: live, activity: "compacted" }, changed: !same(prev, next) };
    }

    case "SessionEnd": {
      if (!isCodexExitReason(ev.reason)) return { next: prev, effect: {}, changed: false };
      const closed = closeCard(prev, "timeout");
      return { next: closed.next, effect: { ...closed.effect, state: "exited", exited: true }, changed: true };
    }

    default:
      // Claude-only kinds (Notification, PermissionDenied, PostToolUseFailure) are never produced by parseCodexHook.
      return { next: prev, effect: {}, changed: false };
  }
}

/** The card TTL: close the open card as timeout but keep needs_input (the TUI dialog may still be open). */
export function expireCodexCard(prev: CliHookState): CliHookReduceResult {
  const closed = closeCard(prev, "timeout");
  return { next: closed.next, effect: closed.effect, changed: !!closed.effect.resolveCard };
}
