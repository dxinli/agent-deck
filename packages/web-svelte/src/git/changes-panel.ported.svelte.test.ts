// @module-tag user-visible
// Ported from packages/web/src/changes-panel.test.tsx by scripts/codemods/react-test-to-svelte.ts.
import { WithContext, act, constant, createElement, createRoot, h, settle, squash } from "@/lib/test-root.svelte.ts";
import type { GitDiff, GitOperation, GitStatus } from "@agent-deck/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSelect as openSelectTrigger, pickItem } from "@/chrome/settings-test-utils.svelte.ts";
import PaneTabs from "@/shell/pane-tabs.svelte";
import ChangesPanel from "./changes-panel.svelte";
import { askPanel } from "@web/panel-ask.ts";
import { changesFocus, resetChangesFocusForTests } from "@web/changes-focus.ts";
import { getRepoChoice, setRepoChoice } from "@web/repo-choice.ts";
import type { connect } from "@web/client.ts";
import { loadDiffMode, saveDiffMode, sessionDiffChoice } from "@web/diff-mode.ts";
import { forgetRemoteOps, runRemoteOp } from "@web/git-remote-ops.ts";
import { resetPageForTests, setRecommendationHost } from "@web/recommendations.ts";

// The diff library renders in a worker; the stub keeps the last options so a test can see them and finish the render.
const diff = vi.hoisted(() => ({ options: undefined as undefined | { enableLineSelection?: boolean; onLineSelected?: (r: unknown) => void; theme?: { light: string; dark: string }; disableFileHeader?: boolean; onPostRender?: (...a: unknown[]) => void }, onFiles: undefined as undefined | ((p: never) => void) }));
const pierreShadow = vi.hoisted(() => (host: HTMLElement | null) => {
  if (!host || host.shadowRoot?.querySelector("[data-selected-line]")) return;
  const line = document.createElement("div");
  line.setAttribute("data-selected-line", "");
  line.getBoundingClientRect = () => new DOMRect(10, 100, 200, 16);
  (host.shadowRoot ?? host.attachShadow({ mode: "open" })).append(line);
});
vi.mock("@pierre/diffs", async (original) => {
  const real = await original<typeof import("@pierre/diffs")>();
  type Parsed = { deletionLines: string[]; additionLines: string[] };
  // The library's FileDiff class: keeps the last options and the two sides; the library's marked line inside its shadow root is always there, at a fixed place.
  class FileDiff {
    constructor(options: typeof diff.options) {
      diff.options = options;
    }
    private sides(fileDiff: Parsed) {
      diff.onFiles?.({ oldFile: { contents: fileDiff.deletionLines.join("") }, newFile: { contents: fileDiff.additionLines.join("") } } as never);
    }
    hydrate(p: { fileDiff: Parsed; fileContainer: HTMLElement }) {
      pierreShadow(p.fileContainer);
      this.sides(p.fileDiff);
    }
    setOptions(options: typeof diff.options) {
      diff.options = options;
    }
    render(p: { fileDiff: Parsed }) {
      this.sides(p.fileDiff);
    }
    cleanUp() {}
    getAnnotationSlotName(a: { side: string; lineNumber: number }) {
      return `annotation-${a.side}-${a.lineNumber}`;
    }
  }
  return { ...real, FileDiff };
});

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never;
// Viewport below md when true.
let narrow = false;
window.matchMedia = ((query: string) => ({
  // Live like a real MediaQueryList: the hook keeps one.
  get matches() {
    return narrow && query.includes("48rem");
  },
  media: query,
  addEventListener() {},
  removeEventListener() {},
})) as never;

const el = document.createElement("div");
document.body.append(el);
const root = createRoot(el);
// Most tests here read the session changes; the app default is Uncommitted.
beforeEach(() => (saveDiffMode("session"), forgetRemoteOps()));
afterEach(() => {
  act(() => root.render(null));
  narrow = false;
  resetChangesFocusForTests();
  localStorage.clear();
  sessionDiffChoice.clear();
});

/** `git`: git.status (default: not a repository), git.diff (a reply or an error), git.fileAt by "hash:path". */
type FakeGit = { operation?: GitOperation; status?: GitStatus | null; diff?: GitDiff | Error; diffs?: Record<string, GitDiff | Error>; statuses?: Record<string, GitStatus | null>; statusDefer?: (cwd: string) => Promise<void> | undefined; defer?: (cwd: string) => Promise<void> | undefined; at?: Record<string, string>; media?: (m: { path: string; hash?: string; cwd?: string }) => unknown };
function fakeClient(files: Record<string, string>, git: FakeGit = {}) {
  const request = vi.fn(async (m: { type: string; path: string; hash?: string; cwd?: string }) => {
    if (m.type === "fs.media") {
      const r = git.media?.(m);
      if (r instanceof Error) throw r;
      return r ?? { url: `/media/${m.hash ? "old" : "new"}/${m.path}`, mime: "image/png", size: 2048, mtime: 1 };
    }
    if (m.type === "git.status") {
      await git.statusDefer?.(m.cwd!);
      return { status: (git.statuses && m.cwd! in git.statuses ? git.statuses[m.cwd!] : git.status) ?? null };
    }
    if (m.type === "git.rollbackPreview") return { preview: { files: (m as unknown as { paths: string[] }).paths.map((path) => ({ path, kind: "M" })), token: "tok" } };
    if (m.type === "git.rollback" || m.type === "git.rollbackHunk") return { rolledBack: { output: "" } };
    if (m.type === "git.operation") return { operation: git.operation ?? null };
    if (m.type === "git.continue" || m.type === "git.abort") return { written: { output: "", refs: "s3" } };
    if (m.type === "git.commitFiles") return { committed: { hash: "abcdef1234567", output: "", refs: "s2" } };
    if (m.type === "git.log") return { log: { commits: [], more: false, branches: ["refs/heads/main", "refs/heads/dev"] } };
    if (m.type === "git.diff") {
      await git.defer?.(m.cwd!);
      const d = git.diffs?.[m.cwd!] ?? git.diff;
      if (d instanceof Error) throw d;
      return { diff: d ?? null };
    }
    if (m.type === "git.fileAt") {
      const k = `${m.hash}:${m.path}`;
      if (git.at && k in git.at) return { content: git.at[k] };
      throw Object.assign(new Error(`No such file at that commit: ${m.path}`), { code: "not_found" });
    }
    if (m.path in files) return { content: files[m.path], mtime: 1 };
    // What the daemon replies for a missing file inside a root (server.test.ts "fs.read of a deleted file…").
    throw Object.assign(new Error(`no such file: ${m.path}`), { code: "not_found" });
  });
  const listeners = new Set<(m: { path: string }) => void>();
  const onFsChanged = (l: (m: { path: string }) => void) => (listeners.add(l), () => void listeners.delete(l));
  const changed = (path: string) => listeners.forEach((l) => l({ path }));
  return Object.assign({ request, onFsChanged } as unknown as ReturnType<typeof connect>, { changed, calls: request });
}

import { type OpenExternal } from "@web/open-external-menu.ts";
import { OpenExternalContext } from "@/lib/context.ts";
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
// Each row by its accessible name: kind, path relative to cwd, stats.
const rows = () => [...el.querySelectorAll("[data-testid=changed-file]")].map((b) => b.getAttribute("aria-label"));

it("below md: an accordion of the files (icon, folder/name, kind, stats), each diff unified under its row; Expand all / Collapse all; no filter, no ←/→", async () => {
  saveDiffMode("uncommitted");
  narrow = true;
  localStorage.setItem("agent-deck.diffStyle", "split");
  const git = { status: REPO, diff: D([{ status: "M", path: "README.md", added: 1, removed: 1 }, { status: "A", path: "src/u.js", added: 1, removed: 0 }]), at: { [`${BASE}:README.md`]: "a = 1\n" } };
  const client = fakeClient({ "/p/src/u.js": "n\n", "/p/README.md": "a = 2\n" }, git);
  root.render(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {} }); await settle();
  await flush();
  const buttons = () => [...el.querySelectorAll<HTMLButtonElement>("[data-testid=changed-file]")];
  expect(buttons().map((b) => squash(b.textContent))).toEqual(["README.md+1-1", "src/u.jsAdded+1-0"]);
  expect(buttons().map((b) => b.querySelector("svg[data-icon]")?.getAttribute("data-icon"))).toEqual(["Readme", "Javascript"]);
  expect(el.querySelector("[data-testid=file-diff]")).toBeNull();
  expect(el.querySelector("[data-testid=changes-filter]")).toBeNull();
  expect(el.querySelector("button[aria-label='Next file']")).toBeNull();
  expect(el.querySelector("[data-testid=diff-split]")).toBeNull();
  const key = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
  document.body.dispatchEvent(key); await settle();
  expect(key.defaultPrevented).toBe(false);

  buttons()[1]!.click(); await settle();
  expect(buttons().map((b) => b.getAttribute("aria-expanded"))).toEqual(["false", "true"]);
  expect(el.querySelectorAll("[data-testid=file-diff]")).toHaveLength(1);
  expect(el.querySelector("[data-testid=file-diff]")!.getAttribute("data-diff-style")).toBe("unified");
  const all = () => el.querySelector<HTMLButtonElement>("[data-testid=expand-all]")!;
  expect(all().textContent!.trim()).toBe("Expand all");
  all().click(); await settle();
  expect(el.querySelectorAll("[data-testid=file-diff]")).toHaveLength(2);
  expect(all().textContent!.trim()).toBe("Collapse all");
  all().click(); await settle();
  expect(el.querySelectorAll("[data-testid=file-diff]")).toHaveLength(0);
  expect(el.querySelector("[data-testid=changes-actions]")!.className).toContain("max-md:gap-2");
});

it("wide: a folder tree like OpenCode's review sidebar (folders first, file-type icons; A/D, M only in the diff header); a folder collapses", async () => {
  saveDiffMode("branch");
  const git = {
    status: REPO,
    diff: D([{ status: "M", path: "README.md", added: 1, removed: 1 }, { status: "M", path: "src/lib/b.ts", added: 1, removed: 1 }, { status: "M", path: "src/a.ts", added: 1, removed: 1 }]),
    at: { [`${BASE}:README.md`]: "r = 1\n", [`${BASE}:src/lib/b.ts`]: "b = 1\n", [`${BASE}:src/a.ts`]: "a = 1\n" },
  };
  const client = fakeClient({ "/p/src/a.ts": "a = 2\n", "/p/src/lib/b.ts": "b = 2\n", "/p/README.md": "r = 2\n" }, git);
  root.render(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {} }); await settle();
  await flush();
  const tree = () => [...el.querySelectorAll("ul[aria-label='Changed files'] button")].map((b) => `${b.getAttribute("style")}|${squash(b.textContent)}`);
  expect(tree()).toEqual(["padding-left: 8px;|src", "padding-left: 24px;|lib", "padding-left: 40px;|b.ts", "padding-left: 24px;|a.ts", "padding-left: 8px;|README.md"]);
  expect([...el.querySelectorAll("[data-testid=changed-file] svg[data-icon]")].map((i) => i.getAttribute("data-icon"))).toEqual(["Typescript", "Typescript", "Readme"]);
  // The first file in the tree is selected; ← / → follow the tree order.
  expect(el.querySelector("[data-testid=file-diff-header]")!.textContent).toContain("src/lib/b.ts");
  el.querySelector<HTMLButtonElement>("[data-testid=changed-folder]")!.click(); await settle();
  expect(tree()).toEqual(["padding-left: 8px;|src", "padding-left: 8px;|README.md"]);
  expect(el.querySelector("[data-testid=changed-folder]")!.getAttribute("aria-expanded")).toBe("false");
});

