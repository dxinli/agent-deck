// Replaces useEditorStore, useEditorSync (editor-store-react.ts). editorSync runs in one mounted view (the Files tab).
import { LOCAL_SIDE } from "@agent-deck/protocol";
import { untrack } from "svelte";
import type { connect, ConnectionStatus } from "@web/client.ts";
import type { EditorStore } from "@web/editor-store.ts";
import { fsWatchRegistryFor, WATCH_PRIORITY } from "@web/fs-watch-registry.ts";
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
export function editorSync(store: EditorStore, client: Client, status: () => ConnectionStatus, enabled: () => boolean = () => true) {
  const snap = external(store.subscribe, store.get);
  const registry = fsWatchRegistryFor(client);
  // Only `fs` tabs belong to this watch: a machine tab (Filesystem page, remote Side) never touches `fs.*` (ADR 0015).
  const fsTabs = $derived(Object.values(snap.current.tabs).filter((tab) => tab.transport === "fs"));
  /** Open fs tabs, grouped by the Side they belong to. */
  const groups = $derived.by(() => {
    const m = new Map<string, { paths: string[]; keys: Map<string, string> }>();
    for (const tab of fsTabs) {
      const side = tab.side ?? LOCAL_SIDE;
      const g = m.get(side) ?? { paths: [], keys: new Map<string, string>() };
      if (!g.keys.has(tab.path)) g.paths.push(tab.path);
      g.keys.set(tab.path, editorKey(side, tab.path));
      m.set(side, g);
    }
    return m;
  });
  const watchKey = $derived([...groups.entries()].map(([side, g]) => `${side}\0${g.paths.join("\n")}`).join("\u0001"));
  const dirty = $derived(Object.values(snap.current.tabs).some(isDirty));
  const subKey = (side: string) => `editor:${side}`;
  let subscribedSides = new Set<string>();
  let pendingRefresh = new Set<string>();
  let queued = false;
  let pendingNudge = false;
  // Like an editor: leaving or reloading the page with unsaved edits asks first.
  $effect(() => {
    if (!enabled() || !dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  });
  $effect(() => {
    if (!enabled()) {
      for (const side of subscribedSides) registry.unsubscribe(subKey(side));
      subscribedSides = new Set();
      return;
    }
    if (status() !== "connected") {
      // Forget what was sent so the reconnect re-arms the watches and re-reads open tabs after the watch baseline.
      registry.reset();
      return;
    }
    void watchKey;
    const current = untrack(() => groups);
    const nextSides = new Set(current.keys());
    for (const [side, g] of current) {
      registry.subscribe(subKey(side), {
        side,
        paths: g.paths,
        priority: WATCH_PRIORITY.editor,
        onArmed: (added) => {
          // Re-read each newly watched path once the watch is armed: a change between the opening read (or while offline) and the watch baseline is not reported.
          for (const path of added) {
            const key = g.keys.get(path);
            if (key && store.get().tabs[key]) void store.refresh(key);
          }
        },
      });
    }
    for (const side of subscribedSides) if (!nextSides.has(side)) registry.unsubscribe(subKey(side));
    subscribedSides = nextSides;
    // Also re-arms subscriptions owned by other panels (e.g. the Work pane) after a reconnect.
    registry.sync();
  });
  $effect(() => {
    return () => {
      for (const side of subscribedSides) registry.unsubscribe(subKey(side));
      subscribedSides = new Set();
    };
  });
  $effect(() =>
    enabled()
      ? client.onFsChanged((m) => {
          // A fs.changed frame is stamped with its source Side (ADR 0048); local frames carry none.
          const side = m.side ?? LOCAL_SIDE;
          const key = editorKey(side, m.path);
          if (!store.get().tabs[key]) return;
          pendingRefresh.add(key);
          pendingNudge = true;
          if (queued) return;
          queued = true;
          queueMicrotask(() => {
            queued = false;
            const keys = [...pendingRefresh];
            pendingRefresh = new Set();
            for (const k of keys) if (store.get().tabs[k]) void store.refresh(k);
            if (pendingNudge) {
              pendingNudge = false;
              store.nudge();
            }
          });
        })
      : undefined,
  );
}
