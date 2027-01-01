// @module-tag user-visible
// @module-tag regression
// @module-tag contract

import { describe, expect, it } from "vitest";
import type { FsReplaceResult, MachineEntry, MachineInfoResult } from "@agent-deck/protocol";
import {
  canConfirmReplace,
  cancelReplacePreview,
  checkMachineMutation,
  clearReplaceUndoError,
  completeReplaceApply,
  completeReplacePreview,
  confirmReplace,
  createReplaceState,
  editorTabLabels,
  failReplace,
  failReplaceUndo,
  homeTarget,
  initialMachinePresentation,
  isCanonicalMachinePath,
  isInUseProtected,
  isInsideMachineView,
  isMachineReadOnlyPath,
  isMountProtected,
  isPathInside,
  isReplaceAllowed,
  isSearchAllowed,
  machineBreadcrumbs,
  machineEntryAvailability,
  machineHomeAvailability,
  machineInitialPath,
  machineParentTarget,
  machinePathAccess,
  machineRoots,
  machineView,
  mountProtectedPaths,
  normalizeMachinePath,
  normalizeReplaceFilePath,
  replaceApplyRequest,
  replaceDraftKey,
  rootForMachinePath,
  searchTraversalAllowed,
  startReplacePreview,
  updateReplaceDraft,
  validateReplaceDraft,
  type ReplaceDraft,
} from "./machine-fs-model.ts";

const info = (over: Partial<MachineInfoResult> = {}): MachineInfoResult => ({
  side: "local",
  platform: "linux",
  home: "/home/tester",
  roots: [],
  wholeMachine: true,
  homeUsable: true,
  terminalUsable: true,
  syntheticRoots: false,
  ...over,
});

const entry = (over: Partial<MachineEntry> & Pick<MachineEntry, "name" | "path" | "kind">): MachineEntry => ({
  expandable: false,
  ...over,
});

const remote = (over: Partial<MachineInfoResult> = {}): MachineInfoResult =>
  info({ wholeMachine: false, home: "/srv/app", homeUsable: true, terminalUsable: true, ...over });

const draft = (over: Partial<ReplaceDraft> = {}): ReplaceDraft => ({
  cwd: "/srv/app",
  query: "foo",
  replace: "bar",
  regex: false,
  files: [{ path: "src/a.ts", lines: [3, 1, 3] }],
  ...over,
});

const dryRunResult = (over: Partial<FsReplaceResult> = {}): FsReplaceResult => ({
  files: [
    {
      path: "src/a.ts",
      mtime: 100,
      size: 20,
      lines: [
        { n: 1, after: "bar two" },
        { n: 3, after: "bar four" },
      ],
    },
  ],
  changedFiles: 1,
  changedLines: 2,
  ...over,
});