it.each([
  {
    name: "wide list view",
    narrow: false,
    files: { "C:\\p\\a\\b\\c\\x.ts": "x = 2\n", "C:\\p\\a\\b\\c\\d\\y.ts": "y = 2\n", "C:\\p\\z.md": "z = 2\n" },
    selector: "ul[aria-label='Changed files'] button",
    expected: ["a/b/c/d/y.ts", "a/b/c/x.ts", "z.md"],
  },
  {
    name: "below md accordion",
    narrow: true,
    files: { "C:\\p\\a\\b\\c\\x.ts": "x = 2\n" },
    selector: "[data-testid=changed-file]",
    expected: ["a/b/c/x.ts+1-1"],
  },
])("$name: a Windows project joins every directory with / (no mixed separators)", async ({ narrow: isNarrow, files, selector, expected }) => {
  if (isNarrow) narrow = true;
  else localStorage.setItem("agent-deck.changesListView", "list");
  saveDiffMode("uncommitted");
  const diffFiles = Object.keys(files).map((path) => ({ status: "M" as const, path: path.slice(5).replace(/\\/g, "/"), added: 1, removed: 1 }));
  const git = { status: REPO, diff: D(diffFiles), at: Object.fromEntries(diffFiles.map((f) => [`${BASE}:${f.path}`, "old\n"])) };
  const client = fakeClient(files as Record<string, string>, git);
  root.render(ChangesPanel, { client: client, cwd: "C:\\p", onOpen: () => {} }); await settle();
  await flush();
  expect([...el.querySelectorAll(selector)].map((b) => squash(b.textContent))).toEqual(expected);
});

it("leaves ← / → alone while the file list is not on screen (side panel closed, new-session tab: display none)", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 1 }, { status: "M", path: "b.ts", added: 1, removed: 1 }]), at: { [`${BASE}:a.ts`]: "a = 1\n", [`${BASE}:b.ts`]: "b = 1\n" } };
  const client = fakeClient({ "/p/a.ts": "a = 2\n", "/p/b.ts": "b = 2\n" }, git);
  root.render(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {} }); await settle();
  await flush();
  // jsdom has no layout: stub what a browser answers for an element under display: none.
  const visible = vi.fn(() => false);
  Object.defineProperty(HTMLElement.prototype, "checkVisibility", { value: visible, configurable: true });
  const key = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
  document.body.dispatchEvent(key); await settle();
  expect(key.defaultPrevented).toBe(false);
  expect(el.querySelector("[data-testid=file-diff-header]")!.textContent).toContain("a.ts");
  visible.mockReturnValue(true);
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); await settle();
  expect(el.querySelector("[data-testid=file-diff-header]")!.textContent).toContain("b.ts");
  delete (HTMLElement.prototype as { checkVisibility?: unknown }).checkVisibility;
});

it("the header total is left out when no file has stats (one deleted file whose before side failed)", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "D", path: "gone.ts" }]) };
  root.render(ChangesPanel, { client: fakeClient({}, git), cwd: "/p", onOpen: () => {} }); await settle();
  await flush();
  expect(squash(el.querySelector("[data-testid=changes-panel] > div")!.textContent)).toMatch(/1file1\/1/);
  expect(el.querySelectorAll("[data-testid=change-stats]")).toHaveLength(0);
});

it("the git pane tab has the fixed name without the changed file count", async () => {
  root.render(PaneTabs, { panes: ["git", "files"], value: "files", onChange: () => {}, changes: 3 }); await settle();
  expect(squash(el.querySelector("[data-testid=pane-git]")!.textContent)).toBe("git");
  expect(squash(el.querySelector("[data-testid=pane-files]")!.textContent)).toBe("files");
  root.render(PaneTabs, { panes: ["git", "files"], value: "files", onChange: () => {}, changes: 0 }); await settle();
  expect(squash(el.querySelector("[data-testid=pane-git]")!.textContent)).toBe("git");
});

it("PaneTabs has no unified refresh button; each pane keeps its own refresh", async () => {
  const onChange = vi.fn();
  root.render(PaneTabs, { panes: ["git", "files", "terminal"], value: "files", onChange, changes: 0 }); await settle();
  expect(el.querySelector("[data-testid=pane-tabs-refresh]")).toBeNull();
  expect(el.querySelector('[aria-label="Refresh"]')).toBeNull();
  expect([...el.querySelectorAll<HTMLElement>("[role=tab]")].map((t) => t.dataset.testid)).toEqual(["pane-git", "pane-files", "pane-terminal"]);
});

it("GH-512 PaneTabs overflows into the more menu at phone width; the selected tab stays", { tags: ["regression"] }, async () => {
  const RO = globalThis.ResizeObserver;
  const ow = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
  const cw = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth");
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never;
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 60 });
  Object.defineProperty(Element.prototype, "clientWidth", { configurable: true, get: () => 358 });
  try {
    const onChange = vi.fn();
    root.render(PaneTabs, { panes: ["files", "git", "work", "terminal", "databases", "addon:example:stats"], value: "work", onChange: onChange }); await settle();
    const tabs = [...el.querySelectorAll<HTMLElement>("[role=tab]")].map((t) => t.dataset.testid);
    expect(tabs).toContain("pane-work");
    expect(tabs.length).toBeLessThan(6);
    el.querySelector<HTMLElement>("[data-testid=pane-overflow]")!.click(); await settle();
    const hidden = document.querySelector<HTMLElement>('[role=menuitem][data-testid^="pane-"]')!;
    const id = hidden.dataset.testid!.replace(/^pane-/, "");
    hidden.click(); await settle();
    expect(onChange).toHaveBeenCalledWith(id);
  } finally {
    globalThis.ResizeObserver = RO;
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", ow!);
    Object.defineProperty(Element.prototype, "clientWidth", cw!);
  }
});

it("each file has one header: path relative to cwd, +N -N, Open in editor; the library's own file header is off", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "src/a.ts", added: 1, removed: 1 }]), at: { [`${BASE}:src/a.ts`]: "a = 1\nb\n" } };
  const client = fakeClient({ "/p/src/a.ts": "a = 2\nb\n" }, git);
  root.render(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {} }); await settle();
  await flush();
  const header = el.querySelector("[data-testid=file-diff-header]")!;
  expect(squash(header.textContent)).toBe("Msrc/a.ts+1-1Openineditor");
  expect(diff.options!.disableFileHeader).toBe(true);
});

it("shows Loading until the first diff is drawn", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 1 }]), at: { [`${BASE}:a.ts`]: "a = 1\n" } };
  const client = fakeClient({ "/p/a.ts": "a = 2\n" }, git);
  root.render(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {} }); await settle();
  expect(el.querySelector("[data-testid=diff-loading]")).not.toBeNull(); // file not read yet
  await flush();
  expect(el.querySelector("[data-testid=diff-loading]")).not.toBeNull(); // read, highlighter still loading
  await diff.options!.onPostRender!(document.createElement("div"), {}, "mount"); await settle();
  expect(el.querySelector("[data-testid=diff-loading]")).toBeNull();
});

it("badges each file A (created), D (deleted) or M, like OpenCode's file list", async () => {
  saveDiffMode("uncommitted");
  const git = {
    status: REPO,
    diff: D([{ status: "M", path: "a.ts", added: 1, removed: 1 }, { status: "D", path: "gone.ts", added: 0, removed: 1 }, { status: "A", path: "new.ts", added: 1, removed: 0 }]),
    at: { [`${BASE}:a.ts`]: "a = 1\n", [`${BASE}:gone.ts`]: "x\n" },
  };
  const client = fakeClient({ "/p/new.ts": "n\n", "/p/a.ts": "a = 2\n" }, git);
  root.render(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {} }); await settle();
  await flush();
  expect(rows()).toEqual(["Modified a.ts, +1 -1", "Deleted gone.ts, +0 -1", "Added new.ts, +1 -0"]);
  // The tree marks A and D; the M of the selected file is in its diff header.
  expect([...el.querySelectorAll("[data-testid=changed-file] [data-testid=change-badge]")].map((b) => b.getAttribute("title"))).toEqual(["Deleted", "Added"]);
});

it("filters the file list by path, like OpenCode's Filter files", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "src/a.ts", added: 1, removed: 1 }, { status: "M", path: "b.ts", added: 1, removed: 1 }]), at: { [`${BASE}:src/a.ts`]: "a = 1\n", [`${BASE}:b.ts`]: "x = 1\n" } };
  const client = fakeClient({ "/p/src/a.ts": "a = 2\n", "/p/b.ts": "x = 9\n" }, git);
  root.render(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {} }); await settle();
  await flush();
  await act(async () => {
    el.querySelector<HTMLElement>("[data-testid='changes-filter-toggle']")!.click();
  });
  const input = el.querySelector<HTMLInputElement>("input[data-testid='changes-filter']")!;
  const type = (v: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await type("SRC");
  expect(rows()).toEqual(["Modified src/a.ts, +1 -1"]);
  await type("zzz");
  expect(rows()).toEqual([]);
  expect(el.textContent).toContain("No files match");
});

it("reports the listed file count to the pane tab; hidden it renders nothing and leaves the arrow keys alone", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 1 }, { status: "M", path: "b.ts", added: 1, removed: 1 }]), at: { [`${BASE}:a.ts`]: "a = 1\n", [`${BASE}:b.ts`]: "b = 1\n" } };
  const client = fakeClient({ "/p/a.ts": "a = 2\n", "/p/b.ts": "b = 2\n" }, git);
  const onCount = vi.fn();
  root.render(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {}, onCount: onCount }); await settle();
  await flush();
  expect(onCount).toHaveBeenLastCalledWith(2);
  root.render(null); await settle();
  root.render(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {}, hidden: true }); await settle();
  expect(el.querySelector("[data-testid=changes-panel]")).toBeNull();
  const key = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
  document.body.dispatchEvent(key); await settle();
  expect(key.defaultPrevented).toBe(false);
});

it("a changed file that is binary, too large or not UTF-8 shows its state, not a raw error", async () => {
  saveDiffMode("uncommitted");
  const states: Record<string, [string, number]> = { "/p/a.png": ["binary", 2048], "/p/big.log": ["too_large", 5 * 1024 ** 2], "/p/u16.txt": ["not_utf8", 10] };
  const git = { status: REPO, diff: D([{ status: "M", path: "a.png", added: 1, removed: 1 }, { status: "M", path: "big.log", added: 1, removed: 1 }, { status: "M", path: "u16.txt", added: 1, removed: 1 }]), at: { [`${BASE}:a.png`]: "a = 1\n", [`${BASE}:big.log`]: "a = 1\n", [`${BASE}:u16.txt`]: "a = 1\n" } };
  const client = fakeClient({}, git);
  (client.request as unknown as ReturnType<typeof vi.fn>).mockImplementation((async (m: { type: string; path: string }) => {
    if (m.type === "git.status") return { status: REPO };
    if (m.type === "git.diff") return { diff: git.diff };
    if (m.type === "git.operation") return { operation: null };
    if (m.type === "git.log") return { log: { commits: [], more: false, branches: [] } };
    if (m.type === "git.fileAt") return { content: "a = 1\n" };
    const [code, size] = states[m.path]!;
    throw Object.assign(new Error(`${code} file: ${m.path}`), { code, size });
  }) as never);
  root.render(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {} }); await settle();
  await flush();
  for (const [path, text] of [["/p/a.png", "Binary file, not shown (2 KB)"], ["/p/big.log", "File too large to show (5 MB)"], ["/p/u16.txt", "File is not UTF-8 text, not shown (10 B)"]]) {
    await (el.querySelector<HTMLButtonElement>(`[data-testid=changed-file][aria-label*="${path.slice(3)}"]`)!.click(), undefined); await settle();
    expect(el.querySelector("[data-testid=file-diff]")!.textContent).toContain(text);
  }
  expect(el.textContent).not.toMatch(/too_large|not_utf8|binary file:/);
});

