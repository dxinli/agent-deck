// Shared editor tab state: the Files tab and the file dialog are two views of one store, so open tabs, unsaved
// drafts, cursor and undo history survive Pop out and the way back. App creates one store; pure tab transitions stay in files.ts.
// Reuse: GH-1112 standalone / machine file tabs render one path against this store. #366: the tab list and drafts persist (editor-persist.ts) and restore() reads them back once connected.
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { LOCAL_SIDE, type FsMediaResult, type FsReadResult, type FsWriteResult, type MachineReadResult } from "@agent-deck/protocol";
import type { connect, RequestError } from "./client.ts";
import { t as tr } from "./i18n.ts";
import { baseName, inDir } from "./paths.ts";
import { editorKey, editorKeyParts } from "./pane-ref.ts";
import { diskChanged, dropTabs, goneTab, isDirty, isMarkdown, mediaKind, movedPath, moveTabs, opened, openedMedia, pin, placeTab, readFailure, reload, restoredTab, saveBase, saved, type EditorTransport, type Tab } from "./files.ts";
import { loadSaved, toSaved, writeSaved, type EditorStorage, type SavedDrafts, type SavedTab } from "./editor-persist.ts";

type Client = ReturnType<typeof connect>;

export type EditorSnapshot = {
  /** Keyed by editor key (`editorKey(side, path)`); insertion order is the tab order. */
  tabs: Record<string, Tab>;
  /** Editor key of the active tab. */
  activePath?: string;
  /** Editor keys by last activation, most recent first: the Files view of a folder shows its most recent tab (persisted). */
  recent: string[];
  /** A line to go to in `path`'s editor (an editor key) once it shows (`key` tells a repeat of the same line apart). */
  goto?: { path: string; line: number; key: number };
  /** A markdown file (editor key) opened at a line shows its source for that open, whatever view is chosen (not stored). */
  sourceOnly?: string;
  /** The editor key of the file being read for longer than 150 ms. */
  loading?: string;
  /** A failed open that is not a notice. */
  error?: string;
  /** The last write could not keep the unsaved edits (full storage): a reload would lose them. */
  draftsNotKept?: boolean;
  /** Bumped after an fs save or an fs.changed: the file tree reads git marks again. */
  gitNudge: number;
};

export type OpenOptions = {
  cwd: string;
  /** The Side the file belongs to (ADR 0015); defaults to the local Side. */
  side?: string;
  /** Which protocol may touch this tab; the Filesystem page uses `machine`, never `fs.*`. */
  transport?: EditorTransport;
  preview?: boolean;
  line?: number;
  focusEditor?: boolean;
  /** A file outside the session folder: the file dialog lists it, the Files tab does not. */
  outside?: boolean;
  /** A standalone / machine file tab (GH-1112): the new tab is an item, pinned, and does not take Files' preview slot. */
  item?: boolean;
  /** A file granted read-only outside the allowed folders (GH-1112): the editor is read-only and nothing saves. */
  readOnly?: boolean;
};

const WRITE_DELAY_MS = 300;
type Pending = { tab: SavedTab; draft?: SavedDrafts[string] };

const permissionFailure = (code: string | undefined) => code === "path_not_allowed" || code === "read_only";
const machineReadOnly = (r: Pick<MachineReadResult, "writable" | "readOnly">): { readOnly?: true } => (r.writable === false || r.readOnly ? { readOnly: true } : {});

