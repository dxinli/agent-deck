// Commit message format of the commit hook (Changes tab) and the generator prompt.
export const COMMIT_MESSAGE_FORMATS = ["off", "conventional"] as const;
export type CommitMessageFormat = (typeof COMMIT_MESSAGE_FORMATS)[number];

export const isCommitMessageFormat = (v: unknown): v is CommitMessageFormat => typeof v === "string" && (COMMIT_MESSAGE_FORMATS as readonly string[]).includes(v);

/** Conventional Commits types accepted by the preset. */
export const CONVENTIONAL_TYPES = ["feat", "fix", "docs", "refactor", "chore", "test", "style", "perf", "build", "ci", "revert"] as const;

const CONVENTIONAL_RE = new RegExp(`^(${CONVENTIONAL_TYPES.join("|")})(\\([A-Za-z0-9._/-]+\\))?!?: \\S.*$`, "u");
/** Git-generated merge commits (`Merge branch ...`, `Merge pull request ...`, `Merge ticket ...`) are never validated. */
const MERGE_RE = /^Merge /;

export const CONVENTIONAL_COMMIT_RULE = `Commit message must follow Conventional Commits: <type>(<scope>): <summary> or <type>: <summary> (scope optional, summary non-empty). Allowed types: ${CONVENTIONAL_TYPES.join(", ")}.`;

export type CommitMessageCheck = { ok: true } | { ok: false; reason: string };

/** Validation of one commit message under `format` (the hook the daemon and the commit box share). */
export function validateCommitMessage(format: CommitMessageFormat, message: string): CommitMessageCheck {
  if (format === "off") return { ok: true };
  const header = message.split(/\r?\n/, 1)[0] ?? "";
  if (MERGE_RE.test(header)) return { ok: true };
  if (!CONVENTIONAL_RE.test(header)) return { ok: false, reason: CONVENTIONAL_COMMIT_RULE };
  return { ok: true };
}

/** Extra instruction appended to the generator prompt when a format is enforced. */
export function commitMessageFormatRule(format: CommitMessageFormat): string {
  if (format !== "conventional") return "";
  return `Format: Conventional Commits. Use a header '<type>(<scope>): <summary>' or '<type>: <summary>' (scope optional). Allowed types: ${CONVENTIONAL_TYPES.join(", ")}. The summary may be in Chinese or English; keep it concise (72 characters is suggested, not a hard limit). Add a blank line and a body or footers when useful.`;
}
