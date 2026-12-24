// Pi hooks (ADR-0014, docs/terminal-first/pi-cli-spike.md): Pi has no hook config or hook transport. The adapter writes
// one small TypeScript extension per TUI Session (`<hooksDir>/pi-<sessionId>.ts`, 0600) and launches Pi with
// `--extension <file>`. The extension observes Pi lifecycle events and POSTs compact payloads to the session's loopback
// endpoint (the same URL/token shape as Claude/Codex). Its one input transform (GH-87) attaches a pasted image from THIS
// Session's own uploads folder as Pi image content — a `[Image #N]` marker from the daemon's map or a quoted upload path
// — and leaves every other path/text untouched; it never edits Pi's config, never registers commands or tools and never
// blocks other input. Every transport failure is swallowed. Pi has no built-in permission prompt, so the normalized hook
// state has no Permission Card.
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MAX_UPLOAD_BYTES, type ContextTokenBreakdown, type ContextUsage } from "@agent-deck/protocol";
import type { CliHookEffect, CliHookEvent, CliHookEventKind, CliHookLive, CliHookReduceContext, CliHookReduceResult, CliHookState } from "./adapter.ts";
import { isObj } from "../pi-util.ts";
import { PI_IMAGE_MAP_FILE } from "./pi-images.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXT_RE = /^pi-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.ts$/i;

/** The loopback URL of one Pi session's hook endpoint (same path/token shape as every hook). */
export const piHookUrl = (base: string, sessionId: string, token: string): string => `${base.replace(/\/+$/, "")}/api/hooks/${sessionId}/${token}`;

/** The extension file name of one TUI Session. */
export const piHookFile = (hooksDir: string, sessionId: string): string => join(hooksDir, `pi-${sessionId}.ts`);

const ensureDir = (dir: string) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {}
};

