// The `<project>/.claude/worktrees/<name>` convention (ADR-0040): shared by the daemon's Missing worktree
// attribution and the web resume-directory default so both parse the same rule.
/** The project root and worktree name of a `<project>/.claude/worktrees/<name>` path (one segment, no `.`/`..`), else undefined. */
export function parseWorktreePath(path: string): { project: string; name: string } | undefined {
  const trimmed = path.replace(/[\\/]+$/, "");
  const m = /^(.*?)[\\/]\.claude[\\/]worktrees[\\/]([^\\/]+)$/.exec(trimmed);
  if (!m?.[1] || !m[2] || m[2] === "." || m[2] === "..") return undefined;
  return { project: m[1], name: m[2] };
}
