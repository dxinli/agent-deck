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
  /** The configured Sides for the page's Side selector; the shell passes them, isolated tests may omit them. */
  sides?: SideInfo[];
  sideLabel?: string;
  /** Choosing another Side opens or focuses that Side's own page (ADR 0015, ticket 07). */
  onSelectSide?: (side: string) => void;
  /** "Open in tab": a standalone `file:@<side>:<path>` tab; `readOnly` is true outside the Side's roots. */
  onOpenTab?: (path: string, readOnly: boolean) => void;
};
