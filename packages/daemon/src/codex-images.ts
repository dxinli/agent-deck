// Shared Codex image locating/validation (GH-72) and uploaded-image attachment input (GH-73): Codex stores pasted
// clipboard images in the system temp folder as `codex-clipboard-<id>.<image ext>` (observed real Codex 0.179 rollouts).
// Only validated regular files named that way, inside Codex's own image roots, are read or located for preview;
// uploaded images for attachment are checked by the same image validation and shell-quoted for the TUI path input.
// Read-only (C5): lstat/realpath/read only.
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isPromptImage, MAX_UPLOAD_BYTES } from "@agent-deck/protocol";
import { parseSalvagedBase64 } from "./tui-hooks/transcript-stream.ts";

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const CLIPBOARD_NAME = /^codex-clipboard-[A-Za-z0-9._-]+\.(png|jpe?g|gif|webp)$/i;
const IMAGE_DATA_URL = /^data:([^;,]+);base64,([A-Za-z0-9+/]+={0,2})$/;
/** Largest Codex image read or served (matches the upload limit). */
export const CODEX_IMAGE_MAX_BYTES = MAX_UPLOAD_BYTES;

/** Codex's image roots: the system temp folder by default; tests pass a fake temp folder. */
export const codexImageBases = (configured?: string[]): string[] => configured ?? [tmpdir()];

