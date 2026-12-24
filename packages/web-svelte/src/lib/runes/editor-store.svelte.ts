// Replaces useEditorStore, useEditorSync (editor-store-react.ts). editorSync runs in one mounted view (the Files tab).
import { LOCAL_SIDE } from "@agent-deck/protocol";
import type { connect, ConnectionStatus } from "@web/client.ts";
import type { EditorStore } from "@web/editor-store.ts";
import { isDirty } from "@web/files.ts";
import { editorKey } from "@web/pane-ref.ts";
import { external } from "../external.svelte.ts";

type Client = ReturnType<typeof connect>;

export const editorStore = (store: () => EditorStore) => {
  const e = $derived(external(store().subscribe, store().get));
  return {
    get current() {
      return e.current;
    },
  };
};

/** The fs.watch list, fs.changed re-reads and the unsaved-edits unload warning. `store` and `client` are fixed for the view. */
export function editorSync(store: EditorStore, client: Client, status: () => ConnectionStatus, watch: () => string[], enabled: () => boolean = () => true) {
  const snap = external(store.subscribe, store.get);
  // Only `fs` tabs belong to this watch: a machine tab (Filesystem page, remote Side) never touches `fs.*` (ADR 0015).
  const fsTabs = $derived(Object.values(snap.current.tabs).filter((tab) => tab.transport === "fs"));
  const paths = $derived([...new Set(fsTabs.map((tab) => tab.path))]);
  const keyOf = $derived(new Map(fsTabs.map((tab) => [tab.path, editorKey(tab.side, tab.path)])));
  const watchKey = $derived([...new Set([...paths, ...watch()])].join("\n"));
  const dirty = $derived(Object.values(snap.current.tabs).some(isDirty));
  let watched = new Set<string>();
  // Like an editor: leaving or reloading the page with unsaved edits asks first.
  $effect(() => {
    if (!enabled() || !dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  });
  $effect(() => {
    if (!enabled()) return;
    if (status() !== "connected") return void watched.clear();
    const key = watchKey;
    const current = paths;
    // Re-read each newly watched path once the watch is armed: a change between the opening read (or while offline) and the watch baseline is not reported.
    const added = current.filter((p) => !watched.has(p));
    watched = new Set(current);
    client
      .request({ type: "fs.watch", paths: key ? key.split("\n") : [] })
      .then(() => added.forEach((p) => (keyOf.has(p) ? void store.refresh(keyOf.get(p)!) : undefined)))
      .catch(() => {});
  });
  $effect(() =>
    enabled()
      ? client.onFsChanged((m) => {
          // `fs.changed` is the local Side's watch: a file of that Side is the editor key of the local Side.
          const key = editorKey(LOCAL_SIDE, m.path);
          if (!store.get().tabs[key]) return;
          void store.refresh(key);
          store.nudge();
        })
      : undefined,
  );
}