it("a deleted file whose before side failed shows kind D, not M", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "D", path: "binary.bin" }]) };
  const client = fakeClient({}, git);
  root.render(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {} }); await settle();
  await flush();
  expect(rows()).toEqual(["Deleted binary.bin"]);
});

it("no line stats on a row whose before or after side failed", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "old.zip" }, { status: "M", path: "new.bin" }, { status: "M", path: "binary.exe" }]) };
  const client = fakeClient({ "/p/old.zip": "now text\n", "/p/new.bin": "text\n" }, git);
  (client.request as unknown as ReturnType<typeof vi.fn>).mockImplementation((async (m: { type: string; path: string; hash?: string }) => {
    if (m.type === "git.status") return { status: REPO };
    if (m.type === "git.diff") return { diff: git.diff };
    if (m.type === "git.operation") return { operation: null };
    if (m.type === "git.log") return { log: { commits: [], more: false, branches: [] } };
    if (m.type === "git.fileAt") {
      if (m.path === "old.zip" || m.path === "binary.exe") throw Object.assign(new Error("binary file"), { code: "binary" });
      return { content: "text\n" };
    }
    if (m.path === "/p/new.bin" || m.path === "/p/binary.exe") throw Object.assign(new Error("binary file"), { code: "binary" });
    return { content: "now text\n", mtime: 1 };
  }) as never);
  root.render(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {} }); await settle();
  await flush();
  // old.zip: before failed (binary), no stats
  // new.bin: after failed (binary), no stats
  // binary.exe: both failed, no stats
  const labels = rows();
  expect(labels).toContain("Modified old.zip");
  expect(labels).toContain("Modified new.bin");
  expect(labels).toContain("Modified binary.exe");
  expect(labels.every((l) => !l!.includes("+") && !l!.includes("-"))).toBe(true);
  expect(el.querySelectorAll("[data-testid=change-stats]")).toHaveLength(0);
});

// ---- Diff modes (GH-148) ----
const BASE = "b".repeat(40);
const D = (files: GitDiff["files"], extra: Partial<GitDiff> = {}): GitDiff => ({ prefix: "", base: BASE, files, ...extra });
const REPO: GitStatus = { branch: "main", added: 0, removed: 0 };
const gitCalls = (c: { calls: ReturnType<typeof vi.fn> }, type: string) => c.calls.mock.calls.map((a) => a[0] as Record<string, unknown>).filter((m) => m.type === type);
const mode = () => el.querySelector("[data-testid=diff-mode]")!;
const openSelect = (id: string) => openSelectTrigger(el.querySelector<HTMLElement>(`[data-testid=${id}]`)!);
const optionById = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
const panel = (client: ReturnType<typeof fakeClient>, p: Record<string, unknown> = {}) => h(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {}, ...p });

it("defaults to Uncommitted; the mode select lists Session changes, Uncommitted and Against branch", async () => {
  saveDiffMode("uncommitted");
  root.render(panel(fakeClient({}, { status: REPO, diff: D([]) }))); await settle();
  await flush();
  expect(mode().textContent).toContain("Uncommitted");
  await openSelect("diff-mode");
  expect([...document.querySelectorAll("[role=option]")].map((o) => squash(o.textContent))).toEqual(["Sessionchanges", "Uncommitted", "Againstbranch"]);
  expect(optionById("diff-mode-uncommitted").hasAttribute("data-disabled")).toBe(false);
});

it("outside a git repository the git modes are disabled with the reason", async () => {
  root.render(panel(fakeClient({}))); await settle();
  await flush();
  await openSelect("diff-mode");
  for (const m of ["uncommitted", "branch"]) {
    expect(optionById(`diff-mode-${m}`).hasAttribute("data-disabled")).toBe(true);
    expect(optionById(`diff-mode-${m}`).textContent).toContain("Needs a git repository");
  }
  expect(squash(optionById("diff-mode-session").textContent)).toBe("Sessionchanges");
});

it("an added file reads no before side, a deleted one no after side, a rename reads the old path and shows old to new", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "A", path: "a.ts" }, { status: "D", path: "b.ts" }, { status: "R", path: "n.ts", oldPath: "o.ts", added: 0, removed: 0 }]), at: { [`${BASE}:b.ts`]: "b\n", [`${BASE}:o.ts`]: "same\n" } };
  const client = fakeClient({ "/p/a.ts": "a\n", "/p/n.ts": "same\n" }, git);
  root.render(panel(client)); await settle();
  await flush();
  const click = async (i: number) => act(async () => (el.querySelectorAll<HTMLButtonElement>("[data-testid=changed-file]")[i]!.click(), undefined));
  await click(1);
  await flush();
  await click(2);
  await flush();
  const at = gitCalls(client, "git.fileAt").map((m) => m.path);
  expect(at).toEqual(["b.ts", "o.ts"]);
  const reads = client.calls.mock.calls.map((a) => a[0] as { type: string; path?: string }).filter((m) => m.type === "fs.read").map((m) => m.path);
  expect(reads).not.toContain("/p/b.ts");
  expect(reads).toContain("/p/a.ts");
  expect(el.querySelector("[data-testid=file-diff-header]")!.textContent).toContain("o.ts → n.ts");
  expect(el.textContent).toContain("Renamed without changes");
});

it("Against branch asks git.diff with base branch, shows the ref, and a picked branch re-requests with it", async () => {
  saveDiffMode("branch");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 0 }], { ref: "refs/heads/main", branches: ["refs/heads/main", "refs/heads/dev", "refs/remotes/origin/main"] }), at: { [`${BASE}:a.ts`]: "a\n" } };
  const client = fakeClient({ "/p/a.ts": "a\nb\n" }, git);
  root.render(panel(client)); await settle();
  await flush();
  expect(gitCalls(client, "git.diff")[0]).toEqual({ type: "git.diff", cwd: "/p", base: "branch" });
  expect(el.querySelector("[data-testid=diff-branch]")!.textContent).toContain("main");
  await openSelect("diff-branch");
  expect([...document.querySelectorAll("[role=option]")].map((o) => squash(o.textContent))).toEqual(["main", "dev", "origin/main"]);
  await pickItem(optionById("diff-branch-refs/heads/dev"));
  await flush();
  expect(gitCalls(client, "git.diff").at(-1)).toEqual({ type: "git.diff", cwd: "/p", base: "branch", ref: "refs/heads/dev" });
});

it("a git.diff error is shown (role=alert) with the header kept, and the toolbar Refresh retries", async () => {
  saveDiffMode("uncommitted");
  const client = fakeClient({}, { status: REPO, diff: Object.assign(new Error("fatal: bad object"), { code: "git_failed" }) });
  root.render(panel(client)); await settle();
  await flush();
  expect(el.querySelector("[role=alert]")!.textContent).toBe("fatal: bad object");
  expect(mode()).not.toBeNull();
  expect(el.querySelector("button[aria-label='Reload from disk']")).toBeNull();
  el.querySelector<HTMLButtonElement>("[data-testid=changes-refresh]")!.click(); await settle();
  await flush();
  expect(gitCalls(client, "git.diff")).toHaveLength(2);
  // Refresh must not join a daemon read that started before it (GH-1114); the first read is not fresh.
  expect(gitCalls(client, "git.diff").map((c) => (c as { fresh?: boolean }).fresh)).toEqual([undefined, true]);
});

it("git empty states keep the header", async () => {
  saveDiffMode("uncommitted");
  root.render(panel(fakeClient({}, { status: REPO, diff: D([]) }))); await settle();
  await flush();
  expect(squash(el.querySelector("[data-testid=changes-empty]")!.textContent)).toBe("Nouncommittedchanges.");
  expect(mode().textContent).toContain("Uncommitted");
  root.render(null); await settle();
  saveDiffMode("branch");
  root.render(panel(fakeClient({}, { status: REPO, diff: D([], { ref: "refs/heads/main", branches: ["refs/heads/main"] }) }))); await settle();
  await flush();
  expect(squash(el.querySelector("[data-testid=changes-empty]")!.textContent)).toBe(squash("No changes against main."));
});

it("the per-session choice survives a remount for the same session only, and the Settings default moves the others live", async () => {
  const client = fakeClient({}, { status: REPO, diff: D([]) });
  const p = (id: string) => h(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {}, sessionId: id });
  root.render(p("s1")); await settle();
  await flush();
  await openSelect("diff-mode");
  await pickItem(optionById("diff-mode-uncommitted"));
  await flush();
  expect(squash(mode().textContent)).toContain("Uncommitted");
  root.render(null); await settle();
  root.render(p("s1")); await settle();
  await flush();
  expect(mode().textContent).toContain("Uncommitted");
  root.render(null); await settle(); // key={id}: another session remounts
  root.render(p("s2")); await settle();
  await flush();
  expect(mode().textContent).toContain("Session changes");
  await saveDiffMode("branch"); await settle();
  await flush();
  expect(mode().textContent).toContain("Against branch");
  root.render(null); await settle();
  root.render(p("s1")); await settle();
  await flush();
  expect(mode().textContent).toContain("Uncommitted");
});

it("re-requests git.diff on fs.changed of a loaded file; reports the count", async () => {
  saveDiffMode("uncommitted");
  const client = fakeClient({ "/p/a.ts": "a\n" }, { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 0 }]), at: { [`${BASE}:a.ts`]: "" } });
  const onCount = vi.fn();
  root.render(panel(client, { onCount })); await settle();
  await flush();
  expect(gitCalls(client, "git.diff")).toHaveLength(1);
  expect(onCount).toHaveBeenLastCalledWith(1);
  client.changed("/p/other.ts");
  await flush();
  expect(gitCalls(client, "git.diff")).toHaveLength(1);
  client.changed("/p/a.ts");
  await flush();
  expect(gitCalls(client, "git.diff")).toHaveLength(2);
});

it("git modes: a CRLF file on disk against the repository's LF blob is not shown as changed line for line", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 0 }]), at: { [`${BASE}:a.ts`]: "one\ntwo\n" } };
  const client = fakeClient({ "/p/a.ts": "one\r\ntwo\r\nthree\r\n" }, git);
  let files: { oldFile: { contents: string }; newFile: { contents: string } } | undefined;
  diff.onFiles = (p) => (files = p as typeof files);
  root.render(panel(client)); await settle();
  await flush();
  expect(files!.oldFile.contents).toBe("one\ntwo\n");
  expect(files!.newFile.contents).toBe("one\ntwo\nthree\n");
});

it("below md: Against branch gives the branch picker its own full-width 44px row", async () => {
  narrow = true;
  saveDiffMode("branch");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 0 }], { ref: "refs/heads/main", branches: ["refs/heads/main"] }), at: { [`${BASE}:a.ts`]: "a\n" } };
  root.render(panel(fakeClient({ "/p/a.ts": "a\nb\n" }, git))); await settle();
  await flush();
  const b = el.querySelector("[data-testid=diff-branch]")!;
  expect(b.className).toContain("w-full");
  expect(b.className).toContain("h-11");
  expect(b.parentElement!.getAttribute("data-testid")).toBe("branch-row");
  expect(b.textContent).toContain("main");
});