describe("roots, presentation and HOME availability", () => {
  it("opens Host-local at /, a Remote single root directly, and Remote multi-root at synthetic Roots", () => {
    const host = info({ roots: ["/srv"] });
    expect(machineView(host)).toBe("whole-machine");
    expect(machineInitialPath(host)).toBe("/");
    expect(machineRoots(host)).toEqual([{ path: "/srv", label: "/srv" }]);
    expect(initialMachinePresentation(host)).toMatchObject({
      view: "whole-machine",
      initialPath: "/",
      syntheticRoots: false,
    });

    const single = remote({ roots: ["/srv/app/"], syntheticRoots: false });
    expect(machineView(single)).toBe("single-root");
    expect(machineInitialPath(single)).toBe("/srv/app");
    expect(initialMachinePresentation(single)).toMatchObject({
      view: "single-root",
      roots: [{ path: "/srv/app", label: "/srv/app" }],
      initialPath: "/srv/app",
      syntheticRoots: false,
    });

    const multi = remote({
      roots: ["/srv/b", "/srv/a/", "/srv/b", "/", "relative"],
      syntheticRoots: true,
    });
    expect(machineView(multi)).toBe("roots-list");
    expect(machineRoots(multi)).toEqual([
      { path: "/srv/b", label: "/srv/b" },
      { path: "/srv/a", label: "/srv/a" },
    ]);
    expect(machineInitialPath(multi)).toBeNull();
    expect(initialMachinePresentation(multi)).toMatchObject({
      view: "roots-list",
      initialPath: null,
      syntheticRoots: true,
    });
  });

  it("maps HOME availability and reasons for Host-local, Remote, missing, Windows, and legacy daemons", () => {
    const host = info({ home: "/home/tester/" });
    expect(machineHomeAvailability(host)).toEqual({ usable: true, path: "/home/tester" });
    expect(homeTarget(host)).toBe("/home/tester");

    const outside = remote({ roots: ["/srv"], home: "/home/tester", homeUsable: false, reason: "home_outside_roots" });
    expect(machineHomeAvailability(outside)).toEqual({ usable: false, reason: "home_outside_roots" });
    expect(homeTarget(outside)).toBeUndefined();

    const homeClaimedUsableOutsideRoots = remote({ roots: ["/srv"], home: "/home/tester", homeUsable: true });
    expect(machineHomeAvailability(homeClaimedUsableOutsideRoots)).toEqual({
      usable: false,
      reason: "home_outside_roots",
    });

    expect(machineHomeAvailability(info({ home: undefined, homeUsable: false, reason: "no_home" }))).toEqual({
      usable: false,
      reason: "no_home",
    });
    expect(
      machineHomeAvailability(info({ platform: "win32", home: undefined, homeUsable: false, reason: "windows_unsupported" })),
    ).toEqual({ usable: false, reason: "windows_unsupported" });
    expect(
      machineHomeAvailability(remote({ roots: ["/srv"], home: "/srv/home", homeUsable: false, reason: undefined })),
    ).toEqual({ usable: false, reason: "read_only" });
    expect(homeTarget(remote({ roots: ["/srv/app"], home: "/srv/app" }))).toBe("/srv/app");
  });

  it("normalizes display paths and checks containment on path-component boundaries", () => {
    expect(normalizeMachinePath("/srv/./app/../data//")).toBe("/srv/data");
    expect(normalizeMachinePath("/../../")).toBe("/");
    expect(normalizeMachinePath("/a/\0/b")).toBeUndefined();
    expect(normalizeMachinePath("relative/path")).toBeUndefined();
    expect(normalizeMachinePath("")).toBeUndefined();

    expect(isCanonicalMachinePath("/srv/app")).toBe(true);
    expect(isCanonicalMachinePath("/srv/app/")).toBe(false);
    expect(isPathInside("/srv/app", "/srv/app")).toBe(true);
    expect(isPathInside("/srv/app", "/srv/app/src")).toBe(true);
    expect(isPathInside("/srv/app", "/srv/application")).toBe(false);
    expect(isPathInside("/", "/srv")).toBe(true);
    expect(isPathInside("/srv", "relative")).toBe(false);
  });

  it("checks view membership and selects the most specific Remote root", () => {
    const roots = remote({ roots: ["/srv", "/srv/app", "/srv/app/"], home: "/srv/app" });
    expect(isInsideMachineView(roots, "/srv/app/src")).toBe(true);
    expect(isInsideMachineView(roots, "/srv/application")).toBe(true);
    expect(isInsideMachineView(roots, "/opt")).toBe(false);
    expect(isInsideMachineView(roots, null)).toBe(false);
    expect(rootForMachinePath(roots, "/srv/app/src")).toBe("/srv/app");
    expect(rootForMachinePath(roots, "/srv/application")).toBe("/srv");
    expect(rootForMachinePath(roots, "/opt")).toBeUndefined();
    expect(rootForMachinePath(info(), "/opt")).toBe("/");
  });
});

