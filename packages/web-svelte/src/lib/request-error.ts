// One readable line for a failed request. The daemon refuses SDK access to a terminal-owned history with the
// `terminal_owned` code (invariant I2); every surface that shows that failure must name both exits the same way, while
// any other error keeps the caller's wording.
import { t } from "@/lib/runes/i18n.svelte";

/** Whether the daemon refused because a terminal owns the conversation. */
export const isTerminalOwned = (e: unknown): boolean => (e as { code?: string } | undefined)?.code === "terminal_owned";

/** The localized sentence naming both exits: continue in the terminal, or hand the conversation to the SDK. */
export const terminalOwnedMessage = (): string => t("app.main.terminalOwned");

/** The message for `e`: the terminal-owned sentence, else the caller's text built from the error's own message. */
export const requestErrorMessage = (e: unknown, fallback: (message: string) => string): string => (isTerminalOwned(e) ? terminalOwnedMessage() : fallback((e as Error).message));