it("a late git.diff reply of an older read is dropped", async () => {
  saveDiffMode("uncommitted");
  const replies: ((r: unknown) => void)[] = [];
  const client = fakeClient({ "/p/a.ts": "a\n" }, { status: REPO });
  const inner = client.calls.getMockImplementation()!;
  client.calls.mockImplementation(((m: { type: string }) => (m.type === "git.diff" ? new Promise((res) => replies.push(res)) : inner(m as never))) as never);
  root.render(panel(client)); await settle();
  await flush();
  el.querySelector<HTMLButtonElement>("[data-testid=changes-refresh]")!.click(); await settle();
  await flush();
  expect(replies).toHaveLength(2);
  await replies[1]!({ diff: D([{ status: "M", path: "new.ts", added: 1, removed: 0 }]) }); await settle();
  await replies[0]!({ diff: D([{ status: "M", path: "old.ts", added: 1, removed: 0 }]) }); await settle();
  await flush();
  expect(rows()).toHaveLength(1);
  expect(rows()[0]).toContain("new.ts");
});

it("a change that is only the line endings stays visible (LF in git, CRLF on disk, git counts lines)", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 2, removed: 2 }]), at: { [`${BASE}:a.ts`]: "one\ntwo\n" } };
  let files: { newFile: { contents: string } } | undefined;
  diff.onFiles = (p) => (files = p as typeof files);
  root.render(panel(fakeClient({ "/p/a.ts": "one\r\ntwo\r\n" }, git))); await settle();
  await flush();
  expect(files!.newFile.contents).toBe("one\r\ntwo\r\n");
});

// ---- Image changes (GH-125) ----
const imgGit = (files: GitDiff["files"], extra: Partial<FakeGit> = {}) => ({ status: REPO, diff: D(files), ...extra });
const mediaCalls = (c: { calls: ReturnType<typeof vi.fn> }) => gitCalls(c, "fs.media");
const mountImages = async (files: GitDiff["files"], extra: Partial<FakeGit> = {}) => {
  saveDiffMode("uncommitted");
  const client = fakeClient({}, imgGit(files, extra));
  root.render(panel(client)); await settle();
  await flush();
  return client;
};
const q = (id: string) => el.querySelector<HTMLElement>(`[data-testid=${id}]`);

it("Uncommitted: a modified .png shows Before and After images side by side from fs.media (base commit and disk); no git.fileAt or fs.read; no Binary notice", async () => {
  const client = await mountImages([{ status: "M", path: "img/a.png" }]);
  expect(q("image-diff")!.className).toContain("grid-cols-2");
  expect(q("image-before")!.querySelector("img")!.getAttribute("src")).toBe("/media/old/img/a.png");
  expect(q("image-after")!.querySelector("img")!.getAttribute("src")).toBe("/media/new//p/img/a.png");
  expect(mediaCalls(client)).toEqual([
    { type: "fs.media", cwd: "/p", hash: BASE, path: "img/a.png" },
    { type: "fs.media", path: "/p/img/a.png" },
  ]);
  expect(gitCalls(client, "git.fileAt")).toEqual([]);
  expect(gitCalls(client, "fs.read")).toEqual([]);
  expect(el.textContent).not.toContain("Binary file");
  expect(rows()).toEqual(["Modified img/a.png"]);
  expect(q("diff-loading")).toBeNull();
});

it("an added .png shows After only, a deleted one Before only, a renamed one asks the old path", async () => {
  const client = await mountImages([{ status: "A", path: "a.png" }, { status: "D", path: "b.png" }, { status: "R", path: "n.png", oldPath: "o.png" }]);
  const click = async (i: number) => act(async () => (el.querySelectorAll<HTMLButtonElement>("[data-testid=changed-file]")[i]!.click(), undefined));
  expect(q("image-before")).toBeNull();
  expect(q("image-after")).not.toBeNull();
  await click(1);
  await flush();
  expect(q("image-before")).not.toBeNull();
  expect(q("image-after")).toBeNull();
  await click(2);
  await flush();
  const m = mediaCalls(client);
  expect(m).toContainEqual({ type: "fs.media", cwd: "/p", hash: BASE, path: "o.png" });
  expect(m).not.toContainEqual({ type: "fs.media", path: "/p/b.png" });
  expect(m).not.toContainEqual({ type: "fs.media", cwd: "/p", hash: BASE, path: "a.png" });
});

it("pixel size and file size per pane after load", async () => {
  await mountImages([{ status: "M", path: "a.png" }]);
  const img = q("image-after")!.querySelector("img")!;
  Object.defineProperty(img, "naturalWidth", { value: 640 });
  Object.defineProperty(img, "naturalHeight", { value: 480 });
  img.dispatchEvent(new Event("load")); await settle();
  expect(q("image-after")!.querySelector("[data-testid=image-info]")!.textContent).toBe("640×480 · 2 KB");
});

it("a before side over the limit shows its notice, the after image still shows", async () => {
  await mountImages([{ status: "M", path: "a.png" }], { media: (m) => (m.hash ? Object.assign(new Error("larger than"), { code: "too_large", size: 40 << 20 }) : undefined) });
  expect(q("image-before")!.textContent).toContain("File too large to show (40 MB)");
  expect(q("image-before")!.querySelector("[role=status]")).not.toBeNull();
  expect(q("image-after")!.querySelector("img")).not.toBeNull();
});

it("an image that fails to decode shows \"Unable to load image.\" in its pane", async () => {
  await mountImages([{ status: "M", path: "a.png" }]);
  q("image-after")!.querySelector("img")!.dispatchEvent(new Event("error")); await settle();
  expect(q("image-after")!.textContent).toContain("Unable to load image.");
  expect(q("image-before")!.querySelector("img")).not.toBeNull();
});

it(".svg in a git mode keeps the text diff (git.fileAt + fs.read), no fs.media", async () => {
  saveDiffMode("uncommitted");
  const client = fakeClient({ "/p/a.svg": "<svg/>\n" }, { status: REPO, diff: D([{ status: "M", path: "a.svg", added: 1, removed: 1 }]), at: { [`${BASE}:a.svg`]: "<svg></svg>\n" } });
  root.render(panel(client)); await settle();
  await flush();
  expect(mediaCalls(client)).toEqual([]);
  expect(gitCalls(client, "git.fileAt")).toHaveLength(1);
  expect(q("image-diff")).toBeNull();
});

// ---- Popup viewer (GH-238) ----
it("←/→ do nothing while a modal dialog that does not hold the panel shows", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 1 }, { status: "M", path: "b.ts", added: 1, removed: 1 }]), at: { [`${BASE}:a.ts`]: "a = 1\n", [`${BASE}:b.ts`]: "b = 1\n" } };
  const client = fakeClient({ "/p/a.ts": "a = 2\n", "/p/b.ts": "b = 2\n" }, git);
  root.render(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {} }); await settle();
  await flush();
  const modal = document.createElement("div");
  modal.setAttribute("aria-modal", "true");
  document.body.append(modal);
  const press = () => act(async () => void document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })));
  await press();
  expect(el.querySelector("[data-testid=file-position]")!.textContent).toBe("1/2");
  modal.remove();
  await press();
  expect(el.querySelector("[data-testid=file-position]")!.textContent).toBe("2/2");
});

it("initialChoice sets the starting mode without a sessionId", async () => {
  const client = fakeClient({}, { status: REPO, diff: D([]) });
  root.render(panel(client, { initialChoice: { mode: "uncommitted" } })); await settle();
  await flush();
  expect(mode().textContent).toContain("Uncommitted");
  expect(gitCalls(client, "git.diff")[0]).toMatchObject({ base: "head" });
});

it("GH-360 reveal switches to Uncommitted and selects the file (narrow: opens it); a repeated seq selects again", async () => {
  saveDiffMode("session");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 0 }, { status: "M", path: "src/b.ts", added: 1, removed: 0 }]), at: { [`${BASE}:a.ts`]: "a\n", [`${BASE}:src/b.ts`]: "b\n" } };
  const client = fakeClient({ "/p/a.ts": "a\nx\n", "/p/src/b.ts": "b\ny\n" }, git);
  root.render(panel(client)); await settle();
  await flush();
  expect(gitCalls(client, "git.diff")).toHaveLength(0);
  root.render(panel(client, { reveal: { path: "/p/src/b.ts", seq: 1 } })); await settle();
  await flush();
  expect(gitCalls(client, "git.diff")[0]).toMatchObject({ base: "head" });
  expect(mode().textContent).toContain("Uncommitted");
  const current = () => el.querySelector("[data-testid=changed-file][aria-current=true]")?.getAttribute("data-path");
  expect(current()).toBe("/p/src/b.ts");
  await (el.querySelector<HTMLButtonElement>("[data-testid=changed-file][data-path='/p/a.ts']")!.click(), undefined); await settle();
  expect(current()).toBe("/p/a.ts");
  root.render(panel(client, { reveal: { path: "/p/src/b.ts", seq: 2 } })); await settle();
  await flush();
  expect(current()).toBe("/p/src/b.ts");
});

it("AC3: emptyText replaces the session empty message; git modes keep theirs", async () => {
  const text = "No changes yet. Edits appear here.";
  root.render(ChangesPanel, { client: fakeClient({}), cwd: "/p", onOpen: () => {}, sessionId: "new", emptyText: text }); await settle();
  await flush();
  expect(squash(el.querySelector("[data-testid=changes-empty]")!.textContent)).toBe(squash(text));
  root.render(null); await settle();
  root.render(ChangesPanel, { client: fakeClient({}), cwd: "/p", onOpen: () => {} }); await settle();
  await flush();
  expect(squash(el.querySelector("[data-testid=changes-empty]")!.textContent)).toBe(squash("No changes in this session yet."));
  root.render(null); await settle();
  saveDiffMode("uncommitted");
  root.render(ChangesPanel, { client: fakeClient({}, { status: REPO, diff: D([]) }), cwd: "/p", onOpen: () => {}, emptyText: text }); await settle();
  await flush();
  expect(squash(el.querySelector("[data-testid=changes-empty]")!.textContent)).toBe(squash("No uncommitted changes."));
});

// ---- Submodule rows (GH-388) ----
describe("a moved submodule", () => {
  const SHA = "c".repeat(40);
  const setup = () => ({
    status: REPO,
    diff: D([{ status: "M", path: "libs/lib", submodule: { from: SHA } }, { status: "M", path: "s.txt", added: 1, removed: 0 }]),
    at: { [`${BASE}:s.txt`]: "s\n" },
  });
  const reqs = (c: { calls: ReturnType<typeof vi.fn> }) => c.calls.mock.calls.map((a) => a[0] as { type: string; path?: string });
  const noSubmoduleRead = (c: { calls: ReturnType<typeof vi.fn> }) => reqs(c).filter((m) => ["fs.read", "fs.media", "git.fileAt"].includes(m.type) && (m.path === "/p/libs/lib" || m.path === "libs/lib"));

  it("Uncommitted: shows a submodule badge, no +N -N, the recorded commit in HEAD, and reads no file", async () => {
    saveDiffMode("uncommitted");
    const client = fakeClient({ "/p/s.txt": "s\nx\n" }, setup());
    root.render(panel(client)); await settle();
    await flush();
    expect(rows()).toContain("Modified libs/lib, submodule");
    const row = [...el.querySelectorAll("[data-testid=changed-file]")].find((b) => b.getAttribute("data-path") === "/p/libs/lib")!;
    expect(row.querySelector("[data-testid=submodule-badge]")).not.toBeNull();
    expect(row.querySelector("[data-testid=change-stats]")).toBeNull();
    (row as HTMLElement).click(); await settle();
    await flush();
    expect(squash(el.querySelector("[data-testid=submodule-detail]")!.textContent)).toBe(squash(`Submodule libs/lib: ${SHA.slice(0, 7)} in HEAD`));
    expect(noSubmoduleRead(client)).toEqual([]);
    expect(el.querySelector("[data-testid=open-in-editor]")).toBeNull();
    expect(el.querySelector("[data-testid=file-diff-header] [data-testid=change-stats]")).toBeNull();
  });

  it("Against branch: the submodule detail names the merge base", async () => {
    saveDiffMode("branch");
    const client = fakeClient({ "/p/s.txt": "s\nx\n" }, setup());
    root.render(panel(client)); await settle();
    await flush();
    const row = [...el.querySelectorAll("[data-testid=changed-file]")].find((b) => b.getAttribute("data-path") === "/p/libs/lib")!;
    (row as HTMLElement).click(); await settle();
    await flush();
    expect(squash(el.querySelector("[data-testid=submodule-detail]")!.textContent)).toBe(squash(`Submodule libs/lib: ${SHA.slice(0, 7)} at the merge base`));
  });

  it("an added submodule says added", async () => {
    saveDiffMode("uncommitted");
    const git = { status: REPO, diff: D([{ status: "A", path: "libs/lib", submodule: {} }]) };
    root.render(panel(fakeClient({}, git))); await settle();
    await flush();
    expect(squash(el.querySelector("[data-testid=submodule-detail]")!.textContent)).toBe(squash("Submodule libs/lib: added"));
  });

  it("narrow: the accordion row has the badge and no stats; expanding reads no file", async () => {
    narrow = true;
    saveDiffMode("uncommitted");
    const client = fakeClient({ "/p/s.txt": "s\nx\n" }, setup());
    root.render(panel(client)); await settle();
    await flush();
    const row = [...el.querySelectorAll("[data-testid=changed-file]")].find((b) => b.getAttribute("data-path") === "/p/libs/lib")!;
    expect(row.querySelector("[data-testid=submodule-badge]")).not.toBeNull();
    expect(row.querySelector("[data-testid=change-stats]")).toBeNull();
    (row as HTMLElement).click(); await settle();
    await flush();
    expect(el.querySelector("[data-testid=submodule-detail]")!.textContent).toContain(SHA.slice(0, 7));
    expect(noSubmoduleRead(client)).toEqual([]);
  });
});

