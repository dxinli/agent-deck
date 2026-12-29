// Directory choices for resuming a Missing-cwd Session: opened Projects and their existing worktrees.
import { parseWorktreePath, type Worktree } from "@agent-deck/protocol";
import { baseName } from "./paths.ts";
import { projectCwd, usableProjects, usableWorktree } from "./sessions.ts";

/** One directory offered by the shared directory picker (path, optional label and kind). */
export type DirectoryPickerOption = {
  path: string;
  /** Short display name (Project folder name or worktree branch); the path is shown below when it differs. */
  label?: string;
  kind?: "project" | "worktree";
};

/** One directory offered by the resume directory picker. */
export type ResumeDirectoryOption = DirectoryPickerOption & {
  /** Project folder name for a Project root; branch (or folder name) for a worktree. */
  label: string;
  kind: "project" | "worktree";
  /** The opened Project this directory belongs to. */
  project: string;
};

/** The opened Projects and their existing worktrees (Missing worktree rows and outside-root worktrees excluded). */
export function resumeDirectoryOptions(projects: readonly string[], worktrees: Record<string, Worktree[]> = {}): ResumeDirectoryOption[] {
  const out: ResumeDirectoryOption[] = [];
  const seen = new Set<string>();
  const add = (path: string, label: string, kind: ResumeDirectoryOption["kind"], project: string) => {
    const p = projectCwd(path);
    if (seen.has(p)) return;
    seen.add(p);
    out.push({ path: p, label, kind, project: projectCwd(project) });
  };
  for (const project of projects) {
    const p = projectCwd(project);
    add(p, baseName(p) || p, "project", p);
    for (const w of worktrees[project] ?? worktrees[p] ?? []) {
      if (w.main || !usableWorktree(w)) continue;
      add(w.path, w.branch ?? (baseName(w.path) || w.path), "worktree", p);
    }
  }
  return out;
}

/** The original Project root of a Missing-cwd Session: its Missing worktree row's Project, or `<root>/.claude/worktrees/<name>`. */
export function originalProjectRoot(cwd: string, worktrees: Record<string, Worktree[]> = {}): string | undefined {
  const p = projectCwd(cwd);
  for (const [project, rows] of Object.entries(worktrees)) {
    if (rows.some((w) => w.missing && projectCwd(w.path) === p)) return projectCwd(project);
  }
  const parsed = parseWorktreePath(p);
  return parsed ? projectCwd(parsed.project) : undefined;
}

/** The prefill for the resume directory picker: the original Project root (or the cwd itself) when it is a candidate. */
export function resumeDirectoryDefault(cwd: string, projects: readonly string[], worktrees: Record<string, Worktree[]> = {}): string | undefined {
  const options = resumeDirectoryOptions(projects, worktrees);
  const has = (p: string | undefined) => !!p && options.some((o) => o.path === projectCwd(p));
  const root = originalProjectRoot(cwd, worktrees);
  if (has(root)) return projectCwd(root!);
  if (has(cwd)) return projectCwd(cwd);
  return undefined;
}

/** Opened Projects usable as resume targets: display-only fallback Projects of Missing-cwd Sessions are excluded. */
export const resumeProjectCandidates = usableProjects;

/** Whether `cwd` is a Missing-cwd Session (its own row is marked, or it belongs to a Missing worktree row). */
export function isMissingCwd(cwd: string, worktrees: Record<string, Worktree[]> = {}, missing = false): boolean {
  if (missing) return true;
  const p = projectCwd(cwd);
  return Object.values(worktrees).some((rows) => rows.some((w) => w.missing && projectCwd(w.path) === p));
}
