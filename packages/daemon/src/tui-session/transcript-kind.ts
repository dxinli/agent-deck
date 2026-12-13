// Whether a Claude transcript is a terminal TUI conversation or an SDK (composer) one, remembered across daemon restarts.
// A terminal CLI deletes its `~/.claude/sessions/<pid>.json` holder when it exits; the transcript itself says how the
// conversation started (`entrypoint: "cli"` vs `"sdk-ts"` on its first human message). session.list uses this so the
// transcript keeps its TUI row (read-only, exited) instead of reappearing as a composer row (list-link.ts).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";
import type { SessionListItem } from "@claude-ui/protocol";
import { transcriptFile, UUID } from "../claude-catalogue.ts";
import { mapLimit } from "../session-scan.ts";
import type { LiveHolder } from "./list-link.ts";

export type TranscriptKind = "tui" | "sdk";

export type TranscriptKinds = {
  /** The remembered kind; undefined while unknown. */
  kind(id: string): TranscriptKind | undefined;
  /** Remembers `kind`: `tui` always wins (a conversation used in a terminal stays a TUI one), `sdk` only fills a gap. */
  remember(id: string, kind: TranscriptKind): void;
  /** The explicit handoff flip (GH-17): writes `kind` even over `tui`. Only a handoff calls it: automatic classification
   *  never demotes a terminal conversation. Marks the store dirty; `flush` persists it. */
  force(id: string, kind: TranscriptKind): void;
  /** The transcripts known to be terminal conversations. */
  tuiIds(): ReadonlySet<string>;
  /** Writes the file when something changed; a no-op otherwise. */
  flush(): void;
};

/** Bytes read from a transcript to find its first `entrypoint`: the first human record is near the top (a few KB at most). */
const HEAD_BYTES = 16 * 1024;
/** Rows classified per list, newest first: a huge history is classified over several lists instead of one long scan. */
const PER_LIST = 200;

/** Reads the first `entrypoint` marker of a transcript (the CLI writes it on every human/attachment record). */
export async function entrypointOf(file: string): Promise<string | undefined> {
  let fh;
  try {
    fh = await open(file, "r");
  } catch {
    return undefined;
  }
  try {
    const size = (await fh.stat()).size;
    const len = Math.min(size, HEAD_BYTES);
    if (!len) return undefined;
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, 0);
    return /"entrypoint"\s*:\s*"([^"]+)"/.exec(buf.toString("utf8"))?.[1];
  } catch {
    // Deleted mid-read, unreadable, a directory: not this conversation's kind to guess.
    return undefined;
  } finally {
    await fh.close().catch(() => {});
  }
}

/** The persisted kinds (`<configDir>/transcript-kinds.json`); a missing or unreadable file starts empty. No `file`: in memory
 *  only (tests), nothing written. */
export function createTranscriptKinds(file?: string): TranscriptKinds {
  const map = new Map<string, TranscriptKind>();
  let dirty = false;
  if (file)
    try {
      const j = JSON.parse(readFileSync(file, "utf8")) as { kinds?: Record<string, unknown> };
      for (const [id, kind] of Object.entries(j.kinds ?? {})) if (kind === "tui" || kind === "sdk") map.set(id, kind);
    } catch {
      // Absent, half-written or from another version: classify again.
    }
  return {
    kind: (id) => map.get(id),
    remember: (id, kind) => {
      if (kind === "sdk" && map.has(id)) return; // never demote a terminal conversation
      if (map.get(id) === kind) return;
      map.set(id, kind);
      dirty = true;
    },
    force: (id, kind) => {
      if (map.get(id) === kind) return;
      map.set(id, kind);
      dirty = true;
    },
    tuiIds: () => new Set([...map].filter(([, kind]) => kind === "tui").map(([id]) => id)),
    flush: () => {
      if (!dirty || !file) return;
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify({ version: 1, kinds: Object.fromEntries(map) }), { mode: 0o600 });
        dirty = false;
      } catch (e) {
        // A read-only config dir must not break session.list: classify again next start.
        console.error(`transcript kinds: cannot write ${file}: ${(e as Error).message}`);
      }
    },
  };
}

/**
 * Remembers the kind of every listed conversation:
 * - a live holder (terminal or SDK) says it directly;
 * - an unknown transcript without a holder is read once (head) and its first `entrypoint` decides; the newest
 *   `PER_LIST` rows are read per call, so a huge history never turns one list into a full scan.
 * First-party TUI Sessions own their transcripts and are left out (their rows are already TUI rows).
 */
export async function rememberKinds(o: {
  items: Iterable<SessionListItem>;
  holders: ReadonlyMap<string, LiveHolder>;
  ownedByTui: ReadonlySet<string>;
  kinds: TranscriptKinds;
  projectsDir: string;
  limit?: number;
}): Promise<void> {
  const unknown: SessionListItem[] = [];
  for (const s of o.items) {
    if (s.mode === "tui" || o.ownedByTui.has(s.id) || s.transcript !== true) continue;
    const holder = o.holders.get(s.id);
    if (holder) {
      o.kinds.remember(s.id, holder.sdk ? "sdk" : "tui");
      continue;
    }
    if (o.kinds.kind(s.id) !== undefined) continue;
    if ((s.engine ?? "claude") !== "claude" || !UUID.test(s.id)) continue;
    unknown.push(s);
  }
  unknown.sort((a, b) => b.lastActivity - a.lastActivity);
  await mapLimit(unknown.slice(0, o.limit ?? PER_LIST), 8, async (s) => {
    const entrypoint = await entrypointOf(transcriptFile(o.projectsDir, s.cwd, s.id));
    if (entrypoint) o.kinds.remember(s.id, entrypoint.startsWith("sdk") ? "sdk" : "tui");
  });
  o.kinds.flush();
}