// Repository selector (GH-390): `git.repos` entries and the list prop of the panel.
import type { GitRepo } from "@agent-deck/protocol";
const own = (path: string): GitRepo => ({ path, rel: "", kind: "main", branch: "main" });
const nested = (top: string, rel: string, parent: string, extra: Partial<GitRepo> = {}): GitRepo => ({ path: `${top}/${rel}`, rel, kind: "nested", parent, branch: "dev", ...extra });
const submodule = (top: string, rel: string, extra: Partial<GitRepo> = {}): GitRepo => ({ ...nested(top, rel, top), kind: "submodule", ...extra });
const R = (list: GitRepo[] | null, projectKey = "/p"): { list: GitRepo[] | null; projectKey: string } => ({ list, projectKey });
const selector = () => el.querySelector<HTMLElement>("[data-testid=repo-selector]");
const pickRepo = async (rel: string) => {
  selector()!.click(); await settle();
  await flush();
  document.querySelector<HTMLElement>(`[role=treeitem][data-rel="${rel}"]`)!.click(); await settle();
  await flush();
};

it("with a repo, git requests go to repo.path with exact and rows lie under repo.dir; no git.status", async () => {
  saveDiffMode("uncommitted");
  const git = { status: null, diff: D([{ status: "M", path: "x.ts", added: 1, removed: 1 }, { status: "R", path: "n.ts", oldPath: "o.ts", added: 0, removed: 0 }]), at: { [`${BASE}:x.ts`]: "a\n", [`${BASE}:o.ts`]: "same\n" } };
  const client = fakeClient({ "/p/ws/api/x.ts": "b\n", "/p/ws/api/n.ts": "same\n" }, git);
  setRepoChoice("/p/ws", "api");
  root.render(panel(client, { cwd: "/p/ws", repos: R([own("/real/ws"), nested("/real/ws", "api", "/real/ws")], "/p/ws") })); await settle();
  await flush();
  expect(rows()).toEqual(["Renamed api/n.ts, +0 -0", "Modified api/x.ts, +1 -1"]);
  expect(gitCalls(client, "git.status")).toEqual([]);
  expect(gitCalls(client, "git.diff")).toEqual([{ type: "git.diff", cwd: "/real/ws/api", exact: true, base: "head" }]);
  expect(gitCalls(client, "git.fileAt")).toContainEqual({ type: "git.fileAt", cwd: "/real/ws/api", exact: true, hash: BASE, path: "o.ts" });
  expect(client.calls.mock.calls.map((a) => (a[0] as { path?: string }).path)).toContain("/p/ws/api/n.ts");
  // Branch mode: the image read carries exact too.
  root.render(null); await settle();
  saveDiffMode("branch");
  const branchClient = fakeClient({}, { diff: D([{ status: "M", path: "pic.png", added: 0, removed: 0 }], { ref: "refs/heads/main" }) });
  root.render(panel(branchClient, { cwd: "/p/ws", repos: R([own("/p/ws"), nested("/p/ws", "api", "/p/ws")], "/p/ws") })); await settle();
  await flush();
  const media = gitCalls(branchClient, "fs.media").find((m) => m.hash);
  expect(media).toMatchObject({ cwd: "/p/ws/api", exact: true, hash: BASE });
});

it("repo null shows only Session changes", async () => {
  saveDiffMode("uncommitted");
  const client = fakeClient({}, { status: REPO });
  root.render(panel(client, { repos: R([]) })); await settle();
  await flush();
  expect(el.querySelector("[data-testid=changes-not-git]")).not.toBeNull();
  expect(gitCalls(client, "git.diff")).toEqual([]);
  expect(gitCalls(client, "git.status")).toEqual([]);
});

describe("repository selector", () => {
  const two = [own("/p"), submodule("/p", "libs/lib")];
  const diffs = {
    "/p": D([{ status: "M", path: "x.ts", added: 1, removed: 1 }]),
    "/p/libs/lib": D([{ status: "M", path: "a.txt", added: 1, removed: 1 }, { status: "M", path: "pic.png" }], { branches: ["refs/heads/main", "refs/heads/dev"] }),
  };
  const at = { [`${BASE}:x.ts`]: "a\n", [`${BASE}:a.txt`]: "a\n" };
  const files = { "/p/x.ts": "b\n", "/p/libs/lib/a.txt": "b\n" };

  it("no selector for a list of only the own repository; selector in Uncommitted and Against branch for 2+ repositories; hidden in Session changes", async () => {
    saveDiffMode("uncommitted");
    const client = fakeClient(files, { diffs, at });
    root.render(panel(client, { repos: R([own("/p")]) })); await settle();
    await flush();
    expect(selector()).toBeNull();
    root.render(panel(client, { repos: R(two) })); await settle();
    await flush();
    expect(selector()!.getAttribute("aria-label")).toBe("Repository: p, branch main");
    saveDiffMode("branch");
    root.render(panel(client, { repos: R(two), sessionId: "other" })); await settle();
    await flush();
    expect(selector()).not.toBeNull();
    saveDiffMode("session");
    root.render(panel(client, { repos: R(two), sessionId: "third" })); await settle();
    await flush();
    expect(selector()).toBeNull();
  });

  it("selector shows when the own repository is not listed and the first root is read", async () => {
    saveDiffMode("uncommitted");
    const client = fakeClient({}, { diffs: { "/p/api": D([]) } });
    root.render(panel(client, { repos: R([nested("/p", "api", "/p")]) })); await settle();
    await flush();
    expect(selector()!.getAttribute("aria-label")).toBe("Repository: api, branch dev");
    expect(gitCalls(client, "git.diff")).toEqual([{ type: "git.diff", cwd: "/p/api", exact: true, base: "head" }]);
  });

  it("picking libs/lib sends git.diff, git.fileAt and fs.media with the submodule's top and exact, rows relative to the session cwd", async () => {
    saveDiffMode("uncommitted");
    const client = fakeClient(files, { diffs, at });
    root.render(panel(client, { repos: R(two) })); await settle();
    await flush();
    expect(rows()).toEqual(["Modified x.ts, +1 -1"]);
    await pickRepo("libs/lib");
    expect(getRepoChoice("/p")).toBe("libs/lib");
    expect(gitCalls(client, "git.diff")).toEqual([
      { type: "git.diff", cwd: "/p", exact: true, base: "head" },
      { type: "git.diff", cwd: "/p/libs/lib", exact: true, base: "head" },
    ]);
    expect(rows()).toEqual(["Modified libs/lib/a.txt, +1 -1", "Modified libs/lib/pic.png"]);
    expect(gitCalls(client, "git.fileAt")).toContainEqual({ type: "git.fileAt", cwd: "/p/libs/lib", exact: true, hash: BASE, path: "a.txt" });
    el.querySelectorAll<HTMLElement>("[data-testid=changed-file]")[1]!.click(); await settle();
    await flush();
    expect(gitCalls(client, "fs.media").find((m) => m.hash)).toMatchObject({ cwd: "/p/libs/lib", exact: true, hash: BASE, path: "pic.png" });
  });

  it("a switch to a repository with an earlier push or fetch sends one git.diff, not two (regression)", async () => {
    saveDiffMode("uncommitted");
    const client = fakeClient(files, { diffs, at });
    runRemoteOp(client, { type: "git.fetch", cwd: "/p/libs/lib", exact: true } as never, "ok", "running");
    await flush();
    root.render(panel(client, { repos: R(two) })); await settle();
    await flush();
    await pickRepo("libs/lib");
    expect(gitCalls(client, "git.diff").filter((c) => c.cwd === "/p/libs/lib")).toHaveLength(1);
  });

  it("Against branch after a switch drops the previous ref and lists the new repository's branches", async () => {
    saveDiffMode("branch");
    sessionDiffChoice.set("s", { mode: "branch", ref: "refs/heads/feature", refRepo: "/p" });
    const client = fakeClient(files, { diffs: { "/p": D([], { ref: "refs/heads/feature", branches: ["refs/heads/feature"] }), "/p/libs/lib": diffs["/p/libs/lib"] }, at });
    root.render(panel(client, { repos: R(two), sessionId: "s" })); await settle();
    await flush();
    expect(gitCalls(client, "git.diff")[0]).toMatchObject({ cwd: "/p", ref: "refs/heads/feature" });
    await pickRepo("libs/lib");
    const last = gitCalls(client, "git.diff").at(-1)!;
    expect(last).toMatchObject({ cwd: "/p/libs/lib", base: "branch" });
    expect(last.ref).toBeUndefined();
    expect(el.querySelector("[data-testid=diff-mode]")!.textContent).toContain("Against branch");
    await openSelect("diff-branch");
    expect([...document.querySelectorAll("[data-testid^=diff-branch-]")].map((o) => o.getAttribute("data-testid"))).toEqual(["diff-branch-refs/heads/main", "diff-branch-refs/heads/dev"]);
  });

  it("a stored choice applies on mount and in a second panel of the same project; a panel of another project keeps its own", async () => {
    saveDiffMode("uncommitted");
    setRepoChoice("/p", "libs/lib");
    const client = fakeClient(files, { diffs, at });
    const el2 = document.createElement("div");
    document.body.append(el2);
    const root2 = createRoot(el2);
    const el3 = document.createElement("div");
    document.body.append(el3);
    const root3 = createRoot(el3);
    await act(async () => {
      root.render(panel(client, { repos: R(two) }));
      root2.render(panel(client, { repos: R(two), sessionId: "b" }));
      root3.render(panel(client, { repos: R(two, "/other"), sessionId: "c" }));
    });
    await flush();
    const label = (e: HTMLElement) => e.querySelector("[data-testid=repo-selector]")!.getAttribute("aria-label");
    expect([label(el), label(el2), label(el3)]).toEqual(["Repository: lib, branch dev", "Repository: lib, branch dev", "Repository: p, branch main"]);
    await setRepoChoice("/p", ""); await settle();
    expect([label(el), label(el2), label(el3)]).toEqual(["Repository: p, branch main", "Repository: p, branch main", "Repository: p, branch main"]);
    await (root2.unmount(), root3.unmount()); await settle();
    el2.remove();
    el3.remove();
  });

  it("a linked worktree session uses the choice of its project", async () => {
    saveDiffMode("uncommitted");
    setRepoChoice("/p", "libs/lib");
    const client = fakeClient({}, { diffs: { "/wt/libs/lib": D([{ status: "M", path: "a.txt", added: 1, removed: 0 }]) }, at });
    root.render(panel(client, { cwd: "/wt", repos: R([own("/wt"), submodule("/wt", "libs/lib")], "/p") })); await settle();
    await flush();
    expect(gitCalls(client, "git.diff")).toEqual([{ type: "git.diff", cwd: "/wt/libs/lib", exact: true, base: "head" }]);
    expect(rows()).toEqual(["Modified libs/lib/a.txt, +1 -0"]);
  });

  it("rows of the previous repository are not shown while the new repository's reply is pending", async () => {
    saveDiffMode("uncommitted");
    let release = () => {};
    const slow = new Promise<void>((r) => (release = r));
    const client = fakeClient(files, { diffs, at, defer: (cwd) => (cwd === "/p/libs/lib" ? slow : undefined) });
    root.render(panel(client, { repos: R(two) })); await settle();
    await flush();
    expect(rows()).toEqual(["Modified x.ts, +1 -1"]);
    await pickRepo("libs/lib");
    expect(rows()).toEqual([]);
    expect(el.querySelector("[data-testid=changes-loading]")).not.toBeNull();
    await release(); await settle();
    await flush();
    expect(rows()).toEqual(["Modified libs/lib/a.txt, +1 -1", "Modified libs/lib/pic.png"]);
  });

  it("a reply for the previous repository is dropped after a switch", async () => {
    saveDiffMode("uncommitted");
    let release = () => {};
    const slow = new Promise<void>((r) => (release = r));
    const client = fakeClient(files, { diffs, at, defer: (cwd) => (cwd === "/p" ? slow : undefined) });
    root.render(panel(client, { repos: R(two) })); await settle();
    await pickRepo("libs/lib");
    expect(rows()).toEqual(["Modified libs/lib/a.txt, +1 -1", "Modified libs/lib/pic.png"]);
    await release(); await settle();
    await flush();
    expect(rows()).toEqual(["Modified libs/lib/a.txt, +1 -1", "Modified libs/lib/pic.png"]);
  });
});

