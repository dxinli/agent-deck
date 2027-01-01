// Small shared guards and shell quoting for Side modules (side-frame, databases-side, side-handshake, sides): no imports
// from those modules, so using them never creates an import cycle.
import type { MachinePlatform } from "@agent-deck/protocol";

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const PLATFORMS: ReadonlySet<MachinePlatform> = new Set(["linux", "darwin", "win32", "other"]);

export const isPlatform = (v: unknown): v is MachinePlatform => typeof v === "string" && PLATFORMS.has(v as MachinePlatform);

/** `v` as one single-quoted POSIX shell word (a quote inside becomes `'\''`): paths with an apostrophe or a space stay intact. */
export const shq = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
