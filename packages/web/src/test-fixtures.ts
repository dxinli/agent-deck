// Test-only defaults for the required CLI fields of a wire SessionInfo/SessionListItem literal (GH-50). The real flags
// come from the daemon adapter's support table; tests that care about a gap override them.
import { CLI_CAPABILITY_KEYS, type CliCapabilities, type CliCapabilityKey } from "@agent-deck/protocol";

export const TEST_CAPABILITIES: CliCapabilities = Object.fromEntries(CLI_CAPABILITY_KEYS.map((k) => [k, { supported: true }])) as CliCapabilities;

export const TEST_CLI_FIELDS = { cli: "claude" as const, capabilities: TEST_CAPABILITIES };

/** The six Claude-only gaps of a non-Claude CLI (the shape the daemon sends for Codex, GH-54): each unsupported with a reason. */
export const TEST_GAP_KEYS = ["accountSwitch", "configDialogs", "commitMessage", "interactiveCommands", "imagePaste", "contextMeter"] as const satisfies readonly CliCapabilityKey[];

export const TEST_GAP_CAPABILITIES: CliCapabilities = Object.fromEntries(
  CLI_CAPABILITY_KEYS.map((k) => [k, (TEST_GAP_KEYS as readonly string[]).includes(k) ? { supported: false, reason: `${k} is not supported by this CLI` } : { supported: true }]),
) as CliCapabilities;

/** The `cliCapabilities` map `session.list` sends for a daemon with Claude (all supported) and a gapped CLI. */
export const TEST_CLI_CAPABILITIES = { claude: TEST_CAPABILITIES, codex: TEST_GAP_CAPABILITIES } as const;
