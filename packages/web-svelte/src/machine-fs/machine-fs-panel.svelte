<script lang="ts">
  // Whole-machine Filesystem Tool view page (ADR-0041; ADR-0015): one Side at a time. Host-local browsers list `/` entries
  // at the tree's top level (no separate `/` row; opening at the Side's HOME), Remote browsers see only the Side's
  // allowlisted roots. Every request on this page is a `machine.*` request with the explicit `side`; file editors keep
  // the shared Side + canonical path state inside the Filesystem Tool view; paths outside the roots stay read-only.
  import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
  import FilePlusIcon from "@lucide/svelte/icons/file-plus";
  import FileQuestionIcon from "@lucide/svelte/icons/file-question";
  import FolderIcon from "@lucide/svelte/icons/folder";
  import FolderPlusIcon from "@lucide/svelte/icons/folder-plus";
  import HomeIcon from "@lucide/svelte/icons/house";
  import LinkIcon from "@lucide/svelte/icons/link";
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import SearchIcon from "@lucide/svelte/icons/search";
  import UploadIcon from "@lucide/svelte/icons/upload";
  import XIcon from "@lucide/svelte/icons/x";
  import { untrack } from "svelte";
  import { LOCAL_SIDE, type FsDeleteResult, type FsPathResult, type MachineEntry, type MachineInfoResult, type MachineListResult, type SideInfo } from "@agent-deck/protocol";
  import type { RequestError } from "@web/client.ts";
  import { createEditorStore, type EditorStore } from "@web/editor-store.ts";
  import { fileSize, isDirty, tabsForSide } from "@web/files.ts";
  import { isInsideMachineView, isMachineReadOnlyPath, isSearchAllowed, machineHomeAvailability, machinePathAccess, machineView, normalizeMachinePath, isPathInside } from "@web/machine-fs-model.ts";
  import { editorKey } from "@web/pane-ref.ts";
  import { baseName, dirName, inDir, joinPath } from "@web/paths.ts";
  import { treeClipboard, type ClipItem } from "@web/tree-clipboard.ts";
  import { cn } from "@web/lib/utils";
  import { canOpenSide, externalEntries, isSshSide } from "@web/open-external-menu.ts";
  import { ITEM, POPUP } from "@web/session-action.ts";
  import ConfirmDialog from "@/components/app/session-actions-confirm-dialog.svelte";
  import FileIcon from "@/components/app/file-icon.svelte";
  import { Badge } from "@/components/ui/badge";
  import { Button } from "@/components/ui/button";
  import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
  import { OpenExternalContext } from "@/lib/context";
  import { editorStore } from "@/lib/runes/editor-store.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import FileEditor from "@/files/files-panel-file-editor.svelte";
  import { machineTerminalConnectionEpoch } from "@/home-terminal/machine-terminal-events.svelte.ts";
  import { ft } from "./i18n";
  import {
    breadcrumbs,
    deleteDescription,
    destinationPath,
    errorInfo,
    initialLocation,
    loadRecent,
    mountsOf,
    needsSideSuffix,
    parentLocation,
    protectedPaths,
    pushRecent,
    rootFor,
    saveRecent,
    singleRootEntry,
    type Crumb,
    type ErrorInfo,
    type Location,
  } from "./machine-fs-model";
  import MachineFsDestinationDialog from "./machine-fs-destination-dialog.svelte";
  import MachineFsParentList from "./machine-fs-parent-list.svelte";
  import MachineFsSearch from "./machine-fs-search.svelte";
  import type { Client } from "./machine-fs.types";

  type Props = {
    side: string;
    client: Client;
    active: boolean;
    editors?: EditorStore;
    /** The configured Sides (Side names in tabs and the destination dialog); absent: fall back to the Side id. */
    sides?: SideInfo[];
    sideLabel?: string;
    /** A file to locate and open in the in-page editor once the Side loads (`agent-deck open <file>`, path dialog). */
    openPath?: string;
  };

  let { side, client, active, editors, sides, sideLabel, openPath }: Props = $props();

  const openExtRef = OpenExternalContext.get();
  const openExt = $derived(openExtRef.current);

  const own = untrack(() => (editors ? undefined : createEditorStore(() => client)));
  const store = $derived((editors ?? own)!);
  const snap = editorStore(() => store);
  const tabs = $derived(snap.current.tabs);
  const sideTabs = $derived(tabsForSide(tabs, side));
  const activeKeyInSide = $derived.by(() => {
    const a = snap.current.activePath;
    if (a && tabs[a] && tabs[a]!.side === side) return a;
    return sideTabs[0]?.key;
  });
  const activeTab = $derived(activeKeyInSide ? tabs[activeKeyInSide] : undefined);

  type Phase = "idle" | "loading" | "ready" | "unavailable" | "error";
  const key = (k: string) => k as Parameters<typeof ft>[0];
  const CODE_KEYS: Record<string, string> = {
    no_home: "app.filesystem.err.no_home",
    home_outside_roots: "app.filesystem.err.home_outside_roots",
    windows_unsupported: "app.filesystem.err.windows_unsupported",
    not_local: "app.filesystem.err.not_local",
    side_unsupported: "app.filesystem.err.side_unsupported",
    side_not_ready: "app.filesystem.err.side_unsupported",
    unknown_side: "app.filesystem.err.side_unsupported",
    disconnected: "app.filesystem.err.busy",
  };

  let phase = $state.raw<Phase>("idle");
  let settled = $state.raw(false);
  let info = $state.raw<MachineInfoResult>();
  let failure = $state.raw<{ info: ErrorInfo; message: string }>();
  let loc = $state.raw<Location>(null);
  let topPath = $state.raw<string | null>(null);
  let topEntries = $state.raw<MachineEntry[]>([]);
  let entries = $state.raw<MachineEntry[]>([]);
  let entriesLoading = $state(false);
  let entriesFailure = $state.raw<{ info: ErrorInfo; message: string }>();
  let parentEntries = $state.raw<MachineEntry[]>([]);
  let parentLoading = $state(false);
  let parentFailure = $state.raw<{ info: ErrorInfo; message: string }>();
  let recent = $state.raw<string[]>([]);
  let mounts = $state.raw<string[]>([]);
  let searchOpen = $state(false);
  let busy = $state.raw<string>();
  let actionError = $state.raw<string>();
  let notice = $state.raw<string>();
  let nameAsk = $state.raw<{ mode: "file" | "folder" | "rename"; entry?: MachineEntry; value: string; error?: string; busy?: boolean }>();
  let deleteAsk = $state.raw<{ entry: MachineEntry; count?: FsDeleteResult; counting?: boolean; error?: string }>();
  let destAsk = $state.raw<{ mode: "copy" | "move"; entry: MachineEntry }>();
  let uploadAsk = $state.raw<{ file: File; target: string }>();
  let clip = $state.raw(treeClipboard.get());
  let pasteAsk = $state.raw<{ dir: string; op: "copy" | "cut"; items: ClipItem[]; overwrite: string[] }>();
  let dragging = $state.raw<{ side: string; item: ClipItem } | undefined>();
  let uploads = $state.raw<{ done: number; total: number; name: string }>();
  let fileInput = $state<HTMLInputElement>();
  let refreshing = $state.raw(false);
  let infoSeq = 0;
  let rightSeq = 0;
  let parentSeq = 0;
  let refreshGen = 0;
  let dirty = false;

  const errorText = (failed: { info: ErrorInfo; message: string } | undefined) => (failed ? ft(failed.info.key, { ...failed.info.vars, message: failed.message }) : "");
  const failureText = $derived(errorText(failure));
  const entriesErrorText = $derived(errorText(entriesFailure));
  const protectedSet = $derived(info ? protectedPaths(info, mounts) : new Set<string>());
  const crumbs = $derived(info ? breadcrumbs(loc, info) : []);
  const crumbDisabled = (crumb: Crumb, last: boolean) => denied || crumb.path === null || last || !info || !isInsideMachineView(info, crumb.path);
  const up = $derived(info ? parentLocation(loc, info) : undefined);
  /** A Remote single-root view at its root has no loadable parent level, but still shows the root row in the left column
   *  (matching the Host-local parent list) without touching the folder outside the allowlist. */
  const singleRootParent = $derived.by(() => {
    if (!info || loc === null) return undefined;
    const entry = singleRootEntry(info);
    return entry && normalizeMachinePath(loc) === entry.path ? entry : undefined;
  });
  const parentRows = $derived(singleRootParent ? [singleRootParent] : parentEntries);
  const hasParentColumn = $derived(singleRootParent !== undefined || up !== undefined);
  const parentColumnPath = $derived(singleRootParent ? null : up);
  const home = $derived(info ? machineHomeAvailability(info) : { usable: false as const, reason: "no_home" as const });
  let entriesReadOnly = $state.raw<boolean | undefined>(undefined);
  const readOnlyDir = $derived(!!info && loc !== null && (isMachineReadOnlyPath(loc) || !!entriesReadOnly));
  const canSearch = $derived(!!info && isSearchAllowed(info, loc) && !readOnlyDir);

  /** Access of the retained location under the latest policy: trust loss or a root shrink keeps the path and fails closed. */
  const access = $derived(info && loc !== null ? machinePathAccess(info, loc, { readOnly: readOnlyDir }) : undefined);
  const denied = $derived(access?.state === "denied");
  const sideInfo = $derived(sides?.find((s) => s.id === side));
  const sideName = $derived(sideLabel ?? (sideInfo ? sideInfo.label : side));
  const sideReady = $derived(!sides || !sideInfo || sideInfo.state === "ready");
  const stamp = (ms: number) => {
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const rowTitle = (entry: MachineEntry) => {
    const title =
      entry.kind === "special"
        ? ft("app.filesystem.special")
        : entry.kind === "link" && entry.target && !entry.outside
          ? `${entry.name} · ${ft("app.filesystem.linkTarget", { target: entry.target })}`
          : entry.name;
    return entry.mtime !== undefined ? `${title} · ${ft("app.filesystem.modifiedAt", { time: stamp(entry.mtime) })}` : title;
  };
  /** "Open in <app>" entries of a Filesystem tab entry (whole machine for a Host-local browser, else the Side's roots); only while the Side is ready. */
  const appsOf = (entry: MachineEntry) => {
    const ext = openExt;
    if (!ext || !sideReady || !canOpenSide(side)) return [];
    return externalEntries({ isDir: entry.kind === "dir", editors: ext.editors, local: side === LOCAL_SIDE, remote: isSshSide(side) || !!ext.remoteBrowser, disabled: entry.kind === "special" || !!entry.outside || !!entry.loop });
  };

  /** A path the Filesystem Tool view must keep read-only: outside the Side's allowlisted roots (GH-1112 single-file rule). */
  const outsideRoots = (path: string) => {
    const p = normalizeMachinePath(path);
    if (!p || !info) return true;
    return !info.roots.some((r) => isPathInside(normalizeMachinePath(r) ?? r, p));
  };

  const refreshState = async (opts: { keepLocation?: boolean } = {}) => {
    const keep = !!opts.keepLocation && phase === "ready" && info !== undefined;
    const run = ++infoSeq;
    const gen = ++refreshGen;
    if (!keep) {
      phase = "loading";
      settled = false;
    }
    failure = undefined;
    refreshing = keep;
    try {
      const next = await client.request<MachineInfoResult>({ type: "machine.info", side });
      if (run !== infoSeq) return;
      info = next;
      if (next.reason === "windows_unsupported") {
        phase = "unavailable";
        failure = { info: { key: "app.filesystem.err.windows_unsupported" }, message: next.reason };
        return;
      }
      const top = await client.request<MachineListResult>({ type: "machine.list", side, path: null });
      if (run !== infoSeq) return;
      topPath = top.path;
      topEntries = top.entries;
      mounts = [...new Set([...mounts, ...mountsOf(top.entries)])];
      const keepLoc = opts.keepLocation && loc !== null ? loc : undefined;
      const start = keepLoc ?? initialLocation(next, top.path);
      recent = loadRecent(side);
      phase = "ready";
      await go(start, { keep: !!keepLoc, silent: keep });
      if (gen === refreshGen) settled = true;
    } catch (e) {
      if (run !== infoSeq) return;
      const err = e as RequestError;
      failure = { info: errorInfo(err), message: err.message };
      phase = "unavailable";
    } finally {
      if (run === infoSeq) refreshing = false;
    }
  };

  /** The left column shows the parent level of the right list: Roots list, a top-level listing already loaded, or another folder to fetch. */
  const resetParent = (target: Location | undefined) => {
    parentSeq += 1;
    parentLoading = false;
    parentFailure = undefined;
    if (target === undefined) parentEntries = [];
    else if (target === null || (topPath !== null && target === topPath)) parentEntries = topEntries;
    else parentEntries = [];
  };

  const loadParent = async (dir: string, opts: { silent?: boolean } = {}) => {
    const my = ++parentSeq;
    if (!opts.silent) parentLoading = true;
    else parentLoading = false;
    parentFailure = undefined;
    try {
      const r = await client.request<MachineListResult>({ type: "machine.list", side, path: dir });
      if (my !== parentSeq) return;
      parentEntries = r.entries;
      mounts = [...new Set([...mounts, ...mountsOf(r.entries)])];
    } catch (e) {
      if (my !== parentSeq) return;
      parentEntries = [];
      const err = e as RequestError;
      parentFailure = { info: errorInfo(err), message: err.message };
    } finally {
      if (my === parentSeq) parentLoading = false;
    }
  };

  const go = async (next: Location, opts: { keep?: boolean; silent?: boolean } = {}) => {
    const my = ++rightSeq;
    const silent = !!opts.silent;
    loc = next;
    if (next !== null) {
      recent = pushRecent(recent, next);
      saveRecent(side, recent);
    }
    const target = info ? parentLocation(next, info) : undefined;
    if (next === null) {
      entries = topEntries;
      entriesReadOnly = undefined;
      entriesFailure = undefined;
      entriesLoading = false;
      resetParent(undefined);
      return;
    }
    if (topPath !== null && next === topPath) {
      entries = topEntries;
      entriesReadOnly = undefined;
      entriesFailure = undefined;
      entriesLoading = false;
      resetParent(target);
      return;
    }
    if (!silent) {
      entriesLoading = true;
      entriesFailure = undefined;
    }
    try {
      const right = client.request<MachineListResult>({ type: "machine.list", side, path: next });
      if (target === undefined || target === null || (topPath !== null && target === topPath)) resetParent(target);
      else void loadParent(target, { silent });
      const r = await right;
      if (my !== rightSeq) return;
      entries = r.entries;
      entriesReadOnly = !!r.readOnly;
      entriesFailure = undefined;
      mounts = [...new Set([...mounts, ...mountsOf(r.entries)])];
    } catch (e) {
      if (my !== rightSeq) return;
      entries = [];
      const err = e as RequestError;
      entriesFailure = { info: errorInfo(err), message: err.message };
    } finally {
      if (my === rightSeq) entriesLoading = false;
    }
  };

  const retryParent = () => {
    const target = info ? parentLocation(loc, info) : undefined;
    if (typeof target === "string") void loadParent(target);
    else void go(loc);
  };

  const reload = () => {
    void refreshState({ keepLocation: true });
  };

  // `agent-deck open <file>` / the path dialog locate a file in the shared Side + path editor state: validate the
  // target through the Side-aware listing first (folders, missing and refused paths stay put with an error), then open
  // its editor tab and browse to its folder.
  let locatedFor: string | undefined;
  $effect(() => {
    const p = openPath;
    const nowInfo = info;
    if (!p) {
      locatedFor = undefined;
      return;
    }
    if (!settled || phase !== "ready" || !nowInfo) return;
    const key = `${side}\0${p}`;
    if (locatedFor === key) return;
    locatedFor = key;
    untrack(() => {
      void (async () => {
        const target = normalizeMachinePath(p);
        if (!target) {
          actionError = t("files.openPath.refused", { path: p });
          return;
        }
        const dir = dirName(target) || "/";
        if (target === "/" || nowInfo.roots.some((r) => normalizeMachinePath(r) === target)) {
          actionError = t("files.openPath.isFolder", { path: target });
          return;
        }
        try {
          const listing = await client.request<MachineListResult>({ type: "machine.list", side, path: dir });
          const entry = listing.entries.find((e) => e.path === target);
          if (!entry) {
            actionError = t("files.openPath.notFound", { path: target });
            return;
          }
          if (entry.kind === "dir") {
            actionError = t("files.openPath.isFolder", { path: target });
            return;
          }
          if (entry.kind === "special" || entry.outside || entry.loop) {
            actionError = t("files.openPath.refused", { path: target });
            return;
          }
          await openFile(target);
          if (dir !== target) await go(dir);
        } catch (e) {
          const err = e as RequestError;
          actionError = err.code === "path_not_allowed" ? t("files.openPath.refused", { path: target }) : errorText({ info: errorInfo(e), message: err.message });
        }
      })();
    });
  });

  // Load when the Side changes (a new Side is a new page, never a mutation of the previous one).
  $effect(() => {
    const s = side;
    untrack(() => {
      infoSeq += 1;
      rightSeq += 1;
      parentSeq += 1;
      info = undefined;
      loc = null;
      topPath = null;
      topEntries = [];
      entries = [];
      entriesLoading = false;
      entriesFailure = undefined;
      entriesReadOnly = undefined;
      parentEntries = [];
      parentLoading = false;
      parentFailure = undefined;
      mounts = [];
      searchOpen = false;
      actionError = undefined;
      notice = undefined;
      recent = [];
      refreshing = false;
      dirty = false;
      void refreshState();
      void s;
    });
  });

  // A new connection can change the browser's trust class: re-validate the retained path (never a silent rewrite).
  // A hidden Side only records the invalidation; it catches up with one silent refresh when it becomes active again.
  const connectionEpoch = $derived(machineTerminalConnectionEpoch());
  $effect(() => {
    const e = connectionEpoch;
    untrack(() => {
      if (e <= 0) return;
      if (!active) {
        dirty = true;
        return;
      }
      if (phase === "ready") void refreshState({ keepLocation: true });
    });
  });

  // Becoming the visible page catches up any invalidation that happened while hidden and re-checks the policy (trust
  // can be lost or restored while another tab was shown) with one silent refresh.
  $effect(() => {
    const on = active;
    untrack(() => {
      if (!on) {
        dirty = true;
        return;
      }
      if (dirty && phase === "ready") {
        dirty = false;
        void refreshState({ keepLocation: true });
      }
    });
  });

  const navigate = (path: Location) => {
    void go(path);
  };

  const focusEditor = (k: string) => store.setActive(k);

  async function openFile(path: string, line?: number) {
    await store.open(path, { cwd: dirName(path), side, transport: "machine", line });
    store.setActive(editorKey(side, path));
  }

  async function openEntry(entry: MachineEntry) {
    if (entry.kind === "dir") return navigate(entry.path);
    if (entry.kind === "special" || entry.outside || entry.loop) return;
    await openFile(entry.path);
  }

  function startName(mode: "file" | "folder" | "rename", entry?: MachineEntry) {
    nameAsk = { mode, entry, value: mode === "rename" ? entry?.name ?? "" : "" };
  }

  async function submitName() {
    const ask = nameAsk;
    if (!ask || ask.busy) return;
    const name = ask.value.trim();
    if (!name || /[\\/]/.test(name) || name === "." || name === "..") {
      nameAsk = { ...ask, error: ft("app.filesystem.err.bad_name") };
      return;
    }
    const dir = ask.mode === "rename" ? dirName(ask.entry!.path) : loc ?? topPath ?? "/";
    const target = ask.mode === "rename" ? joinDir(dir, name) : joinDir(dir, name);
    nameAsk = { ...ask, busy: true, error: undefined };
    busy = ask.mode === "file" ? ft("app.filesystem.creating") : ask.mode === "folder" ? ft("app.filesystem.creating") : ft("app.filesystem.renaming");
    try {
      if (ask.mode === "rename") {
        await client.request<FsPathResult>({ type: "machine.rename", side, path: ask.entry!.path, name, dir });
        store.moved(side, ask.entry!.path, target);
        notice = ft("app.filesystem.renamed", { name });
      } else {
        await client.request<FsPathResult>({ type: "machine.create", side, path: target, dir: ask.mode === "folder" });
        notice = ft("app.filesystem.created", { name });
      }
      nameAsk = undefined;
      await go(loc);
    } catch (e) {
      nameAsk = { ...ask, busy: false, error: errorText({ info: errorInfo(e), message: (e as Error).message }) };
    } finally {
      busy = undefined;
    }
  }

  function joinDir(dir: string, name: string) {
    return dir === "/" ? `/${name}` : `${dir.replace(/\/+$/, "")}/${name}`;
  }

  async function askDelete(entry: MachineEntry) {
    deleteAsk = { entry, counting: true };
    try {
      const count = await client.request<FsDeleteResult>({ type: "machine.delete", side, path: entry.path, dryRun: true });
      if (deleteAsk?.entry.path === entry.path) deleteAsk = { entry, count };
    } catch (e) {
      deleteAsk = { entry, error: errorText({ info: errorInfo(e), message: (e as Error).message }) };
    }
  }

  async function confirmDelete() {
    const ask = deleteAsk;
    if (!ask) return;
    try {
      await client.request<FsDeleteResult>({ type: "machine.delete", side, path: ask.entry.path });
      store.deleted(side, ask.entry.path);
      deleteAsk = undefined;
      notice = ft("app.filesystem.deleted", { name: ask.entry.name });
      await go(loc);
    } catch (e) {
      deleteAsk = { ...ask, counting: false, error: errorText({ info: errorInfo(e), message: (e as Error).message }) };
    }
  }

  async function duplicate(entry: MachineEntry) {
    busy = ft("app.filesystem.copying");
    actionError = undefined;
    try {
      await client.request<FsPathResult>({ type: "machine.duplicate", side, path: entry.path });
      notice = ft("app.filesystem.copied", { name: entry.name });
      await go(loc);
    } catch (e) {
      actionError = errorText({ info: errorInfo(e), message: (e as Error).message });
    } finally {
      busy = undefined;
    }
  }

  async function openDestination(mode: "copy" | "move", entry: MachineEntry) {
    destAsk = { mode, entry };
  }

  async function afterDestination(r: { from: string; to: string }) {
    store.moved(side, r.from, r.to);
    destAsk = undefined;
    notice = ft("app.filesystem.moved", { name: baseName(r.to) });
    await go(loc);
  }

  const chooseUpload = () => fileInput?.click();

  const CHUNK = 256 * 1024;
  $effect(() => treeClipboard.subscribe(() => (clip = treeClipboard.get())));

  const crossCut = $derived(!!clip && clip.op === "cut" && clip.items.some((it) => it.side !== side));
  const canPaste = $derived(!!clip && clip.items.length > 0 && !denied && !busy && !crossCut);

  const clipOf = (entry: MachineEntry): ClipItem => ({ path: entry.path, name: entry.name, isDir: entry.kind === "dir", side });

  function startClip(entry: MachineEntry, op: "copy" | "cut") {
    treeClipboard.set({ op, items: [clipOf(entry)] });
  }

  /** Asks before a paste or drop: conflicts are replaced only after this confirmation. */
  async function planPaste(dir: string, op: "copy" | "cut", items: ClipItem[]) {
    if (!items.length) return;
    try {
      const listing = dir === (loc ?? topPath) ? entries : (await client.request<MachineListResult>({ type: "machine.list", side, path: dir })).entries;
      const overwrite = items.filter((it) => listing.some((e) => e.name === it.name)).map((it) => joinDir(dir, it.name));
      pasteAsk = { dir, op, items, overwrite };
    } catch (e) {
      actionError = errorText({ info: errorInfo(e), message: (e as Error).message });
    }
  }

  async function runPaste() {
    const ask = pasteAsk;
    if (!ask) return;
    // Refuse a cross-Side move BEFORE deleting any existing destination (ADR 0015: cross-Side move is disabled).
    if (ask.op === "cut" && ask.items.some((it) => it.side !== side)) {
      pasteAsk = undefined;
      actionError = ft("app.filesystem.crossMoveDisabled");
      return;
    }
    pasteAsk = undefined;
    busy = ft("app.filesystem.copying");
    actionError = undefined;
    try {
      for (const target of ask.overwrite) await client.request({ type: "machine.delete", side, path: target });
      for (const it of ask.items) {
        const to = joinDir(ask.dir, it.name);
        if (ask.op === "cut") {
          await client.request<FsPathResult>({ type: "machine.rename", side, path: it.path, name: it.name, dir: ask.dir });
          store.moved(side, it.path, to);
        } else {
          await client.request<FsPathResult>({ type: "machine.copy", side: it.side, from: it.path, to, ...(it.side !== side ? { toSide: side } : {}) });
        }
      }
      if (ask.op === "cut") treeClipboard.clear();
      notice = ft("app.filesystem.pasted", { count: ask.items.length });
      await go(loc);
    } catch (e) {
      actionError = errorText({ info: errorInfo(e), message: (e as Error).message });
    } finally {
      busy = undefined;
    }
  }

  const toBase64 = (bytes: Uint8Array) => {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  };

  /** Writes one uploaded file in `machine.writeChunk` pieces; an existing name asks first. */
  async function writeUpload(file: File, target: string, overwrite = false) {
    try {
      if (overwrite) await client.request({ type: "machine.delete", side, path: target });
      const bytes = new Uint8Array(await file.arrayBuffer());
      let offset = 0;
      do {
        const slice = bytes.subarray(offset, offset + CHUNK);
        await client.request<{ size: number }>({ type: "machine.writeChunk", side, path: target, offset, data: toBase64(slice) });
        offset += slice.length;
      } while (offset < bytes.length);
      return true;
    } catch (e) {
      const err = e as RequestError;
      if (err.code === "exists") {
        uploadAsk = { file, target };
        return false;
      }
      throw e;
    }
  }

  async function uploadAll(files: File[]) {
    const dir = loc ?? topPath ?? "/";
    const total = files.length;
    if (!total) return;
    actionError = undefined;
    try {
      for (let i = 0; i < total; i++) {
        const file = files[i]!;
        uploads = { done: i, total, name: file.name };
        const ok = await writeUpload(file, joinDir(dir, file.name));
        if (!ok) return;
      }
      notice = ft("app.filesystem.uploaded", { count: total });
      await go(loc);
    } catch (e) {
      actionError = errorText({ info: errorInfo(e), message: (e as Error).message });
    } finally {
      uploads = undefined;
    }
  }

  async function overwriteAndUpload() {
    const ask = uploadAsk;
    if (!ask) return;
    uploadAsk = undefined;
    try {
      const ok = await writeUpload(ask.file, ask.target, true);
      if (ok) {
        notice = ft("app.filesystem.uploaded", { count: 1 });
        await go(loc);
      }
    } catch (e) {
      actionError = errorText({ info: errorInfo(e), message: (e as Error).message });
    }
  }

  const onPickFiles = (e: Event & { currentTarget: HTMLInputElement }) => {
    const files = [...(e.currentTarget.files ?? [])];
    e.currentTarget.value = "";
    void uploadAll(files);
  };

  // Dialog text helpers
  const nameTitle = $derived(
    nameAsk?.mode === "rename"
      ? ft("app.filesystem.renaming")
      : nameAsk?.mode === "folder"
        ? t("files.menu.newFolder")
        : t("files.menu.newFile"),
  );
  const nameConfirm = $derived(nameAsk?.mode === "rename" ? ft("app.filesystem.renameConfirm") : ft("app.filesystem.create"));
  const deleteTitle = $derived(deleteAsk ? t("files.tree.deleteTitle", { name: deleteAsk.entry.name }) : "");
  const deleteDescriptionText = $derived(deleteAsk ? (deleteAsk.error ?? deleteDescription(deleteAsk.count, undefined, t)) : "");
</script>

<div class="flex min-h-0 flex-1 flex-col" data-testid="machine-fs" data-side={side}>
  <div class="flex h-13 shrink-0 items-center gap-1.5 border-b px-2 font-[500] text-[14px]">
    <nav class="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto" aria-label={ft("app.filesystem.breadcrumb")} data-testid="machine-fs-breadcrumbs">
      {#each crumbs as crumb (crumb.path === null ? "roots" : crumb.path)}
        {@const last = crumb === crumbs[crumbs.length - 1]}
        {@const disabled = crumbDisabled(crumb, last)}
        <span class="flex shrink-0 items-center gap-0.5">
          {#if crumb !== crumbs[0]}<span class="text-muted-foreground">/</span>{/if}
          <button
            type="button"
            class="max-w-48 truncate rounded px-1 py-0.5 text-xs hover:bg-accent disabled:pointer-events-none disabled:text-foreground disabled:no-underline max-md:min-h-11"
            disabled={disabled}
            onclick={() => !disabled && crumb.path !== null && navigate(crumb.path)}
            data-testid="machine-fs-crumb"
          >
            {crumb.path === null ? ft("app.filesystem.roots") : crumb.label}
          </button>
        </span>
      {/each}
    </nav>

    <div class="ml-auto flex shrink-0 items-center gap-0.5">
      <Button
        size="icon-sm"
        variant="ghost"
        disabled={!home.usable}
        title={home.usable ? ft("app.filesystem.home") : home.reason === "home_outside_roots" ? ft("app.filesystem.err.home_outside_roots") : home.reason === "no_home" ? ft("app.filesystem.err.no_home") : home.reason === "windows_unsupported" ? ft("app.filesystem.err.windows_unsupported") : ft("app.filesystem.homeUnavailable")}
        aria-label={ft("app.filesystem.home")}
        onclick={() => home.usable && navigate(home.path)}
        class="max-md:size-11 pointer-coarse:size-11"
        data-testid="machine-fs-home"
      >
        <HomeIcon />
      </Button>
      <Button
        size="icon-sm"
        variant="ghost"
        disabled={up === undefined}
        title={ft("app.filesystem.up")}
        aria-label={ft("app.filesystem.up")}
        onclick={() => up !== undefined && navigate(up)}
        class="max-md:size-11 pointer-coarse:size-11"
        data-testid="machine-fs-up"
      >
        <ArrowUpIcon />
      </Button>
      <Button size="icon-sm" variant="ghost" title={ft("app.filesystem.refresh")} aria-label={ft("app.filesystem.refresh")} aria-busy={refreshing} onclick={reload} class="max-md:size-11 pointer-coarse:size-11" data-testid="machine-fs-refresh">
        <RotateCwIcon />
      </Button>
      <Button
        size="icon-sm"
        variant="ghost"
        disabled={!canSearch}
        title={canSearch ? ft("app.filesystem.searchToggle") : readOnlyDir ? ft("app.filesystem.searchDisabledReadOnly") : ft("app.filesystem.searchDisabledRoot")}
        aria-label={ft("app.filesystem.searchToggle")}
        aria-pressed={searchOpen}
        onclick={() => (searchOpen = !searchOpen)}
        class="max-md:size-11 pointer-coarse:size-11"
        data-testid="machine-fs-search-toggle"
      >
        <SearchIcon />
      </Button>
    </div>
  </div>

  {#if !sideReady}
    <p class="shrink-0 border-b bg-warning/10 px-3 py-1 text-xs" role="status" data-testid="machine-fs-side-unavailable">{ft("app.filesystem.sideUnavailable")}</p>
  {/if}
  {#if busy || uploads}
    <p class="shrink-0 border-b bg-muted/40 px-3 py-1 text-muted-foreground text-xs" role="status" data-testid="machine-fs-progress">
      {uploads ? ft("app.filesystem.uploadProgress", { done: uploads.done + 1, total: uploads.total, name: uploads.name }) : busy}
    </p>
  {/if}

  {#if phase === "loading" || phase === "idle"}
    <div class="flex flex-1 items-center justify-center text-muted-foreground text-sm" role="status" data-testid="machine-fs-loading">{ft("app.filesystem.loading")}</div>
  {:else if phase === "unavailable" || phase === "error"}
    <div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center" data-testid="machine-fs-unavailable">
      <p class="font-[500] text-sm">{ft("app.filesystem.unavailable")}</p>
      <p class="max-w-96 text-muted-foreground text-sm" role="alert" data-testid="machine-fs-unavailable-reason">{failureText}</p>
      <Button variant="outline" size="sm" onclick={() => void refreshState({ keepLocation: loc !== null })} data-testid="machine-fs-retry">{ft("app.filesystem.retry")}</Button>
    </div>
  {:else if info}
    {#if denied}
      <div class="flex shrink-0 flex-wrap items-center gap-2 border-b bg-warning/10 px-3 py-1.5 text-xs" role="alert" data-testid="machine-fs-denied">
        <span class="flex-1">{access?.reason === "trust-lost" ? ft("app.filesystem.deniedTrust") : ft("app.filesystem.deniedOutside")}</span>
        <Button size="xs" variant="outline" onclick={() => void refreshState({ keepLocation: true })} data-testid="machine-fs-denied-retry">{ft("app.filesystem.retry")}</Button>
      </div>
    {/if}
    {#if actionError}
      <p role="alert" class="shrink-0 border-b px-3 py-1 text-destructive text-xs" data-testid="machine-fs-action-error">{actionError}</p>
    {/if}
    {#if notice}
      <p role="status" class="shrink-0 border-b px-3 py-1 text-muted-foreground text-xs" data-testid="machine-fs-notice">{notice}</p>
    {/if}

    <div class="flex min-h-0 flex-1 flex-col md:flex-row" data-testid="machine-fs-columns">
      <!-- Narrow: the parent column is hidden, keeping only the directory actions above the right-hand list. -->
      <div class="@container flex min-h-0 shrink-0 flex-col md:w-64 md:border-r" data-testid="machine-fs-left">
        <div class="flex shrink-0 items-center gap-1 border-b px-2 py-1.5">
          <Button size="xs" variant="ghost" disabled={denied} onclick={() => startName("file")} title={t("files.menu.newFile")} aria-label={t("files.menu.newFile")} class="max-md:size-11 pointer-coarse:size-11" data-testid="machine-fs-new-file">
            <FilePlusIcon />
          </Button>
          <Button size="xs" variant="ghost" disabled={denied} onclick={() => startName("folder")} title={t("files.menu.newFolder")} aria-label={t("files.menu.newFolder")} class="max-md:size-11 pointer-coarse:size-11" data-testid="machine-fs-new-folder">
            <FolderPlusIcon />
          </Button>
          <Button size="xs" variant="ghost" disabled={denied} onclick={chooseUpload} title={ft("app.filesystem.upload")} aria-label={ft("app.filesystem.upload")} class="max-md:size-11 pointer-coarse:size-11" data-testid="machine-fs-upload">
            <UploadIcon />
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={!canPaste}
            onclick={() => clip && void planPaste(loc ?? topPath ?? "/", clip.op, clip.items)}
            title={t("files.menu.paste")}
            aria-label={t("files.menu.paste")}
            class="max-md:h-11 pointer-coarse:h-11"
            data-testid="machine-fs-paste"
          >
            {t("files.menu.paste")}
          </Button>
          {#if recent.length}
            <select
              class="ml-auto h-6 min-w-0 max-w-28 cursor-pointer truncate rounded border bg-background px-1 text-[11px] max-md:h-11"
              aria-label={ft("app.filesystem.recent")}
              title={ft("app.filesystem.recent")}
              value=""
              onchange={(e) => e.currentTarget.value && navigate(e.currentTarget.value)}
              data-testid="machine-fs-recent"
            >
              <option value="">{ft("app.filesystem.recent")}</option>
              {#each recent as path (path)}
                <option value={path}>{path}</option>
              {/each}
            </select>
          {/if}
        </div>
        <div class="hidden min-h-0 min-w-0 flex-1 flex-col md:flex" data-testid="machine-fs-parent-column">
          <MachineFsParentList
            {side}
            path={parentColumnPath}
            entries={parentRows}
            loading={parentLoading}
            failure={parentFailure}
            currentPath={loc}
            canOpen={sideReady}
            hasParent={hasParentColumn}
            onNavigate={(p) => navigate(p)}
            onOpen={openEntry}
            onRetry={retryParent}
          />
        </div>
      </div>

      <div class="flex min-h-0 min-w-0 flex-1 flex-col">
        {#if searchOpen && canSearch}
          <MachineFsSearch
            {client}
            {side}
            {info}
            cwd={loc ?? "/"}
            onOpen={(p, line) => void openFile(p, line)}
            isUnsaved={(rel) => {
              const tab = tabs[editorKey(side, joinPath(loc ?? "/", rel))];
              return !!tab && isDirty(tab);
            }}
            onClose={() => (searchOpen = false)}
            onApplied={() => void go(loc)}
          />
        {/if}

        {#if sideTabs.length}
          <div class="flex h-9 shrink-0 overflow-x-auto border-b bg-card text-xs max-md:h-auto" role="tablist" aria-label={ft("app.filesystem.tabs")} data-testid="machine-fs-tabs">
            {#each sideTabs as { key: k, tab } (k)}
              <div
                role="tab"
                tabindex="-1"
                aria-selected={k === activeKeyInSide}
                class={cn("flex shrink-0 items-center gap-1.5 pl-2 text-muted-foreground hover:bg-accent hover:text-foreground", k === activeKeyInSide && "bg-secondary text-foreground")}
                title={`${tab.path} · ${sideName}`}
                data-testid="machine-fs-tab"
              >
                <button class="flex items-center gap-1.5 py-1.5 max-md:min-h-11" onclick={() => focusEditor(k)}>
                  <FileIcon path={tab.path} class="size-4 shrink-0" />
                  <span class="truncate">
                    {needsSideSuffix(tabs, side, tab.path) ? `${baseName(tab.path)} · ${sideName}` : baseName(tab.path)}{#if isDirty(tab)}<span aria-label={t("files.panel.unsaved")}>{" ●"}</span>{/if}{#if tab.conflict}<span class="text-warning">{" !"}</span>{/if}
                  </span>
                </button>
                <button type="button" class="grid size-6 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground max-md:size-10" aria-label={t("files.close")} onclick={() => store.close(k)}>
                  <XIcon class="size-3" />
                </button>
              </div>
            {/each}
          </div>
        {/if}

        {#if activeTab && activeKeyInSide}
          {#key activeKeyInSide}
            <FileEditor
              {store}
              {client}
              path={activeTab.path}
              cwd={dirName(activeTab.path)}
              {side}
              viewRef={{ current: undefined }}
              viewReadOnly={denied || (!!activeTab && outsideRoots(activeTab.path))}
              onLink={(p, line) => void openFile(p, line)}
            />
          {/key}
        {:else}
          <div class="min-h-0 flex-1 overflow-auto p-2" data-testid="machine-fs-contents">
            {#if entriesLoading}
              <p class="p-2 text-xs text-muted-foreground" role="status">{ft("app.filesystem.loadingDir")}</p>
            {:else if entriesFailure}
              <p class="p-2 text-xs text-destructive" role="alert">{entriesErrorText}</p>
            {:else if entries.length === 0}
              <p class="p-2 text-sm text-muted-foreground" data-testid="machine-fs-empty">{ft("app.filesystem.emptyFolder")}</p>
            {:else}
              <div class="mb-1 px-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{ft("app.filesystem.contents")}</div>
              {#each entries as entry (entry.path)}
                {@const apps = appsOf(entry)}
                {@const hasOps = !protectedSet.has(entry.path) || entry.kind === "file" || entry.kind === "link"}
                <ContextMenu>
                  <ContextMenuTrigger>
                    {#snippet child({ props })}
                <div
                  {...props}
                  role="listitem"
                  class="group flex min-h-8 items-center gap-2 rounded-md px-2 text-sm hover:bg-muted/60"
                  draggable="true"
                  ondragstart={(e) => {
                    dragging = { side, item: clipOf(entry) };
                    e.dataTransfer?.setData("text/plain", entry.path);
                  }}
                  ondragover={(e) => {
                    if (entry.kind === "dir" && dragging && dragging.side === side) e.preventDefault();
                  }}
                  ondrop={(e) => {
                    if (entry.kind !== "dir" || !dragging || dragging.side !== side) return;
                    e.preventDefault();
                    const it = dragging.item;
                    dragging = undefined;
                    if (inDir(it.path, entry.path)) return;
                    void planPaste(entry.path, "copy", [it]);
                  }}
                  data-testid="machine-fs-row"
                  data-path={entry.path}
                >
                  <button type="button" class="flex min-w-0 flex-1 items-center gap-2 truncate text-left disabled:opacity-60" title={rowTitle(entry)} disabled={entry.kind === "special" || !!entry.outside || !!entry.loop} onclick={() => void openEntry(entry)}>
                    {#if entry.kind === "file"}
                      <FileIcon path={entry.path} class="size-4 shrink-0" />
                    {:else if entry.kind === "dir"}
                      <FolderIcon class="size-4 shrink-0" />
                    {:else if entry.kind === "link"}
                      <LinkIcon class="size-4 shrink-0 text-muted-foreground" />
                    {:else}
                      <FileQuestionIcon class="size-4 shrink-0 text-muted-foreground" />
                    {/if}
                    <span class="truncate">{entry.name}</span>
                  </button>
                  {#if entry.mount}<Badge variant="outline" class="hidden shrink-0 text-[10px] sm:inline-flex">{ft("app.filesystem.mount")}</Badge>{/if}
                  {#if entry.readOnly}<Badge variant="outline" class="hidden shrink-0 text-[10px] sm:inline-flex">{t("files.readOnly")}</Badge>{/if}
                  {#if protectedSet.has(entry.path)}<Badge variant="secondary" class="hidden shrink-0 text-[10px] sm:inline-flex">{ft("app.filesystem.protected")}</Badge>{/if}
                  {#if entry.outside}<Badge variant="destructive" class="shrink-0 text-[10px]">{ft("app.filesystem.linkOutside")}</Badge>{/if}
                  {#if entry.loop}<Badge variant="destructive" class="shrink-0 text-[10px]">{ft("app.filesystem.linkLoop")}</Badge>{/if}
                  {#if entry.kind === "special"}<Badge variant="secondary" class="shrink-0 text-[10px]">{ft("app.filesystem.special")}</Badge>{/if}
                  <div class="ml-auto flex shrink-0 items-center text-xs text-muted-foreground" data-testid="machine-fs-row-meta">
                    <span class="w-14 text-right" data-testid="machine-fs-row-size" title={t("app.filesystem.size")}>{entry.kind === "file" && entry.size !== undefined ? fileSize(entry.size) : ""}</span>
                  </div>
                </div>
                    {/snippet}
                  </ContextMenuTrigger>
                  {#if apps.length || hasOps}
                    <ContextMenuContent positionerClass="z-50" class={cn(POPUP, "max-w-[calc(100vw-2rem)]")} data-testid="machine-fs-row-menu">
                      {#each apps as x (x.id)}
                        <ContextMenuItem class={ITEM} disabled={x.disabled} title={x.title} data-testid={`machine-fs-open-app-${x.testId}`} onclick={() => openExt?.runOnSide(side, entry.path, x.how, { isDir: entry.kind === "dir" })}>{x.label}</ContextMenuItem>
                      {/each}
                      {#if apps.length && hasOps}<ContextMenuSeparator />{/if}
                      {#if entry.kind === "file" || entry.kind === "link"}
                        <ContextMenuItem class={ITEM} disabled={denied} data-testid="machine-fs-duplicate" onclick={() => void duplicate(entry)}>{t("files.menu.duplicate")}</ContextMenuItem>
                      {/if}
                      {#if !protectedSet.has(entry.path)}
                        <ContextMenuItem class={ITEM} disabled={denied} data-testid="machine-fs-copy-clip" onclick={() => startClip(entry, "copy")}>{t("files.menu.copy")}</ContextMenuItem>
                        <ContextMenuItem class={ITEM} disabled={denied} data-testid="machine-fs-cut-clip" onclick={() => startClip(entry, "cut")}>{t("files.menu.cut")}</ContextMenuItem>
                        <ContextMenuItem class={ITEM} disabled={denied} data-testid="machine-fs-copy-dest" onclick={() => void openDestination("copy", entry)}>{ft("app.filesystem.copy")}</ContextMenuItem>
                        <ContextMenuItem class={ITEM} disabled={denied} data-testid="machine-fs-move-dest" onclick={() => void openDestination("move", entry)}>{ft("app.filesystem.move")}</ContextMenuItem>
                        <ContextMenuItem class={ITEM} disabled={denied} data-testid="machine-fs-rename" onclick={() => startName("rename", entry)}>{t("files.menu.rename")}</ContextMenuItem>
                        <ContextMenuItem class={cn(ITEM, "text-destructive")} disabled={denied} data-testid="machine-fs-delete" onclick={() => void askDelete(entry)}>{t("files.menu.delete")}</ContextMenuItem>
                      {/if}
                    </ContextMenuContent>
                  {/if}
                </ContextMenu>
              {/each}
            {/if}
          </div>
        {/if}
      </div>
    </div>
  {/if}

  <input bind:this={fileInput} type="file" multiple class="hidden" onchange={onPickFiles} data-testid="machine-fs-file-input" />

  {#if pasteAsk}
    <ConfirmDialog
      open
      title={ft("app.filesystem.pasteTitle", { count: pasteAsk.items.length })}
      description={pasteAsk.overwrite.length
        ? ft("app.filesystem.pasteOverwrite", { dir: pasteAsk.dir, count: pasteAsk.overwrite.length })
        : ft("app.filesystem.pasteDesc", { dir: pasteAsk.dir })}
      confirm={ft("app.filesystem.pasteConfirm")}
      destructive={pasteAsk.overwrite.length > 0 || pasteAsk.op === "cut"}
      onConfirm={() => void runPaste()}
      onCancel={() => (pasteAsk = undefined)}
      testId="machine-fs-paste"
    />
  {/if}

  {#if nameAsk}
    <ConfirmDialog
      open
      title={nameTitle}
      description={nameAsk.mode === "rename" ? nameAsk.entry?.path ?? "" : loc ?? ""}
      confirm={nameConfirm}
      confirmDisabled={!nameAsk.value.trim() || !!nameAsk.busy}
      onConfirm={() => void submitName()}
      onCancel={() => (nameAsk = undefined)}
      testId="machine-fs-name"
    >
      {#snippet children()}
        {@const ask = nameAsk}
        {#if ask}
          <input
            {@attach (el) => el.focus()}
            aria-label={ft("app.filesystem.nameLabel")}
            placeholder={ft("app.filesystem.namePlaceholder")}
            value={ask.value}
            oninput={(e) => (nameAsk = { ...ask, value: e.currentTarget.value })}
            disabled={!!ask.busy}
            onkeydown={(e) => e.key === "Enter" && (e.preventDefault(), void submitName())}
            class="h-9 rounded-md border bg-transparent px-2 text-sm max-md:h-11 focus-visible:outline-2 focus-visible:outline-ring"
            data-testid="machine-fs-name-input"
          />
          {#if ask.error}<p class="text-destructive text-xs" role="alert">{ask.error}</p>{/if}
        {/if}
      {/snippet}
    </ConfirmDialog>
  {/if}

  {#if deleteAsk}
    <ConfirmDialog
      open
      title={deleteTitle}
      description={deleteAsk.error ?? deleteDescription(deleteAsk.count, undefined, t)}
      confirm={t("files.tree.deleteConfirm")}
      destructive
      confirmDisabled={!!deleteAsk.counting}
      onConfirm={() => void confirmDelete()}
      onCancel={() => (deleteAsk = undefined)}
      testId="machine-fs-delete"
    />
  {/if}

  {#if destAsk && info}
    <MachineFsDestinationDialog
      open
      {client}
      {side}
      {info}
      source={destAsk.entry}
      mode={destAsk.mode}
      {sides}
      initialPath={loc ?? topPath ?? "/"}
      onClose={() => (destAsk = undefined)}
      onDone={(r) => void afterDestination(r)}
      onMounts={(paths) => (mounts = [...new Set([...mounts, ...paths])])}
    />
  {/if}

  {#if uploadAsk}
    <ConfirmDialog
      open
      title={ft("app.filesystem.overwriteTitle", { name: baseName(uploadAsk.target) })}
      description={ft("app.filesystem.overwriteDesc", { name: baseName(uploadAsk.target) })}
      confirm={ft("app.filesystem.overwriteConfirm")}
      destructive
      onConfirm={() => void overwriteAndUpload()}
      onCancel={() => (uploadAsk = undefined)}
      testId="machine-fs-upload-overwrite"
    />
  {/if}
</div>