describe("breadcrumbs and Up boundaries", () => {
  it("whole-machine breadcrumbs omit the / root layer and Up stops at /", () => {
    const host = info();
    expect(machineBreadcrumbs(host, "/srv/app/bin")).toEqual([
      { id: "path:/srv", label: "srv", path: "/srv", current: false, disabled: false, boundary: false },
      { id: "path:/srv/app", label: "app", path: "/srv/app", current: false, disabled: false, boundary: false },
      { id: "path:/srv/app/bin", label: "bin", path: "/srv/app/bin", current: true, disabled: true, boundary: false },
    ]);
    expect(machineParentTarget(host, "/srv/app/bin")).toBe("/srv/app");
    expect(machineParentTarget(host, "/")).toBeUndefined();
    expect(machineParentTarget(host, "relative")).toBeUndefined();
    expect(machineBreadcrumbs(host, null)).toEqual([
      { id: "root:/", label: "/", path: "/", current: true, disabled: true, boundary: true },
    ]);
  });

  it("Remote single-root breadcrumbs never go above the root and Up stops there", () => {
    const single = remote({ roots: ["/srv/app"], home: "/srv/app" });
    expect(machineBreadcrumbs(single, "/srv/app/src")).toEqual([
      { id: "root:/srv/app", label: "/srv/app", path: "/srv/app", current: false, disabled: false, boundary: true },
      { id: "path:/srv/app/src", label: "src", path: "/srv/app/src", current: true, disabled: true, boundary: false },
    ]);
    expect(machineParentTarget(single, "/srv/app")).toBeUndefined();
    expect(machineParentTarget(single, "/srv/app/src")).toBe("/srv/app");
    expect(machineBreadcrumbs(single, "/srv")).toEqual([]);
    expect(machineParentTarget(single, "/srv")).toBeUndefined();
  });

  it("Remote multi-root starts at synthetic Roots and Up returns to Roots from a top-level root", () => {
    const multi = remote({
      roots: ["/srv/a", "/opt/b"],
      syntheticRoots: true,
      home: "/srv/a",
    });
    expect(machineBreadcrumbs(multi, null)).toEqual([
      { id: "roots", label: "Roots", path: null, current: true, disabled: true, boundary: true },
    ]);
    expect(machineBreadcrumbs(multi, "/srv/a")).toEqual([
      { id: "roots", label: "Roots", path: null, current: false, disabled: false, boundary: true },
      { id: "root:/srv/a", label: "/srv/a", path: "/srv/a", current: true, disabled: true, boundary: false },
    ]);
    expect(machineParentTarget(multi, "/srv/a")).toBeNull();
    expect(machineParentTarget(multi, "/srv/a/src")).toBe("/srv/a");
    expect(machineParentTarget(multi, null)).toBeUndefined();
    expect(machineParentTarget(multi, "/srv/other")).toBeUndefined();
  });
});

