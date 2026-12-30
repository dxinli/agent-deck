// Pure logic of the Clean up dialog (GH-377): worktree candidates, safety text, selection, filters, sequential run.
import type { SessionListItem, SessionState, Worktree, WorktreeBlock, WorktreeRemoveResult, WorktreeStatusResult } from "@agent-deck/protocol";
import { cleanupWorktree, externalWorktree, repoOf } from "./sessions.ts";
import { t } from "./i18n.ts";

const DAY = 86_400_000;

/** `repository`: every added project of one merged group (all its Sides and clones); `name` is the group's project name. */
export type CleanupScope = { kind: "all" } | { kind: "project"; cwd: string } | { kind: "repository"; cwds: string[]; name: string };
export type WorktreeCandidate = { key: string; project: string; path: string; branch?: string; external: boolean; outsideRoots: boolean; locked: boolean; sessions: number; lastActivity?: number };
/** Kept for the dialog's row type; TUI-only has no worker rows. */
export type WorkerCandidate = { key: string; id: string; name: string; cwd: string; state: SessionState; lastActivity: number };

/** Read when shown (getters), so the text follows the language. */
export const BLOCK_TEXT: Record<WorktreeBlock, string> = {
  get locked() {
    return t("sidebar.block.locked");
  },
  get symlink() {
    return t("sidebar.block.symlink");
  },
  get outside_roots() {
    return t("sidebar.block.outside_roots");
  },
  get sessions_running() {
    return t("sidebar.block.sessions_running");
  },
  get removing() {
    return t("sidebar.block.removing");
  },
  get contains_worktree() {
    return t("sidebar.block.contains_worktree");
  },
};

export function cleanupCandidates(scope: CleanupScope, list: SessionListItem[], worktrees: Record<string, Worktree[]>, _state: (s: SessionListItem) => SessionState): { worktrees: WorktreeCandidate[]; workers: WorkerCandidate[] } {
  const repos = new Map<string, Worktree[]>();
  const only = scope.kind === "project" ? [scope.cwd] : scope.kind === "repository" ? scope.cwds : undefined;
  for (const [project, rows] of Object.entries(worktrees)) {
    if (only && !only.includes(project)) continue;
    const main = repoOf(project, worktrees);
    if (!repos.has(main)) repos.set(main, rows);
  }
  const wts: WorktreeCandidate[] = [];
  for (const [main, rows] of repos) {
    for (const w of rows) {
      if (!cleanupWorktree(w)) continue;
      const own = list.filter((s) => s.cwd === w.path);
      wts.push({
        key: `wt:${w.path}`,
        project: main,
        path: w.path,
        ...(w.branch && { branch: w.branch }),
        external: externalWorktree(rows, w),
        outsideRoots: !!w.outsideRoots,
        locked: !!w.locked,
        sessions: own.length,
        ...(own.length && { lastActivity: Math.max(...own.map((s) => s.lastActivity)) }),
      });
    }
  }
  return { worktrees: wts, workers: [] };
}

export type Row =
  | ({ kind: "worktree" } & WorktreeCandidate & { status?: WorktreeStatusResult; cached?: WorktreeStatusResult; error?: string })
  | ({ kind: "worker" } & WorkerCandidate);

/** The daemon stops counting files at 1000: that number means "at least". */
export const countText = (n: number) => (n >= 1000 ? "1000+" : String(n));
export const ignoredText = (n: number) => t("sidebar.cl.ignored", { count: n, shown: countText(n) });

export function rowSafety(r: Row): { safety: "safe" | "has_work" | "blocked" | "checking"; reason?: string; cached?: ReturnType<typeof rowSafety> } {
  if (r.kind === "worker") {
    if (r.state === "running") return { safety: "blocked", reason: t("sidebar.agents.running") };
    if (r.state === "needs_input") return { safety: "blocked", reason: t("sidebar.agents.needsInput") };
    return { safety: "safe" };
  }
  if (r.outsideRoots) return { safety: "blocked", reason: BLOCK_TEXT.outside_roots };
  if (r.locked) return { safety: "blocked", reason: BLOCK_TEXT.locked };
  if (r.error) return { safety: "blocked", reason: r.error };
  const st = r.status;
  if (!st) return { safety: "checking", ...(r.cached && { cached: rowSafety({ ...r, status: r.cached, cached: undefined }) }) };
  if (st.safety === "blocked") return { safety: "blocked", reason: st.blocked ? BLOCK_TEXT[st.blocked] : t("sidebar.cl.blocked") };
  if (st.safety === "has_work") return { safety: "has_work", reason: st.uncommitted ? `${t("sidebar.cl.files", { count: st.uncommitted })}, ${t("sidebar.wt.commits", { count: st.ahead })}` : t("sidebar.cl.unmerged", { commits: t("sidebar.wt.commits", { count: st.ahead }) }) };
  if (st.mergedInto) return { safety: "safe", reason: t("sidebar.cl.merged", { base: st.mergedInto }) };
  return { safety: "safe" };
}

