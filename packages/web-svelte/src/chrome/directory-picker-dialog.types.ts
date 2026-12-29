/** One directory offered by the shared directory picker dialog (resume a Missing-cwd Session). */
export type DirectoryPickerOption = {
  path: string;
  /** Short display name (Project folder name or worktree branch); the path is shown below when it differs. */
  label?: string;
  kind?: "project" | "worktree";
};
