// Human prompt text helpers shared by the CLI transcript converters: a CLI injects system content (skills, reminders)
// into a user message; the Transcript and Turn navigator show only what the user typed. The raw Transcript file is
// never modified (C5); this only cleans the normalized user_text Part.

const patterns = new Map<string, RegExp>();

/** Removes whole `<tag ...>...</tag>` blocks (including any attributes) from a user message text. */
export function stripInjectedBlocks(text: string, tags: readonly string[]): string {
  let out = text;
  for (const tag of tags) {
    let re = patterns.get(tag);
    if (!re) {
      const name = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      re = new RegExp(`<${name}\\b[^>]*>[\\s\\S]*?<\\/${name}\\s*>`, "gi");
      patterns.set(tag, re);
    }
    // A tag that does not occur in the text costs nothing (the common user message has neither system-reminder nor skill).
    if (!out.includes(`<${tag}`)) continue;
    out = out.replace(re, "");
  }
  if (!out.includes("\n")) return out.trim();
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
