// Test-only defaults for the required CLI fields of a wire SessionInfo/SessionListItem literal (GH-50). The real flags
// come from the daemon adapter's support table; tests that care about a gap override them.
import { CLI_CAPABILITY_KEYS, type CliCapabilities } from "@claude-ui/protocol";

export const TEST_CAPABILITIES: CliCapabilities = Object.fromEntries(CLI_CAPABILITY_KEYS.map((k) => [k, { supported: true }])) as CliCapabilities;

export const TEST_CLI_FIELDS = { cli: "claude" as const, capabilities: TEST_CAPABILITIES };