describe("entry, read-only and search safety", () => {
  it("blocks special entries and unsafe links while allowing normal links and only expanding directories", () => {
    expect(machineEntryAvailability(entry({ name: "sock", path: "/run/a.sock", kind: "special" }))).toEqual({
      expandable: false,
      openable: false,
      readOnly: false,
      reason: "special",
    });
    expect(machineEntryAvailability(entry({ name: "escape", path: "/srv/escape", kind: "link", outside: true }))).toEqual({
      expandable: false,
      openable: false,
      readOnly: false,
      reason: "outside-link",
    });
    expect(machineEntryAvailability(entry({ name: "loop", path: "/srv/loop", kind: "link", loop: true }))).toEqual({
      expandable: false,
      openable: false,
      readOnly: false,
      reason: "loop-link",
    });
    expect(machineEntryAvailability(entry({ name: "alias", path: "/srv/alias", kind: "link", target: "/srv/a" }))).toEqual({
      expandable: false,
      openable: true,
      readOnly: false,
    });
    expect(machineEntryAvailability(entry({ name: "src", path: "/srv/src", kind: "dir", expandable: true }))).toEqual({
      expandable: true,
      openable: false,
      readOnly: false,
    });
    expect(machineEntryAvailability(entry({ name: "offline", path: "/srv/offline", kind: "dir", expandable: false }))).toEqual({
      expandable: false,
      openable: false,
      readOnly: false,
      reason: "not-expandable",
    });
    expect(machineEntryAvailability(entry({ name: "a", path: "/srv/a", kind: "file" }))).toEqual({
      expandable: false,
      openable: true,
      readOnly: false,
    });
  });

  it("marks /proc, /sys, /dev, explicit entries and read-only parents read-only", () => {
    expect(isMachineReadOnlyPath("/proc")).toBe(true);
    expect(isMachineReadOnlyPath("/proc/self/status")).toBe(true);
    expect(isMachineReadOnlyPath("/sys/kernel")).toBe(true);
    expect(isMachineReadOnlyPath("/dev/null")).toBe(true);
    expect(isMachineReadOnlyPath("/processing")).toBe(false);

    expect(machineEntryAvailability(entry({ name: "status", path: "/proc/self/status", kind: "file" })).readOnly).toBe(true);
    expect(machineEntryAvailability(entry({ name: "a", path: "/srv/a", kind: "file", readOnly: true })).readOnly).toBe(true);
    expect(machineEntryAvailability(entry({ name: "a", path: "/srv/a", kind: "file" }), true).readOnly).toBe(true);
  });

  it("disables Search and Replace only at /, read-only or outside paths, with Remote roots searchable", () => {
    const host = info();
    const single = remote({ roots: ["/srv/app"], home: "/srv/app" });
    expect(isSearchAllowed(host, "/")).toBe(false);
    expect(isReplaceAllowed(host, "/")).toBe(false);
    expect(isSearchAllowed(host, "/srv/app")).toBe(true);
    expect(isReplaceAllowed(host, "/srv/app")).toBe(true);
    expect(isSearchAllowed(host, "/proc/self")).toBe(false);
    expect(isSearchAllowed(host, "/sys/kernel")).toBe(false);
    expect(isSearchAllowed(host, null)).toBe(false);
    expect(isSearchAllowed(host, "relative")).toBe(false);
    expect(isSearchAllowed(single, "/srv/app")).toBe(true);
    expect(isSearchAllowed(single, "/home/tester")).toBe(false);
    expect(isSearchAllowed(remote({ roots: ["/srv/app"], home: "/srv/app", platform: "win32", reason: "windows_unsupported" }), "/srv/app")).toBe(false);
  });

  it("recursive search stays under cwd and skips nested mounts and read-only subtrees", () => {
    const mounts = ["/srv/app/mnt", "/srv/app/mnt/sub"];
    expect(searchTraversalAllowed("/srv/app", "/srv/app/src/a.ts", mounts)).toBe(true);
    expect(searchTraversalAllowed("/srv/app", "/srv/app/mnt/a.ts", mounts)).toBe(false);
    expect(searchTraversalAllowed("/srv/app", "/srv/app/mnt", mounts)).toBe(false);
    expect(searchTraversalAllowed("/srv/app/mnt", "/srv/app/mnt/a.ts", mounts)).toBe(true);
    expect(searchTraversalAllowed("/srv/app", "/srv/application/a.ts", mounts)).toBe(false);
    expect(searchTraversalAllowed("/", "/srv/a.ts", mounts)).toBe(false);
    expect(searchTraversalAllowed("/proc", "/proc/self/status")).toBe(false);
  });

  it("validates Replace drafts before any preview or apply request", () => {
    const host = info();
    const single = remote({ roots: ["/srv/app"], home: "/srv/app" });
    expect(validateReplaceDraft(draft(), host)).toBeUndefined();
    expect(validateReplaceDraft(draft({ cwd: "/" }), host)).toBe("search-at-root-disabled");
    expect(validateReplaceDraft(draft({ cwd: "/proc/self" }), host)).toBe("read-only-directory");
    expect(validateReplaceDraft(draft({ cwd: "/home/tester" }), single)).toBe("invalid-cwd");
    expect(validateReplaceDraft(draft({ query: "" }), host)).toBe("empty-query");
    expect(validateReplaceDraft(draft({ files: [] }), host)).toBe("empty-selection");
    expect(validateReplaceDraft(draft({ files: [{ path: "src/a.ts", lines: [0] }] }), host)).toBe("empty-selection");
    expect(validateReplaceDraft(draft({ files: [{ path: "../a.ts", lines: [1] }] }), host)).toBe("invalid-file-path");
    expect(validateReplaceDraft(draft({ regex: true, query: "[" }), host)).toBe("bad-regex");
    expect(validateReplaceDraft(draft({ replace: "a\nb" }), host)).toBe("bad-replacement");
  });
});

