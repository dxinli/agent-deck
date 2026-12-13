// The SDK path's access rule (invariant I2, docs/terminal-first/SESSION-KINDS.md §6): a history a terminal owns is
// never driven by the SDK. One predicate over the persisted kind and the live holders, shared by restore, subscribe and
// prompt, so an API call cannot bypass the UI rule. Pure: the daemon supplies the lookups.
import type { LiveHolder } from "./list-link.ts";
import type { TranscriptKind } from "./transcript-kind.ts";

export type SdkAccessRefusal = { code: "terminal_owned"; message: string };

/** Names both ways out of a terminal-owned history: keep working in the terminal, or hand the conversation to the SDK. */
export const TERMINAL_OWNED_MESSAGE = "This conversation is owned by a terminal. Continue it in the terminal, or hand the conversation to the SDK first.";

/** Why the SDK may not drive this history, or undefined when it may. A persisted `tui` kind refuses even with no process;
 *  a live terminal CLI (a non-SDK holder) refuses whatever the remembered kind says. An SDK-owned history and a live SDK
 *  holder are allowed. */
export function sdkAccessRefusal(
  id: string,
  lookups: { kind: (id: string) => TranscriptKind | undefined; holder: (id: string) => LiveHolder | undefined },
): SdkAccessRefusal | undefined {
  if (lookups.kind(id) === "tui") return { code: "terminal_owned", message: TERMINAL_OWNED_MESSAGE };
  const holder = lookups.holder(id);
  if (holder && !holder.sdk) return { code: "terminal_owned", message: TERMINAL_OWNED_MESSAGE };
  return undefined;
}