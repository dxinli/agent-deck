// Shared Codex image locating and validation (GH-72): Codex stores pasted clipboard images in the system temp folder as
// `codex-clipboard-<id>.<image ext>` (observed real Codex 0.179 rollouts). Only validated regular files named that way,
// inside Codex's own image roots, are read or located; everything else is ignored. Read-only (C5): lstat/realpath/read only.
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isPromptImage, MAX_UPLOAD_BYTES } from "@claude-ui/protocol";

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

const mimeOfName = (name: string): string | undefined => {
  const ext = /\.[^.]+$/.exec(name)?.[0].toLowerCase() ?? "";
  return MIME_BY_EXT[ext];
};

export type CodexImageFile = { path: string; root: string; mime: string; size: number };

/** A validated Codex clipboard image path: absolute, `codex-clipboard-*` with a prompt image extension, a regular
 *  non-symlink file inside one of `bases`, non-empty and within the upload cap. Returns its real path, real root and size. */
export function validateCodexImage(path: unknown, bases: string[]): CodexImageFile | undefined {
  if (typeof path !== "string" || !path || !isAbsolute(path)) return undefined;
  const name = basename(path);
  if (!CLIPBOARD_NAME.test(name)) return undefined;
  const mime = mimeOfName(name);
  if (!mime || !isPromptImage(mime)) return undefined;
  for (const base of bases) {
    try {
      let root: string;
      try {
        if (!statSync(base).isDirectory()) continue;
        root = realpathSync(base);
      } catch {
        continue;
      }
      let lf: ReturnType<typeof lstatSync>;
      try {
        lf = lstatSync(path);
      } catch {
        continue;
      }
      if (lf.isSymbolicLink() || !lf.isFile()) continue;
      if (lf.size <= 0 || lf.size > CODEX_IMAGE_MAX_BYTES) continue;
      const file = realpathSync(path);
      if (!inside(file, root)) continue;
      return { path: file, root, mime, size: lf.size };
    } catch {
      continue;
    }
  }
  return undefined;
}

/** A validated `data:<image>;base64,<data>` URL's media type, base64 and decoded size, or undefined. */
export function parseCodexImageDataUrl(src: unknown): { mime: string; base64: string; bytes: number } | undefined {
  if (typeof src !== "string") return undefined;
  const m = IMAGE_DATA_URL.exec(src);
  if (!m || !isPromptImage(m[1]!)) return undefined;
  const bytes = Math.floor((m[2]!.length * 3) / 4);
  if (bytes <= 0 || bytes > CODEX_IMAGE_MAX_BYTES) return undefined;
  return { mime: m[1]!, base64: m[2]!, bytes };
}

/** Reads a validated Codex image file (read-only) and returns its data URL, or undefined when unreadable/too large. */
export function readCodexImageDataUrl(found: CodexImageFile): string | undefined {
  try {
    const st = lstatSync(found.path);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > CODEX_IMAGE_MAX_BYTES) return undefined;
    const buf = readFileSync(found.path);
    if (buf.length <= 0 || buf.length > CODEX_IMAGE_MAX_BYTES) return undefined;
    return `data:${found.mime};base64,${buf.toString("base64")}`;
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

/** The latest `[Image #N]` marker path mapping in a Codex rollout (from the response_item wrapper text), falling back
 *  to the Nth `local_image` path in item_completed order. Read-only and bounded per line. */
function scanPromptImagePaths(file: string, onPaths: (wrapper: Map<number, string>, local: string[]) => void): void {
  const wrapper = new Map<number, string>();
  const local: string[] = [];
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const decoder = new StringDecoder("utf8");
    const buf = Buffer.allocUnsafe(256 * 1024);
    let pending = "";
    let skipping = false;
    const scanLine = (line: string) => {
      WRAPPER_RE.lastIndex = 0;
      for (const m of line.matchAll(WRAPPER_RE)) {
        const n = Number(m[1]);
        if (Number.isInteger(n) && n > 0) wrapper.set(n, decodeJsonString(m[2]!));
      }
      if (line.length > MAX_SCAN_LINE) return;
      let row: Record<string, any>;
      try {
        row = JSON.parse(line) as Record<string, any>;
      } catch {
        return;
      }
      const payload = row.payload;
      if (row.type !== "event_msg" || payload?.type !== "item_completed" || payload.item?.type !== "UserMessage" || !Array.isArray(payload.item.content)) return;
      for (const block of payload.item.content) {
        if (block && typeof block === "object" && block.type === "local_image" && typeof block.path === "string" && block.path) local.push(block.path);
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
          WRAPPER_RE.lastIndex = 0;
          for (const m of pending.matchAll(WRAPPER_RE)) {
            const n = Number(m[1]);
            if (Number.isInteger(n) && n > 0) wrapper.set(n, decodeJsonString(m[2]!));
          }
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

/** Resolves the validated Codex clipboard file for a `[Image #N]` marker in a rollout, or undefined when absent/outside. */
export function findCodexPromptImage(file: string, n: number, bases: string[]): { path: string; root: string } | undefined {
  if (!Number.isInteger(n) || n < 1) return undefined;
  let raw: string | undefined;
  scanPromptImagePaths(file, (wrapper, local) => {
    raw = wrapper.get(n) ?? local[n - 1];
  });
  if (!raw) return undefined;
  const found = validateCodexImage(raw, bases);
  return found ? { path: found.path, root: found.root } : undefined;
}