describe("mount-ancestor and mutation protection", () => {
  it("protects mounts and every ancestor, and in-use paths plus their ancestors", () => {
    expect([...mountProtectedPaths(["/srv/app/mnt", "/mnt/data"])].sort()).toEqual(
      ["/", "/mnt", "/mnt/data", "/srv", "/srv/app", "/srv/app/mnt"].sort(),
    );
    expect(isMountProtected("/srv/app", ["/srv/app/mnt"])).toBe(true);
    expect(isMountProtected("/srv/app/mnt", ["/srv/app/mnt"])).toBe(true);
    expect(isMountProtected("/srv/other", ["/srv/app/mnt"])).toBe(false);
    expect(isMountProtected("/", [])).toBe(true);
    expect(isInUseProtected("/srv", ["/srv/app/worktree"])).toBe(true);
    expect(isInUseProtected("/srv/app/worktree", ["/srv/app/worktree"])).toBe(true);
    expect(isInUseProtected("/srv/other", ["/srv/app/worktree"])).toBe(false);
  });

  it("fail-closed mutation checks preserve roots, mounts, read-only subtrees and busy paths", () => {
    const host = info();
    const single = remote({ roots: ["/srv/app"], home: "/srv/app" });
    expect(checkMachineMutation({ info: host, path: "/", operation: "delete" })).toEqual({
      allowed: false,
      reason: "root-protected",
    });
    expect(checkMachineMutation({ info: single, path: "/srv/app", operation: "rename" })).toEqual({
      allowed: false,
      reason: "root-protected",
    });
    expect(checkMachineMutation({ info: host, path: "/srv/app", operation: "delete", mounts: ["/srv/app/mnt"] })).toEqual({
      allowed: false,
      reason: "mount-protected",
    });
    expect(checkMachineMutation({ info: host, path: "/srv/app", operation: "move", mountsKnown: false })).toEqual({
      allowed: false,
      reason: "mounts-unknown",
    });
    expect(checkMachineMutation({ info: host, path: "/srv/app", operation: "rename", isMount: true })).toEqual({
      allowed: false,
      reason: "mount-protected",
    });
    expect(checkMachineMutation({ info: host, path: "/srv/app", operation: "delete", inUse: ["/srv/app/worktree"] })).toEqual({
      allowed: false,
      reason: "in-use",
    });
    expect(checkMachineMutation({ info: host, path: "/proc/self/status", operation: "write" })).toEqual({
      allowed: false,
      reason: "read-only",
    });
    expect(checkMachineMutation({ info: host, path: "/srv/app", operation: "create", readOnly: true })).toEqual({
      allowed: false,
      reason: "read-only",
    });
    expect(checkMachineMutation({ info: single, path: "/home/tester", operation: "write" })).toEqual({
      allowed: false,
      reason: "outside-view",
    });
    expect(checkMachineMutation({ info: host, path: "relative", operation: "delete" })).toEqual({
      allowed: false,
      reason: "invalid-path",
    });
    expect(checkMachineMutation({ info: host, path: "/srv/other", operation: "delete", mounts: ["/srv/app/mnt"] })).toEqual({
      allowed: true,
    });
    expect(checkMachineMutation({ info: host, path: "/srv/app", operation: "write", mountsKnown: false })).toEqual({
      allowed: true,
    });
    expect(
      checkMachineMutation({
        info: info({ platform: "win32", reason: "windows_unsupported" }),
        path: "/srv/app",
        operation: "delete",
      }),
    ).toEqual({ allowed: false, reason: "unsupported" });
  });

  it("retains the current path after trust loss or roots shrink and makes only the denied state retryable", () => {
    const host = info();
    const single = remote({ roots: ["/srv/app"], home: "/srv/app" });
    expect(machinePathAccess(host, "/srv/app", { trustLost: true })).toEqual({
      path: "/srv/app",
      state: "denied",
      reason: "trust-lost",
      canBrowse: false,
      canWrite: false,
      canSave: false,
      canRetry: true,
    });
    expect(machinePathAccess(single, "/home/tester")).toEqual({
      path: "/home/tester",
      state: "denied",
      reason: "outside-view",
      canBrowse: false,
      canWrite: false,
      canSave: false,
      canRetry: true,
    });
    expect(machinePathAccess(host, "/proc/self")).toMatchObject({
      path: "/proc/self",
      state: "read-only",
      reason: "read-only",
      canBrowse: true,
      canWrite: false,
      canSave: false,
      canRetry: false,
    });
    expect(machinePathAccess(host, "/srv/app", { readOnly: true })).toMatchObject({
      state: "read-only",
      canBrowse: true,
      canWrite: false,
      canSave: false,
      canRetry: true,
    });
    expect(machinePathAccess(host, "/srv/app")).toEqual({
      path: "/srv/app",
      state: "accessible",
      canBrowse: true,
      canWrite: true,
      canSave: true,
      canRetry: false,
    });
    expect(machinePathAccess(host, "relative")).toMatchObject({
      state: "denied",
      reason: "invalid-path",
      canRetry: false,
    });
    expect(machinePathAccess(info({ platform: "win32", reason: "windows_unsupported" }), "/srv")).toMatchObject({
      state: "denied",
      reason: "unsupported",
      canRetry: false,
    });
  });
});

