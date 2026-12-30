import type { SideInfo } from "@agent-deck/protocol";
import type { connect } from "@web/client.ts";
import type { EditorStore } from "@web/editor-store.ts";

export type Client = ReturnType<typeof connect>;

export type MachineFsPanelProps = {
  side: string;
  client: Client;
  active: boolean;
  /** Optional seam for isolated hosts/tests; the shell omits it and the page uses App's shared editor store. */
  editors?: EditorStore;
  /** The configured Sides (Side names in tabs and the destination dialog); the shell passes them, isolated tests may omit them. */
  sides?: SideInfo[];
  sideLabel?: string;
  /** A file to locate and open in the in-page editor once the Side loads (`agent-deck open <file>`, path dialog). */
  openPath?: string;
};
