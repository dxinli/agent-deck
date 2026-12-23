// Pi uploaded-image markers: the daemon writes `[Image #N]` into Pi's prompt and records N -> uploaded file in this
// Session's own uploads folder (`<uploadDir>/.pi-images.json`); the per-session extension reads the same file when the
// prompt is submitted, and `tui.image` resolves N for the terminal's hover/click preview (like Claude/Codex).
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspectPromptImageFile } from "../codex-images.ts";

/** The mapping file inside one Session's uploads folder; not an image, never accepted as an attachment path. */
export const PI_IMAGE_MAP_FILE = ".pi-images.json";

export const piImageMapFile = (uploadDir: string): string => join(uploadDir, PI_IMAGE_MAP_FILE);

type PiImageMap = Record<string, string>;

const parseImageMap = (text: string): PiImageMap => {
  try {
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: PiImageMap = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (/^[1-9]\d*$/.test(key) && typeof value === "string" && value) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
};

const readImageMap = (file: string): PiImageMap => {
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return {};
    return parseImageMap(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
};

/** Reserves the next `[Image #N]` marker of this Session's uploads folder for `path` and returns N. Synchronous: an
 *  `attachImage` call validates and writes the map before the marker is sent to the terminal. */
export function reservePiImageMarker(uploadDir: string, path: string): number {
  const file = piImageMapFile(uploadDir);
  const map = readImageMap(file);
  let n = 1;
  for (const key of Object.keys(map)) {
    const v = Number(key);
    if (Number.isSafeInteger(v) && v >= n) n = v + 1;
  }
  map[String(n)] = path;
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(map), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw e;
  }
  return n;
}

/** The validated uploaded image behind marker `n` of this Session's uploads folder, or undefined. */
export function findPiImage(uploadDir: string, n: number): { path: string; root: string } | undefined {
  if (!Number.isInteger(n) || n < 1) return undefined;
  const raw = readImageMap(piImageMapFile(uploadDir))[String(n)];
  if (!raw) return undefined;
  const checked = inspectPromptImageFile(raw, { label: "Pi", bases: [uploadDir] });
  return checked.ok && checked.image.root ? { path: checked.image.path, root: checked.image.root } : undefined;
}