describe("Replace dry-run preview and confirmation state machine", () => {
  it("validates safe relative file paths only", () => {
    expect(normalizeReplaceFilePath("src/a.ts")).toBe("src/a.ts");
    for (const invalid of ["", "/src/a.ts", "../a.ts", "src/../a.ts", "src//a.ts", "./a.ts", "src\\a.ts", "C:/a.ts", "src/\0a.ts"]) {
      expect(normalizeReplaceFilePath(invalid)).toBeUndefined();
    }
  });

  it("keys drafts independent of line order/duplicates and invalidates on any real input change", () => {
    const a = draft();
    const b = draft({ cwd: "/srv/app/", files: [{ path: "src/a.ts", lines: [1, 3] }] });
    expect(replaceDraftKey(a)).toBe(replaceDraftKey(b));
    expect(replaceDraftKey(a)).not.toBe(replaceDraftKey(draft({ query: "other" })));
    expect(replaceDraftKey(a)).not.toBe(replaceDraftKey(draft({ files: [{ path: "src/a.ts", lines: [1] }] })));
  });

  it("goes dry-run -> preview-ready -> confirm -> applying -> applied and carries mtime/size only on apply", () => {
    const host = info();
    let state = createReplaceState(draft());
    expect(state.phase).toBe("editing");

    const started = startReplacePreview(state, host);
    expect(started.state.phase).toBe("previewing");
    expect(started.effect).toEqual({
      type: "preview",
      key: state.key,
      request: {
        type: "machine.replace",
        cwd: "/srv/app",
        query: "foo",
        replace: "bar",
        regex: false,
        dryRun: true,
        files: [{ path: "src/a.ts", lines: [1, 3] }],
      },
    });
    state = started.state;

    const ready = completeReplacePreview(state, state.key, dryRunResult(), host);
    expect(ready.phase).toBe("preview-ready");
    expect(ready.preview?.applyFiles).toEqual([
      { path: "src/a.ts", lines: [1, 3], mtime: 100, size: 20 },
    ]);
    expect(canConfirmReplace(ready, host)).toBe(true);
    expect(replaceApplyRequest(ready, host)).toEqual({
      type: "machine.replace",
      cwd: "/srv/app",
      query: "foo",
      replace: "bar",
      regex: false,
      dryRun: false,
      files: [{ path: "src/a.ts", lines: [1, 3], mtime: 100, size: 20 }],
    });

    const confirmed = confirmReplace(ready, host);
    expect(confirmed.state.phase).toBe("applying");
    expect(confirmed.effect).toEqual({
      type: "apply",
      key: ready.key,
      request: {
        type: "machine.replace",
        cwd: "/srv/app",
        query: "foo",
        replace: "bar",
        regex: false,
        dryRun: false,
        files: [{ path: "src/a.ts", lines: [1, 3], mtime: 100, size: 20 }],
      },
    });
    expect(confirmReplace(confirmed.state, host)).toEqual({ state: confirmed.state });

    const appliedResult: FsReplaceResult = {
      files: [],
      changedFiles: 1,
      changedLines: 2,
      undoId: "undo-1",
    };
    const applied = completeReplaceApply(confirmed.state, ready.key, appliedResult);
    expect(applied).toMatchObject({ phase: "applied", applyResult: appliedResult });
    expect(completeReplaceApply(applied, ready.key, appliedResult)).toBe(applied);
  });

  it("ignores stale preview/apply/failure responses and invalidates a preview when the draft changes", () => {
    const host = info();
    let previewing = startReplacePreview(createReplaceState(draft()), host).state;
    const oldKey = previewing.key;
    expect(completeReplacePreview(previewing, "other-key", dryRunResult(), host)).toBe(previewing);

    const ready = completeReplacePreview(previewing, oldKey, dryRunResult(), host);
    const changed = updateReplaceDraft(ready, draft({ query: "other" }));
    expect(changed.phase).toBe("editing");
    expect(changed.preview).toBeUndefined();
    expect(changed.key).not.toBe(oldKey);
    expect(canConfirmReplace(changed, host)).toBe(false);

    const sameKeyDraft = draft({ files: [{ path: "src/a.ts", lines: [1, 3] }] });
    expect(updateReplaceDraft(ready, sameKeyDraft)).toBe(ready);

    const repreviewing = startReplacePreview(changed, host).state;
    expect(completeReplacePreview(repreviewing, oldKey, dryRunResult(), host).phase).toBe("previewing");

    const confirmed = confirmReplace(ready, host);
    expect(updateReplaceDraft(confirmed.state, draft({ query: "other" }))).toBe(confirmed.state);
    expect(completeReplaceApply(confirmed.state, "other-key", dryRunResult())).toBe(confirmed.state);
    expect(failReplace(ready, "late", "other-key")).toBe(ready);
    expect(failReplace(ready, "boom")).toMatchObject({ phase: "error", error: "boom" });
    expect(cancelReplacePreview(ready)).toMatchObject({ phase: "editing" });
    expect(cancelReplacePreview(confirmed.state)).toBe(confirmed.state);
    expect(failReplace(completeReplaceApply(confirmed.state, ready.key, dryRunResult()), "late")).toMatchObject({
      phase: "applied",
    });
  });

  it("treats a preview missing mtime/size or selecting only skipped lines as non-confirmable", () => {
    const host = info();
    const previewing = startReplacePreview(createReplaceState(draft()), host).state;

    const incomplete = completeReplacePreview(
      previewing,
      previewing.key,
      dryRunResult({
        files: [{ path: "src/a.ts", lines: [{ n: 1, after: "bar two" }] }],
      }),
      host,
    );
    expect(incomplete).toMatchObject({ phase: "error", error: "incomplete-preview", preview: undefined });

    const skippedOnly = completeReplacePreview(
      previewing,
      previewing.key,
      dryRunResult({ files: [{ path: "src/a.ts", skipped: "changed" }] }),
      host,
    );
    expect(skippedOnly.phase).toBe("preview-ready");
    expect(skippedOnly.preview?.applyFiles).toEqual([]);
    expect(canConfirmReplace(skippedOnly, host)).toBe(false);
    expect(confirmReplace(skippedOnly, host).effect).toBeUndefined();
  });

  it("blocks preview and confirmation at / before touching daemon state", () => {
    const host = info();
    const state = createReplaceState(draft({ cwd: "/" }));
    const transition = startReplacePreview(state, host);
    expect(transition.state).toMatchObject({ phase: "error", error: "search-at-root-disabled" });
    expect(transition.effect).toBeUndefined();
  });

  it("explicit draft edits during previewing invalidate its key so stale preview callbacks are ignored", () => {
    const host = info();
    const previewing = startReplacePreview(createReplaceState(draft()), host).state;
    const oldKey = previewing.key;
    const edited = updateReplaceDraft(previewing, draft({ replace: "other" }));
    expect(edited.phase).toBe("editing");
    expect(edited.key).not.toBe(oldKey);
    expect(completeReplacePreview(edited, oldKey, dryRunResult(), host)).toBe(edited);
    expect(failReplace(edited, { code: "conflict", message: "changed" }, oldKey)).toBe(edited);

    const repreviewing = startReplacePreview(edited, host).state;
    const failed = failReplace(repreviewing, { code: "conflict", message: "changed" }, repreviewing.key);
    expect(failed).toMatchObject({ phase: "error", error: { code: "conflict", message: "changed" } });
  });

  it("records undo failures only for the current state and clears them explicitly", () => {
    const host = info();
    const initial = createReplaceState(draft());
    const ready = completeReplacePreview(startReplacePreview(initial, host).state, initial.key, dryRunResult(), host);
    const applied = completeReplaceApply(confirmReplace(ready, host).state, ready.key, { files: [], changedFiles: 1, changedLines: 1, undoId: "u" });
    const failed = failReplaceUndo(applied, { code: "conflict", message: "gone" }, applied.key);
    expect(failed.phase).toBe("applied");
    expect(failed.undoError).toEqual({ code: "conflict", message: "gone" });
    expect(failReplaceUndo(applied, "late", "other-key")).toBe(applied);
    expect(clearReplaceUndoError(failed).undoError).toBeUndefined();
    expect(clearReplaceUndoError(applied)).toBe(applied);
  });
});

