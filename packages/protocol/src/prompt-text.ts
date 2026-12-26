// Human prompt text helpers shared by the CLI transcript converters: a CLI injects system content (skills, reminders)
// into a user message; the Transcript and Turn navigator show only what the user typed. The raw Transcript file is
// never modified (C5); this only cleans the normalized user_text Part.

/** Removes whole `<tag ...>...</tag>` blocks (including any attributes) from a user message text. */
export function stripInjectedBlocks(text: string, tags: readonly string[]): string {
  let out = text;
  for (const tag of tags) {
    const name = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`<${name}\\b[^>]*>[\\s\\S]*?<\\/${name}\\s*>`, "gi"), "");
  }
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