const inside = (p: string, dir: string) => {
  const rel = relative(dir, p);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const imageMagicMatches = (ext: string, head: Buffer): boolean => {
  if (ext === "png") return head.length >= 8 && head.subarray(0, 8).equals(PNG_MAGIC);
  if (ext === "jpg" || ext === "jpeg") return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  if (ext === "gif") {
    const sig = head.subarray(0, 6).toString("latin1");
    return sig === "GIF87a" || sig === "GIF89a";
  }
  if (ext === "webp") return head.length >= 12 && head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP";
  return false;
};

export type PromptImageCheck =
  | { ok: true; image: { path: string; root?: string; mime: string; size: number } }
  | { ok: false; stage: "path" | "name" | "type" | "size" | "unavailable" | "magic" | "outside"; message: string };

/** One validation path for prompt images (preview/transcript) and uploaded attachment inputs: absolute path, allowed
 *  extension, non-symlink regular file, size cap, magic bytes matching the extension, optionally a clipboard filename
 *  and containment inside one of `bases`. `label` names the CLI in the unsupported-type message. Read-only (C5). */
export function inspectPromptImageFile(path: unknown, o: { label?: string; clipboardName?: boolean; bases?: string[] } = {}): PromptImageCheck {
  if (typeof path !== "string" || !path || path.length > 4096 || !isAbsolute(path)) return { ok: false, stage: "path", message: "image path must be an absolute path" };
  if (CONTROL_CHARS.test(path)) return { ok: false, stage: "path", message: "image path cannot contain control characters" };
  const name = basename(path);
  const ext = /\.([^./\\]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
  const mime = MIME_BY_EXT[`.${ext}`];
  if (!mime || !isPromptImage(mime)) return { ok: false, stage: "name", message: `${o.label ?? "This CLI"} can only attach PNG, JPEG, GIF or WebP images: ${name}` };
  if (o.clipboardName && !CLIPBOARD_NAME.test(name)) return { ok: false, stage: "name", message: `not a Codex clipboard image: ${name}` };
  let lf: ReturnType<typeof lstatSync>;
  try {
    lf = lstatSync(path);
  } catch {
    return { ok: false, stage: "unavailable", message: `image file is no longer available: ${name}` };
  }
  if (lf.isSymbolicLink() || !lf.isFile()) return { ok: false, stage: "type", message: `not a regular image file: ${name}` };
  if (lf.size <= 0 || lf.size > CODEX_IMAGE_MAX_BYTES) return { ok: false, stage: "size", message: `image file is empty or too large: ${name}` };
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const head = Buffer.alloc(12);
    const n = readSync(fd, head, 0, head.length, 0);
    if (!imageMagicMatches(ext, head.subarray(0, n))) return { ok: false, stage: "magic", message: `not a valid PNG, JPEG, GIF or WebP image: ${name}` };
  } catch {
    return { ok: false, stage: "unavailable", message: `image file is no longer available: ${name}` };
  } finally {
    if (fd !== undefined)
      try {
        closeSync(fd);
      } catch {}
  }
  if (!o.bases || !o.bases.length) return { ok: true, image: { path, mime, size: lf.size } };
  for (const base of o.bases) {
    try {
      let root: string;
      try {
        if (!statSync(base).isDirectory()) continue;
        root = realpathSync(base);
      } catch {
        continue;
      }
      const file = realpathSync(path);
      if (!inside(file, root)) continue;
      return { ok: true, image: { path: file, root, mime, size: lf.size } };
    } catch {
      continue;
    }
  }
  return { ok: false, stage: "outside", message: `image path is outside the allowed image folder: ${name}` };
}

/** POSIX single-quote shell word: Codex's TUI parses shell-style quotes before recognizing an image path, and Pi's
 *  per-session extension parses the same quoted token back into a path. */
export const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** Validates an uploaded image file for Codex attachment and returns the terminal input that attaches it (the quoted
 *  path plus a space). The Codex TUI recognizes the path token, copies it into its own clipboard temp file and replaces
 *  it with an `[Image #N]` marker (verified against codex-cli 0.179.0); a failed validation returns an error with no
 *  input so the prompt text stays untouched. Read-only (C5): lstat/read only. The manager also restricts `path` to this
 *  Session's own uploads folder (C9). */
export function codexAttachmentInput(path: unknown): { input: string } | { code: "bad_request" | "image_unsupported"; message: string } {
  const checked = inspectPromptImageFile(path, { label: "Codex" });
  if (!checked.ok) return { code: checked.stage === "path" ? "bad_request" : "image_unsupported", message: checked.message };
  return { input: `${shellQuote(path as string)} ` };
}

export type CodexImageFile = { path: string; root: string; mime: string; size: number };

/** A validated Codex clipboard image path: absolute, `codex-clipboard-*` with a prompt image extension, a regular
 *  non-symlink file inside one of `bases`, non-empty and within the upload cap, with magic bytes matching the extension.
 *  Returns its real path, real root and size. */
export function validateCodexImage(path: unknown, bases: string[]): CodexImageFile | undefined {
  const checked = inspectPromptImageFile(path, { clipboardName: true, bases });
  return checked.ok && checked.image.root ? { path: checked.image.path, root: checked.image.root, mime: checked.image.mime, size: checked.image.size } : undefined;
}

/** A validated `data:<image>;base64,<data>` URL's media type, base64 and decoded size, or undefined. A salvaged
 *  placeholder (from an over-limit line) reports `omitted: true` with the original decoded size and no payload. */
export function parseCodexImageDataUrl(src: unknown): { mime: string; base64: string; bytes: number; omitted?: boolean } | undefined {
  if (typeof src !== "string") return undefined;
  const salvaged = parseSalvagedBase64(src);
  if (salvaged) {
    const m = salvaged.prefix ? /^data:([^;,]+);base64,/.exec(salvaged.prefix) : null;
    if (!m || !isPromptImage(m[1]!)) return undefined;
    const payloadLength = Math.max(0, salvaged.length - m[0].length);
    const bytes = Math.floor((payloadLength * 3) / 4);
    if (bytes <= 0 || bytes > CODEX_IMAGE_MAX_BYTES) return undefined;
    return { mime: m[1]!, base64: "", bytes, omitted: true };
  }
  const m = IMAGE_DATA_URL.exec(src);
  if (!m || !isPromptImage(m[1]!)) return undefined;
  const bytes = Math.floor((m[2]!.length * 3) / 4);
  if (bytes <= 0 || bytes > CODEX_IMAGE_MAX_BYTES) return undefined;
  return { mime: m[1]!, base64: m[2]!, bytes };
}

/** Reads a validated Codex image file (read-only) and returns its media type, base64 payload and decoded size, or
 *  undefined when unreadable/too large. */
export function readCodexImageData(found: CodexImageFile): { mime: string; base64: string; bytes: number } | undefined {
  try {
    const st = lstatSync(found.path);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > CODEX_IMAGE_MAX_BYTES) return undefined;
    const buf = readFileSync(found.path);
    if (buf.length <= 0 || buf.length > CODEX_IMAGE_MAX_BYTES) return undefined;
    return { mime: found.mime, base64: buf.toString("base64"), bytes: buf.length };
  } catch {
    return undefined;
  }
}