const writeAtomic = (file: string, text: string) => {
  ensureDir(dirname(file));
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

/** The generated per-session extension source. Plain JS-in-TS (jiti loads it directly); only Node builtins and no
 *  imports from Pi's packages. The `input` handler transforms an uploaded image path of THIS Session's uploads folder
 *  into Pi image content (`{action:"transform", text, images}`); every other path/text stays plain text. */
export const piHookExtensionSource = (o: { sessionId: string; token: string; baseUrl: string; uploadDir?: string }): string => {
  const url = piHookUrl(o.baseUrl, o.sessionId, o.token);
  return [
    'import { lstatSync, readFileSync, realpathSync } from "node:fs";',
    'import { basename, isAbsolute, relative, resolve as resolvePath, sep } from "node:path";',
    `const HOOK_URL = ${JSON.stringify(url)};`,
    `const SID = ${JSON.stringify(o.sessionId)};`,
    `const UPLOAD_DIR = ${o.uploadDir !== undefined ? JSON.stringify(o.uploadDir) : "null"};`,
    "const TIMEOUT = 2000;",
    "const pending = [];",
    "const flush = () => {",
    "  if (!pending.length) return;",
    "  for (const p of pending.splice(0)) {",
    "    try {",
    "      fetch(HOOK_URL, { method: \"POST\", headers: { \"content-type\": \"application/json\" }, body: JSON.stringify(p), signal: AbortSignal.timeout(TIMEOUT) }).catch(() => {});",
    "    } catch {}",
    "  }",
    "};",
    "const send = (payload, wait) => {",
    "  if (!wait) { pending.push(payload); return; }",
    "  try {",
    "    return fetch(HOOK_URL, { method: \"POST\", headers: { \"content-type\": \"application/json\" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(1500) }).catch(() => {});",
    "  } catch { return undefined; }",
    "};",
    "const str = (v, cap = 2000) => (typeof v === \"string\" ? (v.length > cap ? v.slice(0, cap) : v) : undefined);",
    "const num = (v) => (typeof v === \"number\" && Number.isFinite(v) ? v : undefined);",
    "const base = (ctx) => {",
    "  const out = { sessionId: SID, imageMarkers: true };",
    "  try {",
    "    const sm = ctx && ctx.sessionManager;",
    "    if (!sm) return out;",
    "    const id = sm.getSessionId && sm.getSessionId();",
    "    const file = sm.getSessionFile && sm.getSessionFile();",
    "    const cwd = sm.getCwd && sm.getCwd();",
    "    if (typeof id === \"string\" && id) out.sessionId = id;",
    "    if (typeof file === \"string\" && file) out.sessionFile = file;",
    "    if (typeof cwd === \"string\" && cwd) out.cwd = cwd;",
    "  } catch {}",
    "  return out;",
    "};",
    "const usage = (ctx) => {",
    "  try {",
    "    const u = ctx && ctx.getContextUsage && ctx.getContextUsage();",
    "    if (!u || typeof u.tokens !== \"number\" || typeof u.contextWindow !== \"number\" || u.contextWindow <= 0) return undefined;",
    "    let breakdown;",
    "    try {",
    "      const sm = ctx.sessionManager;",
    "      const branch = sm && sm.getBranch ? sm.getBranch() : [];",
    "      for (let i = branch.length - 1; i >= 0; i--) {",
    "        const m = branch[i] && branch[i].message;",
    "        if (m && m.role === \"assistant\" && m.usage) {",
    "          const us = m.usage; const b = {};",
    "          if (typeof us.input === \"number\") b.inputTokens = us.input;",
    "          if (typeof us.output === \"number\") b.outputTokens = us.output;",
    "          if (typeof us.cacheRead === \"number\") b.cachedInputTokens = us.cacheRead;",
    "          if (typeof us.reasoning === \"number\") b.reasoningTokens = us.reasoning;",
    "          if (Object.keys(b).length) breakdown = b;",
    "          break;",
    "        }",
    "      }",
    "    } catch {}",
    "    return { tokens: u.tokens, contextWindow: u.contextWindow, percent: typeof u.percent === \"number\" ? u.percent : 0, ...(breakdown && { breakdown }) };",
    "  } catch { return undefined; }",
    "};",
    "const capInput = (v) => {",
    "  try {",
    "    const s = JSON.stringify(v);",
    "    if (typeof s === \"string\" && s.length <= 16384) return v;",
    "    return { _truncated: true };",
    "  } catch { return {}; }",
    "};",
    "const summarize = (name, input) => {",
    "  const n = typeof name === \"string\" && name ? name : \"tool\";",
    "  if (input && typeof input === \"object\") {",
    "    const raw = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.query;",
    "    if (typeof raw === \"string\" && raw.trim()) return n + \": \" + raw.trim().slice(0, 160);",
    "  }",
    "  return n;",
    "};",
    "const IMAGE_MIME = { png: \"image/png\", jpg: \"image/jpeg\", jpeg: \"image/jpeg\", gif: \"image/gif\", webp: \"image/webp\" };",
    `const MAX_IMAGE_BYTES = ${MAX_UPLOAD_BYTES};`,
    "const CONTROL_CHARS = /[\\x00-\\x1f\\x7f]/;",
    "const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);",
    "const UPLOAD_ROOT = typeof UPLOAD_DIR === \"string\" && UPLOAD_DIR ? resolvePath(UPLOAD_DIR) : null;",
    `const IMAGE_MAP = UPLOAD_ROOT ? resolvePath(UPLOAD_ROOT, ${JSON.stringify(PI_IMAGE_MAP_FILE)}) : null;`,
    "const extOf = (p) => { const m = /\\.([^./\\\\]+)$/.exec(basename(p)); return m ? m[1].toLowerCase() : \"\"; };",
    "const inside = (file, root) => { const rel = relative(root, file); return rel !== \"\" && rel !== \"..\" && !rel.startsWith(\"..\" + sep) && !isAbsolute(rel); };",
    "const magicMatches = (ext, buf) => {",
    "  if (ext === \"png\") return buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC);",
    "  if (ext === \"jpg\" || ext === \"jpeg\") return buf.length >= 3 && buf[0] === 255 && buf[1] === 216 && buf[2] === 255;",
    "  if (ext === \"gif\") { const s = buf.subarray(0, 6).toString(\"latin1\"); return s === \"GIF87a\" || s === \"GIF89a\"; }",
    "  if (ext === \"webp\") return buf.length >= 12 && buf.subarray(0, 4).toString(\"latin1\") === \"RIFF\" && buf.subarray(8, 12).toString(\"latin1\") === \"WEBP\";",
    "  return false;",
    "};",
    "const isCandidate = (p, base) => {",
    "  if (typeof p !== \"string\" || !p || p.length > 4096 || !isAbsolute(p) || CONTROL_CHARS.test(p)) return false;",
    "  if (!IMAGE_MIME[extOf(p)]) return false;",
    "  const resolved = resolvePath(p);",
    "  return (!!UPLOAD_ROOT && inside(resolved, UPLOAD_ROOT)) || (!!base && inside(resolved, base));",
    "};",
    "const uploadBase = () => {",
    "  if (!UPLOAD_ROOT) return null;",
    "  try {",
    "    const st = lstatSync(UPLOAD_ROOT);",
    "    if (st.isSymbolicLink() || !st.isDirectory()) return null;",
    "    return realpathSync(UPLOAD_ROOT);",
    "  } catch { return null; }",
    "};",
    "const inspectUpload = (p, base) => {",
    "  const name = basename(p);",
    "  const ext = extOf(p);",
    "  const mimeType = IMAGE_MIME[ext];",
    "  if (!base) return { ok: false, message: \"this Session's uploads folder is unavailable\" };",
    "  let st;",
    "  try { st = lstatSync(p); } catch { return { ok: false, message: \"image file is no longer available: \" + name }; }",
    "  if (st.isSymbolicLink() || !st.isFile()) return { ok: false, message: \"not a regular image file: \" + name };",
    "  if (st.size <= 0 || st.size > MAX_IMAGE_BYTES) return { ok: false, message: \"image file is empty or too large: \" + name };",
    "  try {",
    "    const real = realpathSync(p);",
    "    if (!inside(real, base)) return { ok: false, message: \"image path is outside this Session's uploads: \" + name };",
    "    const buf = readFileSync(real);",
    "    if (buf.length <= 0 || buf.length > MAX_IMAGE_BYTES) return { ok: false, message: \"image file is empty or too large: \" + name };",
    "    if (!magicMatches(ext, buf)) return { ok: false, message: \"not a valid PNG, JPEG, GIF or WebP image: \" + name };",
    "    return { ok: true, mimeType, data: buf.toString(\"base64\") };",
    "  } catch { return { ok: false, message: \"image file is no longer available: \" + name }; }",
    "};",
    "const parseQuotedWord = (text, start) => {",
    "  let i = start;",
    "  let value = \"\";",
    "  const n = text.length;",
    "  while (i < n && !/\\s/.test(text[i])) {",
    "    const c = text[i];",
    "    if (c === \"'\") {",
    "      i++;",
    "      let closed = false;",
    "      while (i < n) {",
    "        if (text[i] === \"'\") { closed = true; i++; break; }",
    "        value += text[i++];",
    "      }",
    "      if (!closed) return null;",
    "    } else if (c === \"\\\\\") {",
    "      i++;",
    "      if (i >= n) return null;",
    "      value += text[i++];",
    "    } else { value += c; i++; }",
    "  }",
    "  return { start, end: i, value };",
    "};",
    "const findCandidates = (text, base) => {",
    "  const out = [];",
    "  const take = (start, end, value) => {",
    "    if (!isCandidate(value, base)) return false;",
    "    if (!out.some((x) => start < x.end && end > x.start)) out.push({ start, end, value });",
    "    return true;",
    "  };",
    "  for (let i = 0; i < text.length; i++) {",
    "    if (text[i] === \"'\") {",
    "      const q = parseQuotedWord(text, i);",
    "      if (q && take(q.start, q.end, q.value)) { i = q.end - 1; continue; }",
    "    }",
    "  }",
    "  let j = 0;",
    "  while (j < text.length) {",
    "    while (j < text.length && /\\s/.test(text[j])) j++;",
    "    if (j >= text.length) break;",
    "    const start = j;",
    "    while (j < text.length && !/\\s/.test(text[j])) j++;",
    "    if (text[start] !== \"'\") take(start, j, text.slice(start, j));",
    "  }",
    "  out.sort((a, b) => a.start - b.start);",
    "  return out;",
    "};",
    "const readImageMap = () => {",
    "  if (!IMAGE_MAP) return {};",
    "  try {",
    "    const st = lstatSync(IMAGE_MAP);",
    "    if (st.isSymbolicLink() || !st.isFile()) return {};",
    "    const raw = JSON.parse(readFileSync(IMAGE_MAP, \"utf8\"));",
    "    if (!raw || typeof raw !== \"object\" || Array.isArray(raw)) return {};",
    "    const out = {};",
    "    for (const [k, v] of Object.entries(raw)) if (/^[1-9][0-9]*$/.test(k) && typeof v === \"string\" && v) out[k] = v;",
    "    return out;",
    "  } catch { return {}; }",
    "};",
    "const findImageMarkers = (text, map, blocked) => {",
    "  const out = [];",
    "  const re = /\\[Image #([1-9][0-9]*)\\]/g;",
    "  for (const m of text.matchAll(re)) {",
    "    const start = m.index, end = start + m[0].length;",
    "    if (blocked.some((r) => start < r.end && end > r.start)) continue;",
    "    const value = map[m[1]];",
    "    if (!value) continue;",
    "    out.push({ start, end, value });",
    "  }",
    "  return out;",
    "};",
    "export default function (pi) {",
    "  const summaries = new Map();",
    "  pi.on(\"input\", async (ev, ctx) => {",
    "    const fail = (message) => {",
    "      const safe = String(message || \"image attachment failed\").replace(/[\\r\\n\\0]+/g, \" \").trim().slice(0, 300) || \"image attachment failed\";",
    "      send({ type: \"image_attach_failed\", message: safe, ...base(ctx) });",
    "      flush();",
    "      try { ctx && ctx.ui && ctx.ui.notify && ctx.ui.notify(\"Pi image attachment failed: \" + safe, \"error\"); } catch {}",
    "      try { ctx && ctx.ui && ctx.ui.setEditorText && ctx.ui.setEditorText(ev && ev.text); } catch {}",
    "      return { action: \"handled\" };",
    "    };",
    "    try {",
    "      if (!UPLOAD_ROOT || !ev || ev.source !== \"interactive\" || typeof ev.text !== \"string\" || !ev.text) return { action: \"continue\" };",
    "      const base = uploadBase();",
    "      const pathCandidates = findCandidates(ev.text, base);",
    "      const map = ev.text.includes(\"[Image #\") ? readImageMap() : {};",
    "      const markerCandidates = findImageMarkers(ev.text, map, pathCandidates);",
    "      const candidates = pathCandidates.concat(markerCandidates).sort((a, b) => a.start - b.start);",
    "      if (!candidates.length) return { action: \"continue\" };",
    "      if (!base) return fail(\"this Session's uploads folder is unavailable\");",
    "      const picked = [];",
    "      for (const w of candidates) {",
    "        if (!isCandidate(w.value, base)) return fail(\"image file is no longer available: \" + basename(w.value));",
    "        const res = inspectUpload(w.value, base);",
    "        if (!res.ok) return fail(res.message);",
    "        picked.push({ w, res });",
    "      }",
    "      const spans = [];",
    "      for (const { w } of picked) {",
    "        let s = w.start, e = w.end;",
    "        if (s > 0 && /\\s/.test(ev.text[s - 1])) s--;",
    "        else if (e < ev.text.length && /\\s/.test(ev.text[e])) e++;",
    "        spans.push([s, e]);",
    "      }",
    "      spans.sort((a, b) => a[0] - b[0]);",
    "      const merged = [];",
    "      for (const sp of spans) {",
    "        const last = merged[merged.length - 1];",
    "        if (last && sp[0] <= last[1]) last[1] = Math.max(last[1], sp[1]);",
    "        else merged.push(sp);",
    "      }",
    "      let text = \"\";",
    "      let pos = 0;",
    "      for (const [s, e] of merged) { text += ev.text.slice(pos, s); pos = e; }",
    "      text += ev.text.slice(pos);",
    "      const prior = ev.images && Array.isArray(ev.images) ? ev.images : [];",
    "      const images = prior.concat(picked.map(({ res }) => ({ type: \"image\", data: res.data, mimeType: res.mimeType })));",
    "      return { action: \"transform\", text, images };",
    "    } catch (e) {",
    "      return fail(\"unexpected error\");",
    "    }",
    "  });",
    "  pi.on(\"project_trust\", async (ev, ctx) => {",
    "    send({ type: \"project_trust\", cwd: str(ev && ev.cwd, 500) || base(ctx).cwd });",
    "    flush();",
    "  });",
    "  pi.on(\"session_start\", async (ev, ctx) => {",
    "    const u = usage(ctx);",
    "    send({ type: \"session_start\", reason: str(ev && ev.reason, 40), ...base(ctx), ...(u ? { contextUsage: u } : {}) });",
    "    flush();",
    "  });",
    "  pi.on(\"session_info_changed\", async (ev, ctx) => {",
    "    let name = ev && typeof ev.name === \"string\" ? ev.name : undefined;",
    "    try { name = ctx.sessionManager.getSessionName() || name; } catch {}",
    "    send({ type: \"session_info_changed\", ...(name ? { name: str(name, 200) } : {}) });",
    "    flush();",
    "  });",
    "  pi.on(\"session_tree\", async (ev, ctx) => {",
    "    const leaf = (v) => (v === null ? null : (typeof v === \"string\" && v ? str(v, 200) : undefined));",
    "    const next = ev ? leaf(ev.newLeafId) : undefined;",
    "    if (next === undefined) return;",
    "    const prev = ev ? leaf(ev.oldLeafId) : undefined;",
    "    send({ type: \"session_tree\", newLeafId: next, ...(prev !== undefined ? { oldLeafId: prev } : {}), ...base(ctx) });",
    "    flush();",
    "  });",
    "  pi.on(\"session_shutdown\", async (ev, ctx) => {",
    "    const u = usage(ctx);",
    "    await send({ type: \"session_shutdown\", reason: str(ev && ev.reason, 40), ...base(ctx), ...(u ? { contextUsage: u } : {}) }, true);",
    "  });",
    "  pi.on(\"before_agent_start\", async (ev, ctx) => {",
    "    if (ev && ev.messageType === \"user\") send({ type: \"before_agent_start\", ...base(ctx) });",
    "    flush();",
    "  });",
    "  pi.on(\"agent_settled\", async (ev, ctx) => {",
    "    const u = usage(ctx);",
    "    send({ type: \"agent_settled\", aborted: !!(ev && ev.aborted), ...base(ctx), ...(u ? { contextUsage: u } : {}) });",
    "    flush();",
    "  });",
    "  pi.on(\"ui_prompt_start\", async (ev, ctx) => {",
    "    send({ type: \"ui_prompt_start\", kind: str(ev && ev.kind, 40), title: str(ev && ev.title, 200) });",
    "    flush();",
    "  });",
    "  pi.on(\"ui_prompt_end\", async (ev, ctx) => {",
    "    send({ type: \"ui_prompt_end\", kind: str(ev && ev.kind, 40), title: str(ev && ev.title, 200) });",
    "    flush();",
    "  });",
    "  pi.on(\"session_before_compact\", async () => {",
    "    send({ type: \"session_before_compact\" });",
    "    flush();",
    "  });",
    "  pi.on(\"session_compact\", async (ev, ctx) => {",
    "    const u = usage(ctx);",
    "    send({ type: \"session_compact\", ...base(ctx), ...(u ? { contextUsage: u } : {}) });",
    "    flush();",
    "  });",
    "  pi.on(\"tool_call\", async (ev, ctx) => {",
    "    const name = str(ev && ev.toolName, 120) || \"tool\";",
    "    const id = str(ev && ev.toolCallId, 200) || \"\";",
    "    const input = capInput(ev && ev.input);",
    "    const summary = summarize(name, ev && ev.input);",
    "    if (id) summaries.set(id, summary);",
    "    send({ type: \"tool_call\", toolName: name, toolCallId: id, input, summary });",
    "    flush();",
    "  });",
    "  pi.on(\"tool_execution_end\", async (ev, ctx) => {",
    "    const name = str(ev && ev.toolName, 120) || \"tool\";",
    "    const id = str(ev && ev.toolCallId, 200) || \"\";",
    "    const summary = summaries.get(id) || name;",
    "    summaries.delete(id);",
    "    let exitCode;",
    "    try { exitCode = num(ev && ev.result && ev.result.structuredContent && ev.result.structuredContent.exit_code); } catch {}",
    "    send({ type: \"tool_execution_end\", toolName: name, toolCallId: id, summary, isError: !!(ev && ev.isError), durationMs: num(ev && ev.durationMs), ...(exitCode !== undefined ? { exitCode } : {}) });",
    "    flush();",
    "  });",
    "}",
    "",
  ].join("\n");
};

/** Writes one session's extension file (0600) and returns its path. */
export function installPiHookExtension(o: { sessionId: string; token: string; baseUrl: string; hooksDir: string; uploadDir?: string }): { settingsFile: string } {
  const file = piHookFile(o.hooksDir, o.sessionId);
  const source = piHookExtensionSource(o);
  writeAtomic(file, source);
  return { settingsFile: file };
}

/** Removes one session's extension file. */
export function removePiHookExtension(hooksDir: string, sessionId: string): void {
  try {
    rmSync(piHookFile(hooksDir, sessionId), { force: true });
  } catch {}
}

/** Removes extension files of sessions `keep` rejects (orphan sweep after the reconcile). */
export function sweepPiHookExtensions(hooksDir: string, keep: (sessionId: string) => boolean): void {
  let names: string[];
  try {
    names = readdirSync(hooksDir);
  } catch {
    return;
  }
  for (const name of names) {
    const m = EXT_RE.exec(name);
    if (!m) continue;
    if (keep(m[1]!)) continue;
    try {
      rmSync(join(hooksDir, name), { force: true });
    } catch {}
  }
}

const str = (v: unknown, cap = 2000): string | undefined => (typeof v === "string" ? (v.length > cap ? v.slice(0, cap) : v) : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Normalizes an extension-reported context usage (`ctx.getContextUsage()` + optional breakdown) into ContextUsage. */
export function piContextUsage(raw: unknown): ContextUsage | undefined {
  if (!isObj(raw)) return undefined;
  const window = num(raw.contextWindow);
  const tokens = num(raw.tokens);
  if (!window || window <= 0 || tokens === undefined || tokens < 0) return undefined;
  const used = Math.min(Math.round(tokens), Math.round(window));
  if (used <= 0) return undefined;
  const rawB = isObj(raw.breakdown) ? raw.breakdown : undefined;
  const breakdown: ContextTokenBreakdown = {};
  if (rawB) {
    const input = num(rawB.inputTokens);
    const output = num(rawB.outputTokens);
    const cached = num(rawB.cachedInputTokens);
    const reasoning = num(rawB.reasoningTokens);
    if (input !== undefined) breakdown.inputTokens = input;
    if (output !== undefined) breakdown.outputTokens = output;
    if (cached !== undefined) breakdown.cachedInputTokens = cached;
    if (reasoning !== undefined) breakdown.reasoningTokens = reasoning;
  }
  const maxTokens = Math.round(window);
  return {
    totalTokens: used,
    maxTokens,
    percentage: Math.round((used / maxTokens) * 100),
    categories: [
      { name: "Used", tokens: used, kind: "used" },
      { name: "Free", tokens: Math.max(0, maxTokens - used), kind: "free" },
    ],
    ...(Object.keys(breakdown).length > 0 && { breakdown }),
  };
}

/** The settled boundaries at which Pi reports `ctx.getContextUsage()`. Assistant `message_end` is mid-turn, not settled. */
const PI_SETTLED_CONTEXT_EVENTS = new Set(["session_start", "agent_settled", "session_compact", "session_shutdown"]);

/** Extracts a settled context-usage update from a Pi hook payload (`contextUsage` on a settled lifecycle event). */
export function piContextUsageFromHook(payload: unknown): { cliSessionId: string; usage: ContextUsage } | undefined {
  if (!isObj(payload)) return undefined;
  const type = str(payload.type, 60);
  if (!type || !PI_SETTLED_CONTEXT_EVENTS.has(type)) return undefined;
  const sessionId = str(payload.sessionId, 200);
  if (!sessionId) return undefined;
  const usage = piContextUsage(payload.contextUsage);
  return usage ? { cliSessionId: sessionId, usage } : undefined;
}

/** Parses one untrusted Pi hook payload into the normalized hook event; undefined for anything unknown. Never throws. */
export function parsePiHook(payload: unknown): CliHookEvent | undefined {
  if (!isObj(payload)) return undefined;
  const type = str(payload.type, 60);
  if (!type) return undefined;
  const event: CliHookEvent = { kind: "SessionStart" };
  const set = (kind: CliHookEventKind) => {
    event.kind = kind;
  };
  const common = () => {
    const sessionId = str(payload.sessionId, 200);
    const transcriptPath = str(payload.sessionFile, 4096) ?? str(payload.transcriptPath, 4096);
    const cwd = str(payload.cwd, 4096);
    if (sessionId) event.sessionId = sessionId;
    if (transcriptPath) event.transcriptPath = transcriptPath;
    if (cwd) event.cwd = cwd;
  };
  switch (type) {
    case "session_start": {
      set("SessionStart");
      common();
      const reason = str(payload.reason, 40);
      if (reason) event.source = reason;
      return event;
    }
    case "session_shutdown": {
      set("SessionEnd");
      const reason = str(payload.reason, 40);
      if (reason) event.reason = reason;
      return event;
    }
    case "before_agent_start": {
      set("UserPromptSubmit");
      common();
      return event;
    }
    case "tool_call": {
      set("PreToolUse");
      common();
      const toolName = str(payload.toolName, 120);
      const toolUseId = str(payload.toolCallId, 200);
      if (toolName) event.toolName = toolName;
      if (toolUseId) event.toolUseId = toolUseId;
      event.summary = str(payload.summary, 300) ?? toolName ?? "tool";
      return event;
    }
    case "tool_execution_end": {
      set(payload.isError ? "PostToolUseFailure" : "PostToolUse");
      common();
      const toolName = str(payload.toolName, 120);
      const toolUseId = str(payload.toolCallId, 200);
      if (toolName) event.toolName = toolName;
      if (toolUseId) event.toolUseId = toolUseId;
      event.summary = str(payload.summary, 300) ?? toolName ?? "tool";
      return event;
    }
    case "agent_settled": {
      set(payload.aborted ? "Interrupt" : "Stop");
      common();
      return event;
    }
    case "ui_prompt_start": {
      set("UiPromptStart");
      event.summary = str(payload.title, 200) ?? str(payload.kind, 40) ?? "needs input";
      return event;
    }
    case "ui_prompt_end": {
      set("UiPromptEnd");
      event.summary = str(payload.title, 200) ?? str(payload.kind, 40);
      return event;
    }
    case "project_trust": {
      set("UiPromptStart");
      event.summary = "trust project";
      const cwd = str(payload.cwd, 4096);
      if (cwd) event.cwd = cwd;
      return event;
    }
    case "session_info_changed": {
      set("TitleChanged");
      return event;
    }
    case "session_before_compact": {
      set("PreCompact");
      return event;
    }
    case "session_compact": {
      set("PostCompact");
      return event;
    }
    case "context_usage": {
      set("ContextUsage");
      return event;
    }
    case "image_attach_failed": {
      set("AttachFailed");
      common();
      const safe = (str(payload.message, 300) ?? "").replace(/[\r\n\0]+/g, " ").trim();
      event.message = safe || "Image attachment failed";
      return event;
    }
    case "session_tree": {
      const rawNew = payload.newLeafId;
      if (rawNew !== null && (typeof rawNew !== "string" || !rawNew || rawNew.length > 200)) return undefined;
      const rawOld = payload.oldLeafId;
      if (rawOld !== undefined && rawOld !== null && (typeof rawOld !== "string" || !rawOld || rawOld.length > 200)) return undefined;
      set("SessionTree");
      common();
      event.newLeafId = rawNew;
      if (rawOld !== undefined) event.oldLeafId = rawOld;
      return event;
    }
    default:
      return undefined;
  }
}

export const initialPiHookState = (): CliHookState => ({ live: "idle" });

const same = (a: CliHookState, b: CliHookState) => a.live === b.live && a.activity === b.activity && a.card?.cardId === b.card?.cardId && !!a.turn === !!b.turn && a.error === b.error;

/** Pi reports `session_shutdown.reason === "quit"` when the TUI exits; new/resume/fork/reload switch within the process. */
export const isPiExitReason = (reason: string | undefined): boolean => reason === "quit" || reason === "other";

/** Reduces one normalized Pi hook event into the runtime state. Pi never opens a Permission Card (no native prompt). */
export function reducePiHook(prev: CliHookState, ev: CliHookEvent, _ctx: CliHookReduceContext): CliHookReduceResult {
  switch (ev.kind) {
    case "SessionStart": {
      const live: CliHookLive = prev.turn ? "running" : "idle";
      const activity = ev.source === "clear" ? "cleared" : "started";
      const next: CliHookState = { ...prev, live, activity, error: undefined };
      const effect: CliHookEffect = { state: live, activity };
      if (ev.sessionId) effect.adopt = { cliSessionId: ev.sessionId, ...(ev.transcriptPath !== undefined && { transcriptPath: ev.transcriptPath }) };
      return { next, effect, changed: !same(prev, next) || !!effect.adopt };
    }
    case "UserPromptSubmit": {
      const next: CliHookState = { ...prev, live: "running", turn: true, activity: "prompt", error: undefined };
      return { next, effect: { state: "running", activity: "prompt" }, changed: !same(prev, next) };
    }
    case "PreToolUse": {
      if (ev.toolUseId !== undefined && prev.stoppedPromptId !== undefined && ev.toolUseId === prev.stoppedPromptId) return { next: prev, effect: {}, changed: false };
      const activity = ev.summary ?? ev.toolName ?? "tool";
      const next: CliHookState = { ...prev, live: "running", turn: true, activity };
      return { next, effect: { state: "running", activity }, changed: !same(prev, next) };
    }
    case "PostToolUse":
    case "PostToolUseFailure": {
      const activity = `${ev.summary ?? ev.toolName ?? "tool"} ${ev.kind === "PostToolUse" ? "done" : "failed"}`;
      const next: CliHookState = { ...prev, live: "running", turn: true, activity };
      return { next, effect: { state: "running", activity }, changed: !same(prev, next) };
    }
    case "Stop": {
      const next: CliHookState = { ...prev, live: "idle", turn: false, activity: undefined, ...(ev.promptId !== undefined && { stoppedPromptId: ev.promptId }) };
      return { next, effect: { state: "idle", activity: null }, changed: !same(prev, next) };
    }
    case "Interrupt": {
      const next: CliHookState = { ...prev, live: "idle", turn: false, activity: "interrupted" };
      return { next, effect: { state: "idle", activity: "interrupted" }, changed: !same(prev, next) };
    }
    case "UiPromptStart": {
      const activity = ev.summary ?? "needs input";
      const next: CliHookState = { ...prev, live: "needs_input", activity };
      return { next, effect: { state: "needs_input", activity }, changed: !same(prev, next) };
    }
    case "UiPromptEnd": {
      const live: CliHookLive = prev.turn ? "running" : "idle";
      const activity = prev.turn ? "running" : undefined;
      const next: CliHookState = { ...prev, live, activity };
      return { next, effect: { state: live, activity: activity ?? null }, changed: !same(prev, next) };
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
      if (!isPiExitReason(ev.reason)) return { next: prev, effect: {}, changed: false };
      return { next: prev, effect: { state: "exited", exited: true }, changed: true };
    }
    case "AttachFailed": {
      const next: CliHookState = { ...prev, error: ev.message ?? "Image attachment failed" };
      return { next, effect: {}, changed: !same(prev, next) };
    }
    case "ContextUsage":
    case "TitleChanged":
    case "SessionTree":
      return { next: prev, effect: { transcriptChanged: true }, changed: false };
    default:
      return { next: prev, effect: {}, changed: false };
  }
}

export function expirePiCard(prev: CliHookState): CliHookReduceResult {
  return { next: prev, effect: {}, changed: false };
}

/** No trust prompt: Pi loads `-e` extensions because agent-deck passed them explicitly; project trust is separate. */
export const PI_HOOK_FILE_EXT_RE = EXT_RE;
export const PI_HOOK_UUID_RE = UUID_RE;