describe("submodule and nested repository rows", () => {
  const two = [own("/p"), submodule("/p", "libs/lib")];
  const FROM = "c".repeat(40);
  const dirtyStatus = (files: number): GitStatus => ({ branch: "main", added: 1, removed: 0, files });
  const click = async (i = 0) => {
    el.querySelectorAll<HTMLElement>("[data-testid=changed-file]")[i]!.click(); await settle();
    await flush();
  };

  it("a dirty submodule gets a modified content row from git.status {cwd: sub, exact: true}", async () => {
    saveDiffMode("uncommitted");
    const client = fakeClient({}, { diff: D([]), statuses: { "/p/libs/lib": dirtyStatus(2) } });
    root.render(panel(client, { repos: R(two) })); await settle();
    await flush();
    expect(gitCalls(client, "git.status")).toEqual([{ type: "git.status", cwd: "/p/libs/lib", exact: true }]);
    expect(rows()).toEqual(["Modified libs/lib, submodule, modified content"]);
    expect(el.textContent).toContain("1 file");
    expect(el.querySelector("[data-testid=change-stats]")).toBeNull();
    expect(el.querySelector("[data-testid=submodule-badge]")).not.toBeNull();
    expect(el.querySelector("[data-testid=submodule-dirty]")!.textContent).toBe(": modified content (2 files)");
    expect(squash(el.querySelector("[data-testid=submodule-detail]")!.textContent)).toBe(squash("Submodule libs/lib: modified content (2 files)"));
  });

  it("a failing submodule probe clears its previous modified content row", async () => {
    saveDiffMode("uncommitted");
    let n = 0;
    const client = fakeClient({}, { diff: D([]), statuses: { "/p/libs/lib": dirtyStatus(3) }, statusDefer: () => (++n > 1 ? Promise.reject(new Error("not_git")) : undefined) });
    root.render(panel(client, { repos: R(two) })); await settle();
    await flush();
    expect(rows()).toEqual(["Modified libs/lib, submodule, modified content"]);
    el.querySelector<HTMLButtonElement>("[data-testid=changes-refresh]")!.click(); await settle();
    await flush();
    expect(gitCalls(client, "git.status")).toHaveLength(2);
    expect(rows()).toEqual([]);
  });

  it("a clean submodule (files 0 or no status) gets no row", async () => {
    saveDiffMode("uncommitted");
    const client = fakeClient({}, { diff: D([]), statuses: { "/p/libs/lib": dirtyStatus(0) } });
    root.render(panel(client, { repos: R(two) })); await settle();
    await flush();
    expect(rows()).toEqual([]);
  });

  it("a moved and dirty submodule shows one row with both lines", async () => {
    saveDiffMode("uncommitted");
    const client = fakeClient({}, { diff: D([{ status: "M", path: "libs/lib", submodule: { from: FROM } }]), statuses: { "/p/libs/lib": dirtyStatus(1) } });
    root.render(panel(client, { repos: R(two) })); await settle();
    await flush();
    expect(rows()).toEqual(["Modified libs/lib, submodule, modified content"]);
    expect(el.querySelector("[data-testid=submodule-detail]")!.textContent).toContain(FROM.slice(0, 7));
    expect(squash(el.querySelector("[data-testid=submodule-detail]")!.textContent)).toContain(squash("in HEAD · modified content (1 file)"));
  });

  it("ignoreSubmodules: no git.status probe and no dirty row", async () => {
    saveDiffMode("uncommitted");
    const client = fakeClient({}, { diff: D([]), statuses: { "/p/libs/lib": dirtyStatus(2) } });
    root.render(panel(client, { repos: R(two), ignoreSubmodules: true })); await settle();
    await flush();
    expect(gitCalls(client, "git.status")).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it("an untracked nested repository folder shows a repository row, counted, no line count, no U", async () => {
    saveDiffMode("uncommitted");
    const client = fakeClient({ "/p/n.ts": "x\n" }, { diff: D([{ status: "A", path: "inner/", untracked: true }, { status: "A", path: "n.ts", untracked: true, added: 1, removed: 0 }]) });
    root.render(panel(client, { repos: R([own("/p"), nested("/p", "inner", "/p")]) })); await settle();
    await flush();
    expect(rows()).toEqual(["Repository inner", "Untracked n.ts, +1 -0"]);
    expect(el.textContent).toContain("2 files");
    const row = el.querySelectorAll("[data-testid=changed-file]")[0]!;
    expect(row.querySelector("[data-testid=repo-badge]")!.textContent).toBe("repository");
    expect(row.querySelector("[data-testid=change-badge]")).toBeNull();
    expect(row.querySelector("[data-testid=change-stats]")).toBeNull();
    await click(0);
    expect(el.querySelector("[data-testid=nested-detail]")!.textContent).toBe("Nested repository inner (dev)");
    expect(gitCalls(client, "fs.read")).toEqual([]);
    expect(gitCalls(client, "git.fileAt")).toEqual([]);
  });

  it("Show changes in libs/lib switches the selector, keeps the mode and reloads", async () => {
    saveDiffMode("uncommitted");
    const client = fakeClient({ "/p/libs/lib/a.txt": "b\n" }, { diff: D([{ status: "M", path: "libs/lib", submodule: { from: FROM } }]), diffs: { "/p/libs/lib": D([{ status: "M", path: "a.txt", added: 1, removed: 1 }]) }, at: { [`${BASE}:a.txt`]: "a\n" } });
    root.render(panel(client, { repos: R(two) })); await settle();
    await flush();
    await click(0);
    const btn = el.querySelector<HTMLElement>("[data-testid=show-repo-changes]")!;
    expect(btn.textContent).toBe("Show changes in libs/lib");
    btn.click(); await settle();
    await flush();
    expect(getRepoChoice("/p")).toBe("libs/lib");
    expect(gitCalls(client, "git.diff").at(-1)).toEqual({ type: "git.diff", cwd: "/p/libs/lib", exact: true, base: "head" });
    expect(rows()).toEqual(["Modified libs/lib/a.txt, +1 -1"]);
    expect(selector()!.getAttribute("aria-label")).toBe("Repository: lib, branch dev");
  });

  it("Show changes in Against branch falls back to the default branch", async () => {
    saveDiffMode("branch");
    sessionDiffChoice.set("s", { mode: "branch", ref: "refs/heads/feature", refRepo: "/p" });
    const client = fakeClient({}, { diff: D([{ status: "M", path: "libs/lib", submodule: { from: FROM } }], { ref: "refs/heads/feature" }), diffs: { "/p/libs/lib": D([], { ref: "refs/heads/main" }) } });
    root.render(panel(client, { repos: R(two), sessionId: "s" })); await settle();
    await flush();
    await click(0);
    el.querySelector<HTMLElement>("[data-testid=show-repo-changes]")!.click(); await settle();
    await flush();
    const last = gitCalls(client, "git.diff").at(-1)!;
    expect(last).toEqual({ type: "git.diff", cwd: "/p/libs/lib", exact: true, base: "branch" });
  });

  it("no Show changes button for an outsideRoots or unlisted submodule", async () => {
    saveDiffMode("uncommitted");
    const diff = D([{ status: "M", path: "libs/lib", submodule: { from: FROM } }, { status: "M", path: "libs/other", submodule: { from: FROM } }, { status: "M", path: "libs/gone", submodule: { from: FROM } }]);
    const client = fakeClient({}, { diff });
    root.render(panel(client, { repos: R([own("/p"), submodule("/p", "libs/lib", { outsideRoots: true }), submodule("/p", "libs/other")]) })); await settle();
    await flush();
    const names = rows();
    expect(names).toHaveLength(3);
    const order = [...el.querySelectorAll("[data-testid=changed-file]")].map((b) => b.getAttribute("data-path")!);
    const results: Record<string, boolean> = {};
    for (let i = 0; i < order.length; i++) {
      await click(i);
      results[order[i]!] = el.querySelector("[data-testid=show-repo-changes]") !== null;
    }
    expect(results).toEqual({ "/p/libs/gone": false, "/p/libs/lib": false, "/p/libs/other": true });
  });

  it("GH-392 a repository choice and a reveal in the same act: the new repository's list shows with the revealed file selected", async () => {
    saveDiffMode("uncommitted");
    const two = [own("/p"), submodule("/p", "libs/lib")];
    const diffs = { "/p": D([{ status: "M", path: "x.ts", added: 1, removed: 1 }]), "/p/libs/lib": D([{ status: "M", path: "a.txt", added: 1, removed: 1 }]) };
    const client = fakeClient({ "/p/x.ts": "b\n", "/p/libs/lib/a.txt": "b\n" }, { diffs, at: { [`${BASE}:x.ts`]: "a\n", [`${BASE}:a.txt`]: "a\n" } });
    root.render(panel(client, { repos: R(two) })); await settle();
    await flush();
    expect(rows()).toEqual(["Modified x.ts, +1 -1"]);
    await act(async () => {
      setRepoChoice("/p", "libs/lib");
      root.render(panel(client, { repos: R(two), reveal: { path: "/p/libs/lib/a.txt", seq: 1 } }));
    });
    await flush();
    expect(selector()!.getAttribute("aria-label")).toContain("lib");
    expect(el.querySelector("[data-testid=changed-file][aria-current=true]")?.getAttribute("data-path")).toBe("/p/libs/lib/a.txt");
  });
});

it("third pick of the same non-default mode offers it as default; Turn on saves it", async () => {
  localStorage.clear();
  resetPageForTests();
  const show = vi.fn();
  setRecommendationHost({ blocked: () => false, show });
  const client = fakeClient({}, { status: REPO, diff: D([]) });
  root.render(panel(client)); await settle();
  await flush();
  const pickMode = async (m: string) => {
    await openSelect("diff-mode");
    await pickItem(optionById(`diff-mode-${m}`));
    await flush();
  };
  await pickMode("session");
  await pickMode("session");
  await pickMode("uncommitted"); // another mode resets the run
  await pickMode("session");
  await pickMode("session");
  expect(show).not.toHaveBeenCalled();
  await pickMode("session");
  expect(show).toHaveBeenCalledOnce();
  expect(show.mock.calls[0]![0]).toBe("Make Session changes the default diff view?");
  show.mock.calls[0]![1].run();
  expect(loadDiffMode()).toBe("session");
  setRecommendationHost(undefined);
  localStorage.clear();
  resetPageForTests();
});

it("Rollback of the checked files: preview, dialog with the files, confirm sends the token and reloads the list", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 0 }, { status: "M", path: "c.ts", added: 1, removed: 0 }]), at: { [`${BASE}:a.ts`]: "a\n", [`${BASE}:c.ts`]: "c\n" } };
  const client = fakeClient({ "/p/a.ts": "a2\n", "/p/c.ts": "c2\n" }, git);
  root.render(panel(client)); await settle();
  await flush();
  const button = () => el.querySelector<HTMLButtonElement>("[data-testid=rollback-button]")!;
  expect(button().disabled).toBe(true);
  el.querySelector<HTMLInputElement>("[data-testid=commit-check][data-path='/p/c.ts']")!.click(); await settle();
  button().click(); await settle();
  await flush();
  expect(gitCalls(client, "git.rollbackPreview")).toEqual([{ type: "git.rollbackPreview", cwd: "/p", paths: ["c.ts"] }]);
  expect([...document.querySelectorAll("[data-testid=rollback-file]")].map((x) => squash(x.textContent))).toEqual(["Mc.ts"]);
  expect(document.querySelector("[data-testid=rollback-delete-added]")).toBeNull();
  document.querySelector<HTMLButtonElement>("[data-testid=rollback-confirm]")!.click(); await settle();
  await flush();
  expect(gitCalls(client, "git.rollback")).toEqual([{ type: "git.rollback", cwd: "/p", paths: ["c.ts"], token: "tok" }]);
  expect(el.querySelector("[data-testid=changes-op-result]")!.textContent).toContain("Rolled back 1 file");
  expect(el.querySelector<HTMLInputElement>("[data-testid=commit-check][data-path='/p/c.ts']")!.checked).toBe(false);
});

