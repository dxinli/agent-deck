// The CLI dimension of a TUI Session (spec GH-47, GH-50; ADR-0014): which interactive CLI owns the Session
// (`claude`, `codex` or `pi`) and the generic capability flags derived from that CLI adapter's support table. The
// daemon, protocol and web read these values and never branch on CLI names; a future CLI extends CLI_NAMES and its
// adapter's table.
export const CLI_NAMES = ["claude", "codex", "pi"] as const;

export type CliName = (typeof CLI_NAMES)[number];

/** True when `value` is one of the persisted/supported CLI ids. */
export const isCliName = (value: unknown): value is CliName => typeof value === "string" && (CLI_NAMES as readonly string[]).includes(value);

/** The capability keys every CLI adapter declares in its support table. */
export const CLI_CAPABILITY_KEYS = [
  "create",
  "resume",
  "hooks",
  "permissionCard",
  "transcript",
  "titles",
  "externalConversations",
  "continueInTui",
  "subagents",
  "accountSwitch",
  "configDialogs",
  "commitMessage",
  "interactiveCommands",
  "imagePaste",
  "contextMeter",
  "promptDelivery",
  "skillInvocation",
] as const;

export type CliCapabilityKey = (typeof CLI_CAPABILITY_KEYS)[number];

/** One capability's support: a supported feature, or a gap with the reason shown in its place. */
export type CliCapabilitySupport = {
  supported: boolean;
  reason?: string;
  /**
   * `commitMessage`: whether the CLI understands Claude model aliases (`haiku`, `sonnet`, `opus`) in the model field;
   * `false` means it ignores them and picks its own default model. Absent: `true` (an older daemon).
   */
  commitMessageModelAliases?: boolean;
  /**
   * `imagePaste`: `true` when the daemon validates/formats an uploaded image path itself (`tui.imagePaste`: Claude
   * bracketed-pastes the path, Codex shell-quotes it, Pi writes a mapped `[Image #N]` marker).
   * Absent: the pane types the uploaded path into `terminal.input` itself (older daemons).
   */
  daemonImageAttach?: true;
  /**
   * `contextMeter`: `true` when the daemon answers the session-scoped `tui.context` query for this CLI (Codex).
   * Absent: the UI does not send `tui.context` (Claude, older daemons); the Transcript panel's page usage remains the
   * source.
   */
  contextMeterQuery?: true;
  /**
   * `skillInvocation`: how the CLI invokes an installed skill in a prompt: `${prefix}${skill} ${args}` (`/name` Claude,
   * `/skill:name` Pi, `$name` Codex). The daemon builds Workflow prompts from this capability instead of branching on CLI
   * names.
   */
  skillInvocationPrefix?: string;
};

export type CliCapabilities = Readonly<Record<CliCapabilityKey, CliCapabilitySupport>>;