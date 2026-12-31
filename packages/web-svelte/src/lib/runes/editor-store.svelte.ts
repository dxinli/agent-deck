// Replaces useEditorStore, useEditorSync (editor-store-react.ts). editorSync runs in one mounted view (the Files tab).
import { LOCAL_SIDE } from "@agent-deck/protocol";
import { untrack } from "svelte";
import type { connect, ConnectionStatus } from "@web/client.ts";
import type { EditorStore } from "@web/editor-store.ts";
import { isDirty } from "@web/files.ts";
import { editorKey } from "@web/pane-ref.ts";
import { withSide } from "@web/side-client.ts";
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
  /** Open fs tabs and extra watched paths, grouped by the Side they belong to (extra paths stay Hub-local). */
  const groups = $derived.by(() => {
    const m = new Map<string, { paths: string[]; keys: Map<string, string> }>();
    for (const tab of fsTabs) {
      const side = tab.side ?? LOCAL_SIDE;
      const g = m.get(side) ?? { paths: [], keys: new Map<string, string>() };
      if (!g.keys.has(tab.path)) g.paths.push(tab.path);
      g.keys.set(tab.path, editorKey(side, tab.path));
      m.set(side, g);
    }
    const extra = watch();
    if (extra.length) {
      const g = m.get(LOCAL_SIDE) ?? { paths: [], keys: new Map<string, string>() };
      for (const p of extra) if (!g.paths.includes(p)) g.paths.push(p);
      m.set(LOCAL_SIDE, g);
    }
    return m;
  });
  const watchKey = $derived([...groups.entries()].map(([side, g]) => `${side}\0${g.paths.join("\n")}`).join("\u0001"));
  const dirty = $derived(Object.values(snap.current.tabs).some(isDirty));
  const watched = new Map<string, Set<string>>();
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
    void watchKey;
    const current = untrack(() => groups);
    const sides = new Set([...current.keys(), ...watched.keys()]);
    const next = new Map<string, Set<string>>();
    for (const side of sides) {
      const g = current.get(side);
      const paths = g ? g.paths : [];
      const prev = watched.get(side) ?? new Set<string>();
      const added = paths.filter((p) => !prev.has(p));
      if (paths.length) next.set(side, new Set(paths));
      // Re-read each newly watched path once the watch is armed: a change between the opening read (or while offline) and the watch baseline is not reported.
      withSide(client, side).request({ type: "fs.watch", paths }).then(
        () => {
          for (const p of added) {
            const key = g?.keys.get(p);
            if (key) void store.refresh(key);
          }
        },
        () => {},
      );
    }
    watched.clear();
    for (const [side, paths] of next) watched.set(side, paths);
  });
  $effect(() =>
    enabled()
      ? client.onFsChanged((m) => {
          // A fs.changed frame is stamped with its source Side (ADR 0046); local frames carry none.
          const side = m.side ?? LOCAL_SIDE;
          const key = editorKey(side, m.path);
          if (!store.get().tabs[key]) return;
          void store.refresh(key);
          store.nudge();
        })
      : undefined,
  );
}