/** Safe worktrees directly in `.claude/worktrees`: everything else needs a tick. */
export function defaultSelection(rows: Row[]): Set<string> {
  const keys = new Set<string>();
  for (const r of rows) {
    if (r.kind !== "worktree") continue;
    const { safety } = rowSafety(r);
    if (safety === "safe" && !r.external) keys.add(r.key);
  }
  return keys;
}

export type Filter = { olderThan: 0 | 1 | 7 | 30; onlySafe: boolean };
export const activityOf = (r: Row) => (r.kind === "worker" ? r.lastActivity : Math.max(r.lastActivity ?? 0, r.status?.headTime ?? 0) || undefined);

export function filterRows(rows: Row[], f: Filter, now: number): Row[] {
  return rows.filter((r) => {
    if (f.onlySafe && rowSafety(r).safety !== "safe") return false;
    if (!f.olderThan) return true;
    const t = activityOf(r);
    return t === undefined || t < now - f.olderThan * DAY;
  });
}

export const confirmLabel = (n: number, m: number) => (m ? t("sidebar.cl.confirmUnsaved", { count: n, unsaved: m }) : t("sidebar.cl.confirm", { count: n }));

export type Item = { key: string; label: string; run: () => Promise<WorktreeRemoveResult | object> };
export type CleanupResult = { removed: string[]; skipped: { label: string; reason: string }[]; notes: string[] };

export async function runCleanup(items: Item[], onProgress: (done: number) => void = () => {}): Promise<CleanupResult> {
  const out: CleanupResult = { removed: [], skipped: [], notes: [] };
  let done = 0;
  for (const it of items) {
    try {
      const r = (await it.run()) as WorktreeRemoveResult;
      out.removed.push(it.label);
      if (r?.branchKept) out.notes.push(t("sidebar.cl.branchKept", { label: it.label, reason: r.branchKept }));
      if (r?.ignoredDeleted) out.notes.push(t("sidebar.cl.ignoredDeleted", { label: it.label, ignored: ignoredText(r.ignoredDeleted) }));
    } catch (e) {
      out.skipped.push({ label: it.label, reason: (e as Error).message });
    }
    onProgress(++done);
  }
  return out;
}

export const summaryText = (r: CleanupResult) => t("sidebar.cl.summary", { removed: r.removed.length, skipped: r.skipped.length });
export const rowLabel = (r: Row) => (r.kind === "worker" ? r.name : (r.branch ?? r.path.split(/[\\/]/).filter(Boolean).at(-1) ?? r.path));

/** Worktrees to remove, in list order. */
export function cleanupItems(rows: Row[], selected: Set<string>, opts: { deleteBranch: Set<string> }, request: <T>(m: { type: "worktree.remove"; cwd: string; path: string; expectSafe: boolean; expect: { uncommitted: number; ahead: number; ignored?: number }; deleteBranch: boolean } | { type: "worker.remove"; sessionId: string }) => Promise<T>): Item[] {
  return rows.flatMap((r): Item[] =>
    r.kind === "worktree" && selected.has(r.key)
      ? [{ key: r.key, label: rowLabel(r), run: () => request({ type: "worktree.remove", cwd: r.project, path: r.path, expectSafe: r.status?.safety === "safe", expect: { uncommitted: r.status?.uncommitted ?? 0, ahead: r.status?.ahead ?? 0, ...(r.status?.ignored !== undefined && { ignored: r.status.ignored }) }, deleteBranch: opts.deleteBranch.has(r.key) && !!r.status?.branchMerged }) }]
      : [],
  );
}