const WRAPPER_RE = /<image name=\[Image #(\d+)\] path=\\"((?:[^"\\]|\\.)*)\\">/g;
const MAX_SCAN_LINE = 512 * 1024;
const MAX_PENDING = 64 * 1024 * 1024;

const decodeJsonString = (raw: string): string => {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw.replaceAll('\\"', '"').replaceAll("\\\\", "\\");
  }
};

type PromptImagePaths = { wrapper: Map<number, string[]>; local: Map<number, string[]> };
const pushPath = (map: Map<number, string[]>, n: number, path: string) => {
  const list = map.get(n);
  if (list) list.push(path);
  else map.set(n, [path]);
};

/** All `[Image #N]` marker path occurrences in a Codex rollout, in file order (from the response_item wrapper text),
 *  falling back to the Nth `local_image` path of each item_completed UserMessage. Read-only and bounded per line. */
function scanPromptImagePaths(file: string, onPaths: (wrapper: Map<number, string[]>, local: Map<number, string[]>) => void): void {
  const wrapper = new Map<number, string[]>();
  const local = new Map<number, string[]>();
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const decoder = new StringDecoder("utf8");
    const buf = Buffer.allocUnsafe(256 * 1024);
    let pending = "";
    let skipping = false;
    const scanWrappers = (text: string) => {
      WRAPPER_RE.lastIndex = 0;
      for (const m of text.matchAll(WRAPPER_RE)) {
        const n = Number(m[1]);
        if (Number.isInteger(n) && n > 0) pushPath(wrapper, n, decodeJsonString(m[2]!));
      }
    };
    const scanLine = (line: string) => {
      scanWrappers(line);
      if (line.length > MAX_SCAN_LINE) return;
      let row: Record<string, any>;
      try {
        row = JSON.parse(line) as Record<string, any>;
      } catch {
        return;
      }
      const payload = row.payload;
      if (row.type !== "event_msg" || payload?.type !== "item_completed" || payload.item?.type !== "UserMessage" || !Array.isArray(payload.item.content)) return;
      let index = 0;
      for (const block of payload.item.content) {
        if (block && typeof block === "object" && block.type === "local_image" && typeof block.path === "string" && block.path) {
          index++;
          pushPath(local, index, block.path);
        }
      }
    };
    for (;;) {
      const read = readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      const text = pending + decoder.write(buf.subarray(0, read));
      pending = "";
      let start = 0;
      for (;;) {
        const nl = text.indexOf("\n", start);
        if (nl < 0) break;
        const line = text.slice(start, nl);
        start = nl + 1;
        if (skipping) {
          skipping = false;
          continue;
        }
        scanLine(line);
      }
      if (start < text.length) {
        if (skipping) continue;
        pending = text.slice(start);
        if (pending.length > MAX_PENDING) {
          // A huge line (many inline images): scan its decoded prefix for marker wrappers, then skip to its end.
          scanWrappers(pending);
          pending = "";
          skipping = true;
        }
      }
    }
    const tail = pending + decoder.end();
    if (tail && !skipping) scanLine(tail);
  } catch {
    // unreadable/missing rollout: no image mapping
  } finally {
    if (fd !== undefined)
      try {
        closeSync(fd);
      } catch {}
  }
  onPaths(wrapper, local);
}

/** Resolves the validated Codex clipboard file for a `[Image #N]` marker in a rollout, or undefined when absent/outside.
 *  `occurrence` (0-based) picks which `[Image #N]` marker of the conversation (turn order) is meant; absent picks the
 *  latest for older clients. */
export function findCodexPromptImage(file: string, n: number, bases: string[], occurrence?: number): { path: string; root: string } | undefined {
  if (!Number.isInteger(n) || n < 1) return undefined;
  if (occurrence !== undefined && (!Number.isInteger(occurrence) || occurrence < 0)) return undefined;
  let raw: string | undefined;
  scanPromptImagePaths(file, (wrapper, local) => {
    const wrappers = wrapper.get(n);
    const locals = local.get(n);
    raw = occurrence === undefined ? (wrappers?.at(-1) ?? locals?.[0]) : (wrappers?.[occurrence] ?? locals?.[occurrence]);
  });
  if (!raw) return undefined;
  const found = validateCodexImage(raw, bases);
  return found ? { path: found.path, root: found.root } : undefined;
}
