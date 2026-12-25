// Pi uploaded-image markers: the daemon writes `[Image #N]` into Pi's prompt and records N -> uploaded file in this
// Session's own uploads folder (`<uploadDir>/.pi-images.json`); the per-session extension reads the same file when the
// prompt is submitted, and `tui.image` resolves N for the terminal's hover/click preview (like Claude/Codex).
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { inspectPromptImageFile } from "../codex-images.ts";

/** The mapping file inside one Session's uploads folder; not an image, never accepted as an attachment path. */
export const PI_IMAGE_MAP_FILE = ".pi-images.json";

/** The persisted marker-support handshake of running Pi extensions, beside `pi-context.json` in the daemon state dir. */
export const PI_IMAGE_MARKER_SESSIONS_FILE = "pi-image-markers.json";

const MAX_MARKER_SESSIONS = 512;
const MAX_SESSION_ID = 200;

export type PiImageMarkerStore = {
  has(sessionId: string): boolean;
  remember(sessionId: string): void;
  forget(sessionId: string): void;
};

/** The persisted running-extension capability set (`{version: 1, sessions: [cliSessionId, ...]}`): a daemon restart
 *  keeps `[Image #N]` marker input for Pi processes that already advertised support. Missing/corrupt reads as empty. */
export function createPiImageMarkerStore(file: string | undefined, o: { maxEntries?: number } = {}): PiImageMarkerStore {
  const maxEntries = Math.max(1, o.maxEntries ?? MAX_MARKER_SESSIONS);
  const sessions = new Set<string>();
  const valid = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= MAX_SESSION_ID;
  if (file) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as { sessions?: unknown } | null;
      if (Array.isArray(raw?.sessions)) {
        for (const id of raw.sessions) {
          if (!valid(id)) continue;
          sessions.delete(id);
          sessions.add(id);
        }
        while (sessions.size > maxEntries) sessions.delete(sessions.values().next().value!);
      }
    } catch {}
  }
  const save = () => {
    if (!file) return;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify({ version: 1, sessions: [...sessions] }), { mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {}
      renameSync(tmp, file);
    } catch {
      try {
        rmSync(tmp, { force: true });
      } catch {}
    }
  };
  return {
    has: (sessionId) => sessions.has(sessionId),
    remember: (sessionId) => {
      if (!valid(sessionId) || sessions.has(sessionId)) return;
      sessions.add(sessionId);
      while (sessions.size > maxEntries) sessions.delete(sessions.values().next().value!);
      save();
    },
    forget: (sessionId) => {
      if (sessions.delete(sessionId)) save();
    },
  };
}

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