it("a row menu offers Rollback… for that row's paths (a rename: both sides)", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "R", path: "n.ts", oldPath: "o.ts", added: 0, removed: 0 }]), at: { [`${BASE}:o.ts`]: "same\n" } };
  const client = fakeClient({ "/p/n.ts": "same\n" }, git);
  root.render(panel(client)); await settle();
  await flush();
  const row = el.querySelector<HTMLElement>("[data-testid=changed-file]")!.parentElement!;
  row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })); await settle();
  await flush();
  document.querySelector<HTMLElement>("[data-testid=row-rollback]")!.click(); await settle();
  await flush();
  expect(gitCalls(client, "git.rollbackPreview")).toEqual([{ type: "git.rollbackPreview", cwd: "/p", paths: ["n.ts", "o.ts"] }]);
});

it("a hunk's Rollback sends the hunk at once, no dialog; none for an added file or outside Uncommitted", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 1 }]), at: { [`${BASE}:a.ts`]: "a\nb\nc\n" } };
  const client = fakeClient({ "/p/a.ts": "a\nX\nc\n" }, git);
  root.render(panel(client)); await settle();
  await flush();
  const b = el.querySelector<HTMLButtonElement>("[data-testid=hunk-rollback]")!;
  expect(b.getAttribute("aria-label")).toBe("Roll back this change, lines 2–2");
  b.click(); await settle();
  await flush();
  expect(gitCalls(client, "git.rollbackHunk")).toEqual([{ type: "git.rollbackHunk", cwd: "/p", path: "a.ts", hunk: { newStart: 1, lines: [" a", "-b", "+X", " c"] } }]);
  expect(document.querySelector("[data-testid=rollback-dialog]")).toBeNull();
  expect(el.querySelector("[data-testid=changes-op-result]")!.textContent).toContain("Rolled back a change in a.ts");
});

// ---- Add to prompt, the selection menu (GH-611, GH-706) ----
const mountSend = async (kind: "M" | "D", _mode: "uncommitted", onSend?: (t: string) => void) => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: kind, path: "a.ts", added: 1, removed: 1 }]), at: { [`${BASE}:a.ts`]: "a\nb\nc\n" } };
  const client = fakeClient(kind === "D" ? {} : { "/p/a.ts": "a\nX\nc\n" }, git);
  root.render(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {}, onSend: onSend }); await settle();
  await flush();
};
const menuOf = async () => {
  const row = el.querySelector<HTMLElement>("[data-testid=changed-file]")!.parentElement!;
  row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })); await settle();
  await flush();
  return ["row-mention", "row-rollback"].filter((id) => document.querySelector(`[data-testid=${id}]`));
};

it.each([
  { name: "Uncommitted offers Add to prompt and Rollback…", kind: "M" as const, mode: "uncommitted" as const, items: ["row-mention", "row-rollback"], sends: false },
  { name: "a deleted file has no Add to prompt", kind: "D" as const, mode: "uncommitted" as const, items: ["row-rollback"], sends: false },
])("a row menu: $name", async ({ kind, mode, items, sends }) => {
  const onSend = vi.fn();
  await mountSend(kind, mode, onSend);
  expect(await menuOf()).toEqual(items);
  if (sends) {
    document.querySelector<HTMLElement>("[data-testid=row-mention]")!.click(); await settle();
    expect(onSend).toHaveBeenCalledWith("@a.ts");
  }
});

it("no Add to prompt row action and no selection menu without onSend", async () => {
  await mountSend("M", "uncommitted");
  expect(await menuOf()).toEqual(["row-rollback"]);
  await selectLines();
  expect(el.querySelector("[data-testid=selection-menu]")).toBeNull();
});

const select = (r: unknown) => act(async () => (diff.options as { onLineSelected?: (r: unknown) => void }).onLineSelected!(r));
const selectLines = async () => {
  await select({ start: 2, side: "deletions", end: 2, endSide: "additions" });
  await ((await new Promise((r) => setTimeout(r, 200)))); await settle();
};
const menu = () => document.querySelector<HTMLElement>("[data-testid=selection-menu]");
const pick = (id: "add" | "quote") => act(async () => document.querySelector<HTMLButtonElement>(`[data-testid=selection-menu-${id}]`)!.click());

it("no Send selection button anywhere; Alt+K sends the file when no line is selected", async () => {
  const onSend = vi.fn();
  await mountSend("M", "uncommitted", onSend);
  const box = () => el.querySelector<HTMLElement>("[data-testid=file-diff]")!;
  expect(diff.options).toMatchObject({ enableLineSelection: true });
  expect(el.querySelector("[data-testid=diff-send-selection]")).toBeNull();
  expect(el.textContent).not.toContain("Claude");
  box().dispatchEvent(new KeyboardEvent("keydown", { code: "KeyK", altKey: true, bubbles: true })); await settle();
  expect(onSend).toHaveBeenLastCalledWith("@a.ts");
  box().dispatchEvent(new KeyboardEvent("keydown", { code: "KeyK", altKey: true, ctrlKey: true, bubbles: true })); await settle();
  expect(onSend).toHaveBeenCalledTimes(1);
});

it("a line selection shows the menu after 150 ms; Add to chat sends the numbered diff lines", async () => {
  const onSend = vi.fn();
  await mountSend("M", "uncommitted", onSend);
  expect(menu()).toBeNull();
  await select({ start: 2, side: "deletions", end: 2, endSide: "additions" });
  expect(menu()).toBeNull();
  await ((await new Promise((r) => setTimeout(r, 200)))); await settle();
  expect(squash(menu()!.textContent)).toBe("AddtochatQuote");
  await pick("add");
  expect(onSend.mock.calls[0]![0]).toContain("-2 | b\n+2 | X");
  expect(menu()).toBeNull();
});

it("Quote sends the selected lines as a fenced blockquote of the unified diff", async () => {
  const onSend = vi.fn();
  await mountSend("M", "uncommitted", onSend);
  await selectLines();
  await pick("quote");
  expect(onSend).toHaveBeenCalledWith("> ```\n> -b\n> +X\n> ```\n\n");
});

it("no menu without a selection, after the selection is cleared, or on Escape", async () => {
  await mountSend("M", "uncommitted", vi.fn());
  expect(menu()).toBeNull();
  await selectLines();
  expect(menu()).not.toBeNull();
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await settle();
  expect(menu()).toBeNull();
  await selectLines();
  expect(menu()).not.toBeNull();
  await select(null);
  expect(menu()).toBeNull();
});

// ---- GH-722: palette commands ask the panel ----
it("GH-722: a rollback ask opens the rollback dialog for the checked row, else the selected row", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 0 }, { status: "M", path: "c.ts", added: 1, removed: 0 }]), at: { [`${BASE}:a.ts`]: "a\n", [`${BASE}:c.ts`]: "c\n" } };
  const client = fakeClient({ "/p/a.ts": "a2\n", "/p/c.ts": "c2\n" }, git);
  root.render(panel(client)); await settle();
  await flush();
  el.querySelector<HTMLInputElement>("[data-testid=commit-check][data-path='/p/c.ts']")!.click(); await settle();
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  askPanel({ kind: "rollback" });
  await vi.runAllTimers(); await settle();
  vi.useRealTimers();
  await flush();
  expect(gitCalls(client, "git.rollbackPreview")).toEqual([{ type: "git.rollbackPreview", cwd: "/p", paths: ["c.ts"] }]);
  expect([...document.querySelectorAll("[data-testid=rollback-file]")].map((x) => squash(x.textContent))).toEqual(["Mc.ts"]);
});

it("GH-722: a sendSelection ask sends the selected diff lines; without a selection nothing is sent and the ask stays", async () => {
  const onSend = vi.fn();
  await mountSend("M", "uncommitted", onSend);
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  askPanel({ kind: "sendSelection" });
  await vi.runAllTimers(); await settle();
  expect(onSend).not.toHaveBeenCalled();
  expect(changesFocus().hasDiffSelection).toBe(false);
  await (diff.options as { onLineSelected?: (r: unknown) => void }).onLineSelected!({ start: 2, side: "deletions", end: 2, endSide: "additions" }); await settle();
  expect(changesFocus().hasDiffSelection).toBe(true);
  askPanel({ kind: "sendSelection" });
  await vi.runAllTimers(); await settle();
  vi.useRealTimers();
  expect(onSend.mock.calls[0]![0]).toContain("-2 | b\n+2 | X");
});

it("GH-722: the panel publishes its selected row for Add to prompt, none for a deleted file's mention", async () => {
  await mountSend("M", "uncommitted", vi.fn());
  expect(changesFocus().selected).toEqual({ path: "/p/a.ts", cwd: "/p", deleted: false });
  root.render(null); await settle();
  expect(changesFocus().selected).toBeUndefined();
});