export function createEditorStore(getClient: () => Client | undefined, storage: EditorStorage = { load: loadSaved, write: writeSaved }) {
  const loaded = storage.load();
  /** Saved tabs not read yet, keyed by editor key. Until restore() has run, nothing is written; entries still pending are merged into every write, so a draft is never erased. */
  const pending = new Map<string, Pending>(
    loaded.tabs.map((raw) => {
      const t: SavedTab = { ...raw, side: raw.side || LOCAL_SIDE, ...(raw.transport ? { transport: raw.transport } : {}) };
      const key = editorKey(t.side, t.path);
      return [key, { tab: t, draft: loaded.drafts[key] }] as const;
    }),
  );
  let restored = false;
  /** Changes not written yet: pagehide writes only then. */
  let unwritten = false;
  let restoring: Promise<void> | undefined;
  let writeTimer: ReturnType<typeof setTimeout> | undefined;
  let state: EditorSnapshot = { tabs: {}, recent: loaded.recent, gitNudge: 0 };
  const listeners = new Set<() => void>();
  const parked = new Map<string, EditorState>();
  let openSeq = 0;
  /** The mounted editor (one at a time: the side panel shows none while the file dialog is open). */
  const view: { current: EditorView | undefined } = { current: undefined };

  const flush = () => {
    clearTimeout(writeTimer);
    writeTimer = undefined;
    if (!restored || !unwritten) return;
    unwritten = false;
    const w = toSaved(state);
    for (const [key, p] of pending) {
      if (state.tabs[key]) continue;
      w.tabs.push(p.tab);
      if (p.draft) w.drafts[key] = p.draft;
    }
    w.active ??= pending.size ? loaded.active : undefined;
    w.recent = state.recent.filter((k) => state.tabs[k] || pending.has(k));
    const kept = storage.write(w) !== false;
    if (kept === !!state.draftsNotKept) {
      state = { ...state, draftsNotKept: !kept };
      listeners.forEach((l) => l());
    }
  };
  const schedule = () => {
    if (!restored) return;
    unwritten = true;
    clearTimeout(writeTimer);
    writeTimer = setTimeout(flush, WRITE_DELAY_MS);
  };
  if (typeof window !== "undefined") window.addEventListener("pagehide", flush);

  const set = (f: (s: EditorSnapshot) => EditorSnapshot) => {
    let next = f(state);
    if (next === state) return;
    if (next.activePath && next.activePath !== state.activePath) next = { ...next, recent: [next.activePath, ...next.recent.filter((p) => p !== next.activePath)] };
    const persisted = next.tabs !== state.tabs || next.activePath !== state.activePath;
    state = next;
    if (persisted) schedule();
    listeners.forEach((l) => l());
  };
  const client = () => {
    const c = getClient();
    if (!c) throw new Error("disconnected");
    return c;
  };
  const prune = () => {
    for (const p of [...parked.keys()]) if (!state.tabs[p]) parked.delete(p);
  };

  const update = (key: string, f: (t: Tab) => Tab) => set((s) => (s.tabs[key] ? { ...s, tabs: { ...s.tabs, [key]: f(s.tabs[key]) } } : s));
  const setTabs = (f: (tabs: Record<string, Tab>) => Record<string, Tab>) => set((s) => ({ ...s, tabs: f(s.tabs) }));

  const machineTab = (path: string, side: string, r: MachineReadResult, draft?: Pending["draft"]): Tab => ({
    ...restoredTab(path, r, draft, side, "machine"),
    ...machineReadOnly(r),
  });

  /** `draft`: a saved draft of the file (GH-366). A machine tab only ever uses `machine.read`; it never asks for `fs.media`. */
  const readTab = async (path: string, side: string, transport: EditorTransport, draft?: Pending["draft"]) => {
    if (transport === "machine") {
      const r = await client().request<MachineReadResult>({ type: "machine.read", side, path });
      return machineTab(path, side, r, draft);
    }
    return mediaKind(path)
      ? openedMedia(path, await client().request<FsMediaResult>({ type: "fs.media", path }), side, "fs")
      : restoredTab(path, await client().request<FsReadResult>({ type: "fs.read", path }), draft, side, "fs");
  };

  /** A saved entry read back: the tab, "keep" (disconnected: try again), or undefined (dropped). */
  async function readSaved(p: Pending): Promise<Tab | "keep" | undefined> {
    const { path, side } = p.tab;
    const transport = p.tab.transport ?? "fs";
    const flags = (t: Tab): Tab => ({ ...t, ...(p.tab.preview ? { preview: true } : {}), ...(p.tab.item ? { item: true } : {}), ...(p.tab.outside ? { outside: true } : {}), ...(p.tab.htmlView ? { htmlView: p.tab.htmlView } : {}) });
    try {
      return flags(await readTab(path, side, transport, p.draft));
    } catch (e) {
      if ((e as Error).message === "disconnected") return "keep";
      const f = readFailure(e as RequestError);
      const code = (e as RequestError).code;
      // Losing trust (for example a smaller --roots or a remote browser) keeps the path, the draft and the tab, but
      // makes it read-only: a refresh after trust returns may make it writable again. No `fs.*` fallback is attempted.
      if (transport === "machine" && permissionFailure(code)) {
        return flags({ path, side, transport, disk: "", mtime: p.draft?.mtime ?? 0, draft: p.draft?.draft ?? "", readOnly: true, error: f.text });
      }
      if (p.draft) {
        const gone = goneTab(path, p.draft, code === "not_found" ? undefined : f.text, side, transport);
        return flags(gone);
      }
      // A file tab left to its own read (it shows the failure); a Files tab of a gone file is dropped silently.
      if (p.tab.item || !f.notice) return undefined;
      return flags({ path, side, transport, disk: "", draft: "", mtime: 0, notice: f.text, noticeHint: f.hint });
    }
  }

  /** Unpaired: stop writing and forget what was saved (App clears the keys; a new pairing starts again with restore()). */
  function forget() {
    clearTimeout(writeTimer);
    writeTimer = undefined;
    restored = false;
    unwritten = false;
    pending.clear();
  }

  /** Once per page load, when connected: reads the saved tabs back (GH-366). Entries that could not be read for lack of a connection stay pending for the next call. */
  function restore(): Promise<void> {
    if (restoring) return restoring;
    if (restored && !pending.size) return Promise.resolve();
    const entries = [...pending.entries()];
    const run = async () => {
      const read = await Promise.all(entries.map(async ([key, p]) => [key, p, await readSaved(p)] as const));
      const back: Record<string, Tab> = {};
      for (const [key, p, t] of read) {
        // Opened meanwhile (take over its draft in open()): not ours any more.
        if (pending.get(key) !== p || t === "keep") continue;
        pending.delete(key);
        if (t) back[key] = t;
      }
      restored = true;
      set((s) => ({
        ...s,
        tabs: { ...back, ...s.tabs },
        activePath: s.activePath ?? (loaded.active && (back[loaded.active] ?? s.tabs[loaded.active]) ? loaded.active : undefined),
      }));
      schedule();
    };
    return (restoring = run().finally(() => (restoring = undefined)));
  }

  /** SVG: the same file as text (editor) or as image. Machine tabs never request `fs.media` and have no media view. */
  async function switchView(key: string, toText: boolean) {
    const current = state.tabs[key];
    if (!current || current.transport === "machine") return;
    try {
      const tab = toText
        ? opened(current.path, await client().request<FsReadResult>({ type: "fs.read", path: current.path }), current.side, "fs")
        : openedMedia(current.path, await client().request<FsMediaResult>({ type: "fs.media", path: current.path }), current.side, "fs");
      parked.delete(key);
      setTabs((ts) => (ts[key] ? { ...ts, [key]: ts[key]!.outside ? { ...tab, outside: true } : tab } : ts));
    } catch (e) {
      update(key, (t) => ({ ...t, error: readFailure(e as RequestError).text }));
    }
  }

  /** Re-read one open tab using only the protocol its transport allows. */
  async function refresh(key: string) {
    const current = state.tabs[key];
    if (!current) return;
    try {
      if (current.transport === "machine") {
        const r = await client().request<MachineReadResult>({ type: "machine.read", side: current.side, path: current.path });
        const before = current.draft;
        update(key, (t) => {
          let next = diskChanged(t, r);
          next = r.writable === false || r.readOnly ? { ...next, readOnly: true, error: undefined } : { ...next, readOnly: undefined };
          return next;
        });
        if (state.tabs[key]?.draft !== before) parked.delete(key);
        return;
      }
      if (current.media) {
        const m = await client().request<FsMediaResult>({ type: "fs.media", path: current.path });
        return update(key, (t) => ({ ...t, media: m, mtime: m.mtime, error: undefined, notice: undefined }));
      }
      const r = await client().request<FsReadResult>({ type: "fs.read", path: current.path });
      const before = current.draft;
      update(key, (t) => diskChanged(t, r));
      // The draft was replaced by the disk version: a parked state would hold the old document.
      if (state.tabs[key]?.draft !== before) parked.delete(key);
    } catch (e) {
      if ((e as Error).message === "disconnected" || state.tabs[key]?.gone) return;
      const f = readFailure(e as RequestError);
      const code = (e as RequestError).code;
      // A clean tab shows the state instead of its stale text; a dirty one keeps its edits and shows the line.
      update(key, (t) => {
        if (f.notice && !isDirty(t)) return { ...t, error: undefined, notice: f.text, noticeHint: f.hint };
        return { ...t, ...(permissionFailure(code) && t.transport === "machine" ? { readOnly: true as const } : {}), error: f.text };
      });
    }
  }

  /** Opens `path` as a preview tab (italic, replaced by the next single-click open) unless `preview` is false. */
  async function open(path: string, o: OpenOptions) {
    const side = o.side ?? LOCAL_SIDE;
    const key = editorKey(side, path);
    const preview = o.item ? false : (o.preview ?? true);
    const scope = (k: string) => {
      const parts = editorKeyParts(k);
      return !!parts && parts.side === side && (inDir(parts.path, o.cwd) || !!state.tabs[k]?.outside);
    };
    set((s) => ({ ...s, error: undefined, sourceOnly: !o.line && s.sourceOnly === key ? undefined : s.sourceOnly }));
    // Answers come back in any order: only the latest open may take the preview slot and the focus.
    const seq = ++openSeq;
    const make = (tab: Tab): Tab => ({ ...tab, ...(o.outside ? { outside: true } : {}), ...(o.item ? { item: true } : {}), ...(o.readOnly ? { readOnly: true } : {}) });
    const existing = state.tabs[key];
    // The machine protocol is the broader, safe protocol: once a tab is machine, every entry keeps it. An fs tab opened from the
    // Filesystem page is upgraded with machine.read, preserving its draft; the machine UI can then never fall back to fs.*.
    const transport: EditorTransport = existing?.transport === "machine" || o.transport === "machine" ? "machine" : "fs";
    if (existing) {
      if (existing.transport === transport) {
        setTabs((ts) => (ts[key] ? placeTab(o.outside ? { ...ts, [key]: { ...ts[key]!, outside: true } } : ts, o.outside ? { ...ts[key]!, outside: true } : ts[key]!, preview, scope) : ts));
      } else {
        const timer = setTimeout(() => set((s) => ({ ...s, loading: key })), 150);
        try {
          const r = await client().request<MachineReadResult>({ type: "machine.read", side, path });
          const before = existing.draft;
          const upgraded: Tab = (() => {
            let t: Tab = { ...existing, transport: "machine", media: undefined, error: undefined };
            if (r.mtime !== t.mtime) t = diskChanged(t, r);
            if (r.writable === false || r.readOnly) return { ...t, readOnly: true };
            const { readOnly: _, ...writable } = t;
            return writable;
          })();
          if (seq !== openSeq && preview) return;
          setTabs((ts) => (ts[key] ? placeTab({ ...ts, [key]: make(upgraded) }, make(upgraded), preview, scope) : ts));
          if (state.tabs[key]?.draft !== before) parked.delete(key);
        } catch (e) {
          if ((e as Error).message === "disconnected") return void set((s) => ({ ...s, error: tr("files.notConnected") }));
          const f = readFailure(e as RequestError);
          const code = (e as RequestError).code;
          if (seq !== openSeq && preview) return;
          update(key, (t) => ({
            ...t,
            transport: "machine",
            media: undefined,
            ...(permissionFailure(code) ? { readOnly: true as const } : {}),
            error: f.text,
          }));
          if (!permissionFailure(code) && !f.notice) return;
        } finally {
          clearTimeout(timer);
          set((s) => (s.loading === key ? { ...s, loading: undefined } : s));
        }
      }
    } else {
      const timer = setTimeout(() => set((s) => ({ ...s, loading: key })), 150);
      // Stays pending until the read returns: a write meanwhile keeps the draft.
      const saved = pending.get(key);
      try {
        let tab: Tab;
        if (saved?.draft) {
          // Same reading as restore(): a gone file keeps its draft tab; a lost connection puts the entry back.
          const entry: Pending = transport === "machine" ? { ...saved, tab: { ...saved.tab, transport: "machine" } } : saved;
          const r = await readSaved(entry);
          if (r === "keep") throw new Error("disconnected");
          tab = make(r ?? goneTab(path, saved.draft, undefined, side, transport));
        } else tab = make(await readTab(path, side, transport));
        pending.delete(key);
        if (seq !== openSeq && preview) return;
        setTabs((ts) => placeTab(ts, ts[key] ?? tab, preview, scope));
      } catch (e) {
        if ((e as Error).message !== "disconnected") pending.delete(key);
        if ((e as Error).message === "disconnected") {
          return void set((s) => ({ ...s, error: tr("files.notConnected") }));
        }
        const f = readFailure(e as RequestError);
        if (seq !== openSeq && preview) return;
        if (transport === "machine" && permissionFailure((e as RequestError).code)) {
          setTabs((ts) => placeTab(ts, ts[key] ?? make({ path, side, transport, disk: "", draft: "", mtime: 0, readOnly: true, error: f.text }), preview, scope));
          return void set((s) => ({ ...s, activePath: seq === openSeq ? key : s.activePath }));
        }
        if (!f.notice) return set((s) => ({ ...s, error: f.text }));
        // A file that cannot be shown still gets a tab (closable, with its breadcrumb) that says why.
        setTabs((ts) => placeTab(ts, ts[key] ?? make({ path, side, transport, disk: "", draft: "", mtime: 0, notice: f.text, noticeHint: f.hint }), preview, scope));
        return void set((s) => ({ ...s, activePath: key }));
      } finally {
        clearTimeout(timer);
        set((s) => (s.loading === key ? { ...s, loading: undefined } : s));
      }
    }
    set((s) => ({
      ...s,
      activePath: seq === openSeq ? key : s.activePath,
      sourceOnly: o.line && isMarkdown(path) ? key : s.sourceOnly,
      goto: o.line ? { path: key, line: o.line, key: (s.goto?.key ?? 0) + 1 } : s.goto,
    }));
    if (o.focusEditor) requestAnimationFrame(() => view.current?.focus());
  }

  async function save(key: string, overwrite = false) {
    const t = state.tabs[key];
    // A draft in conflict is never written plainly: its base mtime may equal the newer disk version.
    if (!t || t.readOnly || (t.conflict && !overwrite)) return;
    const content = t.draft;
    try {
      if (t.transport === "machine") {
        // A deleted file (restored draft): create it, then write without a base version. If it came back meanwhile, its content meets the draft as a conflict.
        if (t.gone) {
          try {
            await client().request({ type: "machine.create", side: t.side, path: t.path });
          } catch (e) {
            if ((e as RequestError).code !== "exists") throw e;
            update(key, (cur) => ({ ...cur, gone: undefined, error: undefined }));
            return void refresh(key);
          }
        }
        const r = await client().request<FsWriteResult>({ type: "machine.write", side: t.side, path: t.path, content, baseMtime: t.gone ? undefined : saveBase(t, overwrite) });
        update(key, (cur) => pin(saved({ ...cur, gone: undefined }, content, r.mtime)));
        return;
      }
      // A deleted file (restored draft): create it, then write without a base version. If it came back meanwhile, its content meets the draft as a conflict.
      if (t.gone) {
        try {
          await client().request({ type: "fs.create", path: t.path });
        } catch (e) {
          if ((e as RequestError).code !== "exists") throw e;
          update(key, (cur) => ({ ...cur, gone: undefined, error: undefined }));
          return void refresh(key);
        }
      }
      const r = await client().request<FsWriteResult>({ type: "fs.write", path: t.path, content, baseMtime: t.gone ? undefined : saveBase(t, overwrite) });
      update(key, (cur) => pin(saved({ ...cur, gone: undefined }, content, r.mtime)));
      set((s) => ({ ...s, gitNudge: s.gitNudge + 1 }));
    } catch (e) {
      update(key, (cur) => ({ ...cur, error: (e as Error).message }));
      void refresh(key); // a conflict error means a newer disk version; this shows it as a conflict
    }
  }

  function close(key: string) {
    const t = state.tabs[key];
    if (t && isDirty(t) && !confirm(tr("files.discardConfirm", { name: baseName(t.path) }))) return;
    setTabs(({ [key]: _, ...rest }) => rest);
    prune();
  }

  /** Drops tabs the caller already confirmed (a standalone / machine file tab closed). */
  function discard(keys: string[]) {
    setTabs((ts) => Object.fromEntries(Object.entries(ts).filter(([k]) => !keys.includes(k))));
    prune();
  }

  return {
    get: () => state,
    subscribe(cb: () => void) {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    view,
    open,
    save,
    close,
    discard,
    /** A standalone / machine file tab: the file leaves Files for its own tab, keeping draft and parked editor state; Files shows its next tab. */
    toItem(key: string) {
      set((s) => {
        const t = s.tabs[key];
        if (!t) return s;
        const tabs = { ...s.tabs, [key]: { ...pin(t), item: true } };
        const next = s.activePath === key ? Object.keys(tabs).find((k) => k !== key && !tabs[k]!.item) : s.activePath;
        return { ...s, tabs, activePath: next };
      });
    },
    /** Hands an item tab back to Files (its standalone tab left the strip): it is a Files tab again and the active one. */
    toFiles(key: string) {
      set((s) => {
        const t = s.tabs[key];
        if (!t) return s;
        const { item: _, ...rest } = t;
        return { ...s, tabs: { ...s.tabs, [key]: rest }, activePath: key };
      });
    },
    refresh,
    restore,
    forget,
    switchView,
    update,
    /** "Reload from disk" of a conflict. */
    reload(key: string) {
      update(key, reload);
      parked.delete(key);
    },
    setActive: (key: string) => set((s) => (s.activePath === key ? s : { ...s, activePath: key })),
    pin: (key: string) => update(key, pin),
    /** GH-1020: the HTML view of a Files editor tab: the rendered page, or the source (the default, not stored). Machine tabs stay on source. */
    setHtmlView: (key: string, v: "preview" | "source") =>
      update(key, (t) => (t.transport === "machine" ? t : (({ htmlView: _, ...rest }) => (v === "preview" ? { ...rest, htmlView: "preview" as const } : rest))(t))),
    nudge: () => set((s) => ({ ...s, gitNudge: s.gitNudge + 1 })),
    setSourceOnly: (key: string | undefined) => set((s) => (s.sourceOnly === key ? s : { ...s, sourceOnly: key })),
    moved(side: string, from: string, to: string) {
      const move = (key: string) => movedPath(key, side, from, to);
      const entries = [...parked].map(([k, v]) => [move(k), v] as const);
      parked.clear();
      entries.forEach(([k, v]) => parked.set(k, v));
      set((s) => {
        const recent = [...new Set(s.recent.map(move))];
        return {
          ...s,
          tabs: moveTabs(s.tabs, side, from, to),
          activePath: s.activePath && move(s.activePath),
          recent,
          goto: s.goto && { ...s.goto, path: move(s.goto.path) },
          sourceOnly: s.sourceOnly && move(s.sourceOnly),
          loading: s.loading && move(s.loading),
        };
      });
      prune();
    },
    deleted(side: string, path: string) {
      setTabs((ts) => dropTabs(ts, side, path));
      prune();
    },
    clearGoto: () => set((s) => (s.goto ? { ...s, goto: undefined } : s)),
    clearError: () => set((s) => (s.error ? { ...s, error: undefined } : s)),
    /** A view that unmounts hands its editor state over (cursor, undo history); the tab's other view takes it on mount. */
    park(key: string, st: EditorState) {
      if (state.tabs[key]) parked.set(key, st);
    },
    /** The parked state of `key`, only while its document is still the tab's draft. */
    takeParked(key: string): EditorState | undefined {
      const st = parked.get(key);
      parked.delete(key);
      return st && st.sliceDoc() === state.tabs[key]?.draft ? st : undefined;
    },
  };
}

export type EditorStore = ReturnType<typeof createEditorStore>;