describe("Filesystem and multi-Side editor tab labels", () => {
  it("suffixes only cross-Side filename collisions in editor tab labels", () => {
    const labels = editorTabLabels([
      { key: "readme-local", side: "local", path: "/srv/a/README.md" },
      { key: "readme-remote", side: "ssh:prod", path: "/opt/b/README.md" },
      { key: "notes", side: "local", path: "/srv/a/notes.txt" },
      { key: "unique", side: "ssh:prod", path: "/opt/b/unique.ts" },
    ]);
    expect(labels).toEqual([
      {
        key: "readme-local",
        side: "local",
        path: "/srv/a/README.md",
        title: "README.md · local",
        tooltip: "/srv/a/README.md · local",
        suffixed: true,
      },
      {
        key: "readme-remote",
        side: "ssh:prod",
        path: "/opt/b/README.md",
        title: "README.md · ssh:prod",
        tooltip: "/opt/b/README.md · ssh:prod",
        suffixed: true,
      },
      {
        key: "notes",
        side: "local",
        path: "/srv/a/notes.txt",
        title: "notes.txt",
        tooltip: "/srv/a/notes.txt · local",
        suffixed: false,
      },
      {
        key: "unique",
        side: "ssh:prod",
        path: "/opt/b/unique.ts",
        title: "unique.ts",
        tooltip: "/opt/b/unique.ts · ssh:prod",
        suffixed: false,
      },
    ]);
  });

  it("suffixes same normalized paths across Sides and does not suffix same-Side only basename collisions", () => {
    const samePath = editorTabLabels([
      { key: "a", side: "local", path: "/srv/a/./x.ts" },
      { key: "b", side: "remote", path: "/srv/a/x.ts" },
    ]);
    expect(samePath.map((label) => [label.path, label.title, label.suffixed])).toEqual([
      ["/srv/a/x.ts", "x.ts · local", true],
      ["/srv/a/x.ts", "x.ts · remote", true],
    ]);

    const sameSide = editorTabLabels([
      { key: "a", side: "local", path: "/srv/a/x.ts" },
      { key: "b", side: "local", path: "/srv/b/x.ts" },
    ]);
    expect(sameSide.map((label) => [label.title, label.suffixed])).toEqual([
      ["x.ts", false],
      ["x.ts", false],
    ]);
  });
});
