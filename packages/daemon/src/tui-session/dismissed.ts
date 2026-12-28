// Conversations hidden by Delete (ADR-0034): the CLI transcript stays read-only and on disk; the daemon hides the
// conversation from the single session list and refuses to adopt it again until the CLI's own retention cleanup removes
// the transcript. A periodic housekeeping check drops entries whose transcript is gone (the CLI deleted it).
import { isCliName, type CliName } from "@agent-deck/protocol";
import { createJsonFile } from "../json-file.ts";

export type DismissedConversation = { id: string; cli: CliName; cwd: string; at: number };

type Stored = { version: 1; conversations: Record<string, { cli: CliName; cwd: string; at: number }> };

const parse = (raw: unknown, corrupt?: boolean): Stored => {
  if (corrupt || !raw || typeof raw !== "object") return { version: 1, conversations: {} };
  const r = raw as { version?: unknown; conversations?: unknown };
  if (r.version !== 1 || !r.conversations || typeof r.conversations !== "object" || Array.isArray(r.conversations)) return { version: 1, conversations: {} };
  const conversations: Stored["conversations"] = {};
  for (const [id, v] of Object.entries(r.conversations as Record<string, unknown>)) {
    if (!id || id.length > 200 || !v || typeof v !== "object") continue;
    const e = v as Record<string, unknown>;
    if (typeof e.cli !== "string" || !isCliName(e.cli) || typeof e.cwd !== "string" || !e.cwd || typeof e.at !== "number" || !Number.isFinite(e.at)) continue;
    conversations[id] = { cli: e.cli, cwd: e.cwd, at: e.at };
  }
  return { version: 1, conversations };
};

export function createDismissedConversations(o: { file?: string; now?: () => number } = {}) {
  const json = createJsonFile<Stored>(o.file, parse, "dismissed conversations");
  const now = o.now ?? Date.now;
  return {
    ids(): ReadonlySet<string> {
      return new Set(Object.keys(json.get().conversations));
    },
    has(id: string): boolean {
      return Object.hasOwn(json.get().conversations, id);
    },
    all(): DismissedConversation[] {
      return Object.entries(json.get().conversations).map(([id, v]) => ({ id, ...v }));
    },
    add(entries: readonly { id: string; cli: CliName; cwd: string }[]) {
      const valid = entries.filter((e) => e.id && e.id.length <= 200 && e.cwd && isCliName(e.cli));
      if (!valid.length) return;
      const at = now();
      json.change((d) => {
        for (const e of valid) d.conversations[e.id] = { cli: e.cli, cwd: e.cwd, at };
      });
    },
    remove(ids: readonly string[]): boolean {
      const present = ids.filter((id) => Object.hasOwn(json.get().conversations, id));
      if (!present.length) return false;
      json.change((d) => {
        for (const id of present) delete d.conversations[id];
      });
      return true;
    },
  };
}

export type DismissedConversations = ReturnType<typeof createDismissedConversations>;
