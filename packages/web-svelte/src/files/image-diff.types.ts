// Copied from the React source (the types live in a .tsx; never import a .tsx). Owner may extend, never remove.
import type { FsMediaResult } from "@agent-deck/protocol";

export type ImagePane = { media?: FsMediaResult; error?: string; notice?: boolean };
