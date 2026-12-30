// Local .scratch Specs and Tickets (docs/agents/issue-tracker.md local format):
//   .scratch/<feature-slug>/spec.md
//   .scratch/<feature-slug>/issues/<NN>-<slug>.md
// One ticket per file; Status: and Blocked by: near the top; acceptance checkboxes below.
import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { SpecReadResult, SpecSummary, TicketAcceptance, TicketDetail, TicketSummary } from "@agent-deck/protocol";

export const SCRATCH_DIR = ".scratch";
export const MAX_SCRATCH_TEXT_BYTES = 1 << 20;
export const MAX_SCRATCH_ISSUES = 1000;

export type ScratchRoot = { dir: string; real: string };

const inside = (path: string, dir: string) => {
  const rel = relative(dir, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
};

/** The canonical `.scratch` directory of `cwd`, or undefined when absent, a symlink or outside `cwd`. Pure filesystem checks. */
export function scratchRootOf(cwd: string): ScratchRoot | undefined {
  const dir = join(cwd, SCRATCH_DIR);
  try {
    const l = lstatSync(dir);
    if (l.isSymbolicLink() || !l.isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  return { dir, real: realDir(dir) ?? dir };
}

/** realpathSync, undefined if the path is gone. */
function realDir(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

/** A regular file below `root.real` that is not a symlink and is at most `MAX_SCRATCH_TEXT_BYTES`. */
export function scratchFile(root: ScratchRoot, path: string): { path: string; size: number; mtime: number } | undefined {
  if (!isAbsolute(path) || path.includes("\0")) return undefined;
  let l;
  try {
    l = lstatSync(path);
  } catch {
    return undefined;
  }
  if (l.isSymbolicLink() || !l.isFile() || l.size > MAX_SCRATCH_TEXT_BYTES) return undefined;
  const real = realDir(path);
  if (!real || !inside(real, root.real)) return undefined;
  return { path: real, size: l.size, mtime: l.mtimeMs };
}

const firstHeading = (markdown: string): string | undefined => {
  const m = /^#\s+(.+?)\s*$/m.exec(markdown);
  return m?.[1]?.trim() || undefined;
};

export function specTitle(markdown: string, slug: string): string {
  return firstHeading(markdown) ?? slug;
}

type ScratchSpecSummary = Extract<SpecSummary, { source: "scratch" }>;
export type ScratchSpecWithStatus = ScratchSpecSummary & { status: "open" | "closed" };

/** Every Spec of a Project with its open/closed state (`Status:` resolved/closed/done/completed is closed). */
export function listSpecsWithStatus(root: ScratchRoot): ScratchSpecWithStatus[] {
  const out: ScratchSpecWithStatus[] = [];
  let entries: string[];
  try {
    entries = readdirSync(root.dir);
  } catch {
    return out;
  }
  for (const slug of entries) {
    const file = scratchFile(root, join(root.dir, slug, "spec.md"));
    if (!file) continue;
    try {
      const text = readFileSync(file.path, "utf8");
      out.push({
        source: "scratch",
        slug,
        title: specTitle(text, slug),
        path: file.path,
        mtime: file.mtime,
        status: completeStatus(parseTicketStatus(text)) ? "closed" : "open",
      });
    } catch {
      // A spec that vanishes or cannot be read is skipped.
    }
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug));
}

/** Every Spec of a Project: `.scratch/<slug>/spec.md`, sorted by slug. */
export function listSpecs(root: ScratchRoot): SpecSummary[] {
  return listSpecsWithStatus(root);
}

export function readSpec(root: ScratchRoot, path: string): SpecReadResult | undefined {
  const file = scratchFile(root, path);
  if (!file || basename(file.path) !== "spec.md") return undefined;
  const slug = basename(dirname(file.path));
  if (!inside(file.path, join(root.real, slug))) return undefined;
  let markdown: string;
  try {
    markdown = readFileSync(file.path, "utf8");
  } catch {
    return undefined;
  }
  return { source: "scratch", slug, title: specTitle(markdown, slug), path: file.path, markdown, mtime: file.mtime };
}

/** One acceptance checkbox of a ticket. */
export function parseAcceptance(markdown: string): TicketAcceptance[] {
  const out: TicketAcceptance[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const m = /^\s*[-*]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (m) out.push({ index: out.length, text: m[2]!.trim(), checked: m[1]!.toLowerCase() === "x" });
  }
  return out;
}

/** The number list of a `Blocked by:` line (`01, 02`, `#12`, `#7, #9`). */
export function parseBlockedBy(markdown: string): string[] {
  const m = /^\s*(?:\*\*)?Blocked by(?:\*\*)?\s*:?\s*(?:\*\*)?\s*:?\s*(.*)$/im.exec(markdown);
  if (!m || !m[1]) return [];
  const ids: string[] = [];
  for (const hit of m[1].matchAll(/#?(\d+)/g)) {
    const id = hit[1]!;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** The `Status:` (or `**Status:**`) value; "open" when absent. */
export function parseTicketStatus(markdown: string): string {
  const m = /^\s*(?:\*\*)?Status(?:\*\*)?\s*:?\s*(?:\*\*)?\s*:?\s*(.*)$/im.exec(markdown);
  return m?.[1]?.trim() || "open";
}

const TICKET_TITLE = /^#\s+(\d+)\s*[:.\-]\s*(.+?)\s*$/m;

/** The title of a ticket file: `# 01: Title`, else the first heading, else the file's slug. */
export function parseTicketTitle(markdown: string, slug: string): string {
  const m = TICKET_TITLE.exec(markdown);
  if (m) return m[2]!.trim();
  return firstHeading(markdown) ?? slug;
}

const completeStatus = (status: string) => /^(resolved|closed|done|completed?)$/i.test(status);
const claimedStatus = (status: string) => /^(claimed|in[-_ ]progress|assigned)$/i.test(status);

export type ScratchTicketFile = {
  feature: string;
  id: string;
  slug: string;
  path: string;
  markdown: string;
  acceptance: TicketAcceptance[];
};

/** Every `.scratch/<feature>/issues/<NN>-<slug>.md` ticket, sorted by feature and number. */
export function listScratchTicketFiles(root: ScratchRoot): ScratchTicketFile[] {
  const out: ScratchTicketFile[] = [];
  let features: string[];
  try {
    features = readdirSync(root.dir);
  } catch {
    return out;
  }
  for (const feature of features) {
    let names: string[];
    try {
      names = readdirSync(join(root.dir, feature, "issues"));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^\d+.*\.md$/i.test(name)) continue;
      const file = scratchFile(root, join(root.dir, feature, "issues", name));
      if (!file) continue;
      let markdown: string;
      try {
        markdown = readFileSync(file.path, "utf8");
      } catch {
        continue;
      }
      const id = /^(\d+)/.exec(name)?.[1] ?? name.replace(/\.md$/i, "");
      out.push({ feature, id, slug: name.replace(/\.md$/i, ""), path: file.path, markdown, acceptance: parseAcceptance(markdown) });
      if (out.length >= MAX_SCRATCH_ISSUES) return out.sort(byTicketOrder);
    }
  }
  return out.sort(byTicketOrder);
}

const byTicketOrder = (a: ScratchTicketFile, b: ScratchTicketFile) =>
  a.feature === b.feature ? a.id.localeCompare(b.id, undefined, { numeric: true }) : a.feature.localeCompare(b.feature);

/** Scratch tickets as protocol rows, with blockers resolved inside their feature. */
export function scratchTicketSummaries(root: ScratchRoot): TicketSummary[] {
  const files = listScratchTicketFiles(root);
  const complete = new Map<string, boolean>();
  for (const f of files) complete.set(`${f.feature}/${f.id}`, completeStatus(parseTicketStatus(f.markdown)));
  return files.map((f) => {
    const status = parseTicketStatus(f.markdown);
    const blockers = parseBlockedBy(f.markdown);
    const blocked = blockers.some((b) => complete.get(`${f.feature}/${b}`) === false);
    const completed = completeStatus(status);
    const claimed = claimedStatus(status);
    return {
      id: `${f.feature}/${f.id}`,
      title: parseTicketTitle(f.markdown, f.slug.replace(/^\d+-?/, "") || f.id),
      source: "scratch",
      status,
      labels: [],
      blockers,
      blocked,
      claimed,
      completed,
      frontier: !completed && !blocked && !claimed,
      feature: f.feature,
      path: f.path,
    };
  });
}

export function scratchTicketDetail(root: ScratchRoot, id: string): TicketDetail | undefined {
  const file = listScratchTicketFiles(root).find((f) => `${f.feature}/${f.id}` === id);
  if (!file) return undefined;
  const summary = scratchTicketSummaries(root).find((t) => t.id === id);
  if (!summary) return undefined;
  return { ...summary, body: file.markdown, acceptance: file.acceptance };
}

/** Sets / replaces the `Status:` line, keeping a bold marker if the file uses one. */
export function setTicketStatus(markdown: string, status: string): string {
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:\*\*)?Status(?:\*\*)?\s*:?\s*(?:\*\*)?\s*:?\s*/i.exec(lines[i]!);
    if (m) {
      const bold = lines[i]!.includes("**");
      lines[i] = `${m[1]!}${bold ? "**Status:**" : "Status:"} ${status}`;
      return lines.join("\n");
    }
  }
  // No Status line: insert after the title heading (or at the top).
  const at = lines.findIndex((l) => /^#\s+/.test(l));
  lines.splice(at >= 0 ? at + 1 : 0, 0, at >= 0 ? "" : "", `Status: ${status}`);
  return lines.join("\n").replace(/\n{3,}/g, "\n\n");
}

/** Toggles the `index`th acceptance checkbox (`- [ ]` / `- [x]`). */
export function setTicketCheckbox(markdown: string, index: number, checked: boolean): string | undefined {
  if (!Number.isInteger(index) || index < 0) return undefined;
  const lines = markdown.split(/\r?\n/);
  let seen = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*[-*]\s+\[)([ xX])(\]\s+.*)$/.exec(lines[i]!);
    if (!m) continue;
    if (seen === index) {
      lines[i] = `${m[1]}${checked ? "x" : " "}${m[3]}`;
      return lines.join("\n");
    }
    seen++;
  }
  return undefined;
}

/** Writes a `.scratch` markdown file (the caller checked the path below the scratch root). */
export function writeScratchFile(root: ScratchRoot, path: string, text: string): boolean {
  const file = scratchFile(root, path);
  if (!file) return false;
  try {
    writeFileSync(file.path, text, "utf8");
    return true;
  } catch {
    return false;
  }
}

/** Removes a scratch file (only used by tests/fixtures). */
export const removeScratchFile = (path: string) => {
  try {
    rmSync(path, { force: true });
  } catch {}
};
