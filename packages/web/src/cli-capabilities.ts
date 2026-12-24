// CLI capability flags on the client (GH-54): the daemon derives them from each CLI adapter's support table and sends
// them on every Session row and on `session.list` (`cliCapabilities`). The UI reads these flags and never branches on
// the CLI name; a missing flag set (an older daemon) means everything is supported, as before.
import { CLI_CAPABILITY_KEYS, type CliCapabilities, type CliCapabilityKey } from "@agent-deck/protocol";

/** The reason a capability is not available, or undefined when it is supported (or the flags are unknown). */
export const gapReason = (caps: CliCapabilities | undefined, key: CliCapabilityKey): string | undefined => {
  const cap = caps?.[key];
  return cap && !cap.supported ? (cap.reason || "Not supported by this CLI") : undefined;
};

/** Every unsupported capability of `caps` with its reason, in the capability-key order. */
export const gapsOf = (caps: CliCapabilities | undefined): { key: CliCapabilityKey; reason: string }[] =>
  caps
    ? CLI_CAPABILITY_KEYS.flatMap((key) => {
        const reason = gapReason(caps, key);
        return reason === undefined ? [] : [{ key, reason }];
      })
    : [];