// ---- Conflict banner (GH-560) ----
const banner = () => el.querySelector("[data-testid=conflict-banner]");
const MERGE: GitOperation = { kind: "merge", conflicted: ["a.ts", "b.ts"] };

it("Uncommitted: a merge in progress shows the banner instead of the commit box", async () => {
  saveDiffMode("uncommitted");
  const client = fakeClient({ "/p/a.ts": "x\n" }, { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 0 }], { operation: MERGE }), at: { [`${BASE}:a.ts`]: "a\n" } });
  root.render(panel(client)); await settle();
  await flush();
  expect(banner()!.textContent).toContain("Merge in progress");
  expect(banner()!.textContent).toContain("a.ts");
  expect(el.querySelector("[data-testid=commit-box]")).toBeNull();
  expect(gitCalls(client, "git.operation")).toEqual([]);
});

it("Session changes asks git.operation and shows the banner there too; a clean repository shows none", async () => {
  const client = fakeClient({}, { status: REPO, operation: MERGE });
  root.render(panel(client)); await settle();
  await flush();
  expect(gitCalls(client, "git.operation")).toEqual([{ type: "git.operation", cwd: "/p" }]);
  expect(banner()!.getAttribute("data-kind")).toBe("merge");
  root.render(null); await settle();
  const clean = fakeClient({}, { status: REPO });
  root.render(panel(clean)); await settle();
  await flush();
  expect(gitCalls(clean, "git.operation")).toHaveLength(1);
  expect(banner()).toBeNull();
});

it("Continue sends git.continue with the banner's kind, then the list reads again", async () => {
  saveDiffMode("uncommitted");
  const client = fakeClient({}, { status: REPO, diff: D([], { operation: MERGE }) });
  root.render(panel(client)); await settle();
  await flush();
  el.querySelector<HTMLButtonElement>("[data-testid=conflict-continue]")!.click(); await settle();
  await flush();
  expect(gitCalls(client, "git.continue")).toEqual([{ type: "git.continue", cwd: "/p", kind: "merge" }]);
  expect(gitCalls(client, "git.diff").length).toBeGreaterThanOrEqual(2);
  expect(el.querySelector("[data-testid=changes-op-result]")!.textContent).toContain("Continued the merge");
});

it("right click on a row offers Open, Copy path and, in an app-capable browser, Reveal / Open in editor / default app (GH-612)", async () => {
  saveDiffMode("branch");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 1 }]), at: { [`${BASE}:a.ts`]: "a = 1\n" } };
  const client = fakeClient({ "/p/a.ts": "a = 2\n" }, git);
  const run = vi.fn();
  const onCopy = vi.fn();
  const panel = (ext?: OpenExternal) => (
    h(WithContext, { setup: () => OpenExternalContext.set(constant(ext)), child: h(ChangesPanel, { client: client, cwd: "/p", onOpen: () => {}, onCopy: onCopy }) })
  );
  const menu = async () => {
    el.querySelector("[data-testid=changed-file]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })); await settle();
    return [...document.querySelectorAll("[role=menuitem]")].map((x) => x.getAttribute("data-testid"));
  };
  root.render(panel()); await settle();
  await flush();
  expect(await menu()).toEqual(["row-open", "row-copyPath", "row-copyRel"]);
  document.querySelector<HTMLElement>("[data-testid=row-copyRel]")!.click(); await settle();
  expect(onCopy).toHaveBeenCalledWith("a.ts", "relative path");
  root.render(null); await settle();
  root.render(panel({ editors: [{ id: "code", label: "VS Code" }], canOpen: () => true, isLocal: () => true, isRemote: () => false, run, runOnSide: vi.fn() })); await settle();
  await flush();
  expect(await menu()).toEqual(["row-open", "row-copyPath", "row-copyRel", "row-ext-menu-reveal", "row-ext-menu-code", "row-ext-menu-default"]);
  document.querySelector<HTMLElement>("[data-testid=row-ext-menu-code]")!.click(); await settle();
  expect(run).toHaveBeenCalledWith("/p/a.ts", "code", "/p", { isDir: false });
});

// ---- GH-722: recommendation hooks ----
const recClean = () => (setRecommendationHost(undefined), localStorage.clear(), resetPageForTests());

it("GH-722: the first rollback dialog shows the Local history hint, the second does not; it closes by its button", async () => {
  recClean();
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 0 }, { status: "M", path: "c.ts", added: 1, removed: 0 }]), at: { [`${BASE}:a.ts`]: "a\n", [`${BASE}:c.ts`]: "c\n" } };
  const client = fakeClient({ "/p/a.ts": "a2\n", "/p/c.ts": "c2\n" }, git);
  root.render(panel(client)); await settle();
  await flush();
  const button = () => el.querySelector<HTMLButtonElement>("[data-testid=rollback-button]")!;
  el.querySelector<HTMLInputElement>("[data-testid=commit-check][data-path='/p/c.ts']")!.click(); await settle();
  const open = async () => {
    button().click(); await settle();
    await flush();
  };
  await open();
  const hint = () => document.querySelector("[data-testid=rec-local-history]");
  expect(hint()!.textContent).toContain("The replaced text stays in the Timeline.");
  document.querySelector<HTMLElement>("[data-testid=rec-local-history-close]")!.click(); await settle();
  expect(hint()).toBeNull();
  document.querySelector<HTMLElement>("[data-testid=rollback-cancel]")!.click(); await settle();
  await flush();
  await open();
  expect(document.querySelector("[data-testid=rollback-files]")).not.toBeNull();
  expect(hint(), "once ever").toBeNull();
  recClean();
});


it("a burst of fs.changed events for a listed file merges git.diff into one read per window and is not fresh", async () => {
  saveDiffMode("uncommitted");
  const client = fakeClient({ "/p/a.ts": "a\n" }, { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 0 }]), at: { [`${BASE}:a.ts`]: "" } });
  root.render(panel(client)); await settle();
  await flush();
  const before = gitCalls(client, "git.diff").length;
  for (let i = 0; i < 10; i++) client.changed("/p/a.ts");
  await flush();
  expect(gitCalls(client, "git.diff")).toHaveLength(before + 1);
  expect(gitCalls(client, "git.diff").at(-1)!.fresh).toBeUndefined();
});

// ---- Restored live git-diff behavior (the dead session-view branch was removed by ADR-0054 §4) ----
it("badges an existing empty file M (empty before, new content), not A", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "e.ts", added: 1, removed: 0 }]), at: { [`${BASE}:e.ts`]: "" } };
  const client = fakeClient({ "/p/e.ts": "x\n" }, git);
  root.render(panel(client)); await settle();
  await flush();
  expect(rows()).toEqual(["Modified e.ts, +1 -0"]);
  expect(el.querySelector("[data-testid=file-diff-header] [data-testid=change-badge]")!.textContent!.trim()).toBe("M");
});

it("says a file with zero net change has no changes instead of an empty diff", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 0, removed: 0 }]), at: { [`${BASE}:a.ts`]: "a\n" } };
  const client = fakeClient({ "/p/a.ts": "a\n" }, git);
  root.render(panel(client)); await settle();
  await flush();
  const body = el.querySelector("[data-testid=file-diff]")!;
  expect(body.textContent).toContain("No content changes");
  expect(body.querySelector("[data-testid=diff-loading]")).toBeNull();
  expect(body.querySelector("diffs-container")).toBeNull();
});

it("a file that was binary, too large or not UTF-8 before the base commit shows its state on the before side, not garbled text", async () => {
  saveDiffMode("uncommitted");
  const before: Record<string, { code: string; size?: number }> = {
    "a.zip": { code: "binary", size: 2048 },
    "photo.dat": { code: "binary", size: 4096 },
    "u16.txt": { code: "not_utf8", size: 10 },
    "big.log": { code: "too_large", size: 5 * 1024 ** 2 },
  };
  const git = { status: REPO, diff: D(Object.keys(before).map((path) => ({ status: "M" as const, path, added: 1, removed: 1 }))) };
  const files = Object.fromEntries(Object.keys(before).map((p) => [`/p/${p}`, "now text\n"]));
  const client = fakeClient(files, git);
  (client.request as unknown as ReturnType<typeof vi.fn>).mockImplementation((async (m: { type: string; path: string }) => {
    if (m.type === "git.status") return { status: REPO };
    if (m.type === "git.diff") return { diff: git.diff };
    if (m.type === "git.operation") return { operation: null };
    if (m.type === "git.log") return { log: { commits: [], more: false, branches: [] } };
    if (m.type === "git.fileAt") {
      const f = before[m.path];
      if (f) throw Object.assign(new Error(`${f.code} file: ${m.path}`), f);
      return { content: "now text\n" };
    }
    return { content: "now text\n", mtime: 1 };
  }) as never);
  root.render(panel(client)); await settle();
  await flush();
  for (const [path, text] of [["a.zip", "Binary file, not shown"], ["photo.dat", "Binary file, not shown"], ["u16.txt", "File is not UTF-8 text, not shown"], ["big.log", "File too large to show"]]) {
    await (el.querySelector<HTMLButtonElement>(`[data-testid=changed-file][aria-label*="${path}"]`)!.click(), undefined); await settle();
    await flush();
    expect(el.querySelector("[data-testid=file-diff]")!.textContent).toContain(text);
    expect(el.querySelector("[data-testid=file-diff] [data-testid=diff-loading]")).toBeNull();
  }
});

it("a file outside the session cwd has no Open in editor and keeps its absolute path in the header", async () => {
  saveDiffMode("uncommitted");
  const git = { status: null, diff: D([{ status: "M", path: "b.ts", added: 1, removed: 1 }], { prefix: "../q" }), at: { [`${BASE}:b.ts`]: "b = 1\n" } };
  const client = fakeClient({ "/q/b.ts": "b = 2\n" }, git);
  root.render(panel(client, { cwd: "/p", repos: R([own("/q")], "/p") })); await settle();
  await flush();
  expect(el.querySelector("[data-testid=open-in-editor]")).toBeNull();
  const header = el.querySelector("[data-testid=file-diff-header]")!;
  expect(header.textContent).toContain("b.ts");
});

it("the first git.diff and a mode switch are not fresh; an explicit Refresh is fresh", async () => {
  saveDiffMode("uncommitted");
  const client = fakeClient({}, { status: REPO, diff: D([]) });
  root.render(panel(client)); await settle();
  await flush();
  expect(gitCalls(client, "git.diff").map((c) => (c as { fresh?: boolean }).fresh)).toEqual([undefined]);
  await openSelect("diff-mode");
  await pickItem(optionById("diff-mode-branch"));
  await flush();
  expect(gitCalls(client, "git.diff").map((c) => (c as { fresh?: boolean }).fresh)).toEqual([undefined, undefined]);
  el.querySelector<HTMLButtonElement>("[data-testid=changes-refresh]")!.click(); await settle();
  await flush();
  expect(gitCalls(client, "git.diff").map((c) => (c as { fresh?: boolean }).fresh)).toEqual([undefined, undefined, true]);
});

it("below md: the mode select's 44px row holds no Reload button, the count sits in a second row, and the dead scope UI renders nowhere", async () => {
  narrow = true;
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 1 }]), at: { [`${BASE}:a.ts`]: "a = 1\n" } };
  const client = fakeClient({ "/p/a.ts": "a = 2\n" }, git);
  root.render(panel(client)); await settle();
  await flush();
  expect(mode().className).toContain("h-11");
  const first = mode().parentElement!;
  expect(first.querySelector("button[aria-label='Reload from disk']")).toBeNull();
  expect(first.textContent).not.toContain("1 file");
  expect(el.textContent).toContain("1 file");
  expect(el.querySelector("[data-testid=diff-scope-project]")).toBeNull();
  expect(el.querySelector("[data-testid=diff-scope-all]")).toBeNull();
});
