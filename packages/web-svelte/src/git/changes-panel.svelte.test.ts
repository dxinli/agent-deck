// @module-tag user-visible
import type { GitDiff, GitStatus } from "@agent-deck/protocol";
import { connect } from "@web/client.ts";
import { saveDiffMode, sessionDiffChoice } from "@web/diff-mode.ts";
import { createEditorStore } from "@web/editor-store.ts";
import { forgetRemoteOps } from "@web/git-remote-ops.ts";
import { editorKey } from "@web/pane-ref.ts";
import { flushSync } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoot } from "@/lib/test-root.svelte.ts";
import FileEditorHost from "@/files/file-editor-pane-test-host.svelte";
import ChangesPanel from "./changes-panel.svelte";
import { q, render, settle, typeInto } from "./dialogs-test-utils.svelte";

let narrow = false;
beforeEach(() => {
  window.matchMedia = ((query: string) => ({ matches: narrow && query.includes("48rem"), media: query, addEventListener() {}, removeEventListener() {} })) as never;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never;
  saveDiffMode("session");
  forgetRemoteOps();
});
let view: ReturnType<typeof render> | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
  narrow = false;
  localStorage.clear();
  sessionDiffChoice.clear();
});

type FakeGit = { status?: GitStatus | null; diff?: GitDiff; at?: Record<string, string> };
function fakeClient(files: Record<string, string>, git: FakeGit = {}) {
  const request = vi.fn(async (m: { type: string; path: string; hash?: string; cwd?: string }) => {
    if (m.type === "git.status") return { status: git.status ?? null };
    if (m.type === "git.operation") return { operation: null };
    if (m.type === "git.diff") return { diff: git.diff ?? null };
    if (m.type === "git.commitFiles") return { committed: { hash: "abcdef1234567", output: "", refs: "s2" } };
    if (m.type === "git.fileAt") {
      const k = `${m.hash}:${m.path}`;
      if (git.at && k in git.at) return { content: git.at[k] };
      throw Object.assign(new Error(`No such file at that commit: ${m.path}`), { code: "not_found" });
    }
    if (m.path in files) return { content: files[m.path], mtime: 1 };
    throw Object.assign(new Error(`no such file: ${m.path}`), { code: "not_found" });
  });
  const listeners = new Set<(m: { path: string }) => void>();
  const onFsChanged = (l: (m: { path: string }) => void) => (listeners.add(l), () => void listeners.delete(l));
  const changed = (path: string) => listeners.forEach((l) => l({ path }));
  return Object.assign({ request, onFsChanged } as unknown as ReturnType<typeof connect>, { changed, calls: request });
}

async function show(client: ReturnType<typeof fakeClient>, extra: Record<string, unknown> = {}) {
  view?.unmount();
  view = render(ChangesPanel, { client, cwd: "/p", onOpen: () => {}, ...extra });
  await settle();
  return view;
}
const rows = () => [...document.querySelectorAll("[data-testid=changed-file]")].map((b) => b.getAttribute("aria-label"));
const gitCalls = (c: { calls: ReturnType<typeof vi.fn> }, type: string) => c.calls.mock.calls.map((a) => a[0] as Record<string, unknown>).filter((m) => m.type === type);
const click = async (el: Element | null | undefined) => ((el as HTMLElement).click(), await settle());

it("lists changed files with whole-file +N -N and opens the selected one in the editor", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "src/a.ts", added: 1, removed: 1 }, { status: "M", path: "b.ts", added: 1, removed: 1 }]), at: { [`${BASE}:src/a.ts`]: "a = 1\n", [`${BASE}:b.ts`]: "x = 1\n" } };
  const client = fakeClient({ "/p/src/a.ts": "a = 2\nb\n", "/p/b.ts": "x = 9\n" }, git);
  const onOpen = vi.fn();
  await show(client, { onOpen });
  expect(document.body.textContent).toContain("2 files");
  expect(rows()).toEqual(["Modified src/a.ts, +1 -1", "Modified b.ts, +1 -1"]);
  expect(document.querySelector("[data-testid=changed-file]")!.getAttribute("aria-current")).toBe("true");
  await click(document.querySelectorAll("[data-testid=changed-file]")[1]);
  expect(q("file-diff")!.textContent).toContain("b.ts");
  await click(q("open-in-editor"));
  expect(onOpen).toHaveBeenCalledWith("/p/b.ts");
});

it("re-reads a listed file changed outside the session (fs.changed)", async () => {
  saveDiffMode("uncommitted");
  const disk: Record<string, string> = { "/p/a.ts": "a = 2\n" };
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts" }]), at: { [`${BASE}:a.ts`]: "a = 1\n" } };
  const client = fakeClient(disk, git);
  await show(client);
  expect(rows()).toEqual(["Modified a.ts, +1 -1"]);
  disk["/p/a.ts"] = "a = 2\nbash\n";
  client.changed("/p/other.ts");
  await settle();
  expect(rows()).toEqual(["Modified a.ts, +1 -1"]);
  client.changed("/p/a.ts");
  await settle();
  await settle();
  expect(rows()).toEqual(["Modified a.ts, +2 -1"]);
});

it("desktop defaults to split; the unified/split choice is kept per browser across remounts", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 1 }]), at: { [`${BASE}:a.ts`]: "a = 1\n" } };
  const client = fakeClient({ "/p/a.ts": "a = 2\n" }, git);
  const pressed = (s: string) => q(`diff-${s}`)!.getAttribute("aria-pressed");
  await show(client);
  expect([pressed("unified"), pressed("split")]).toEqual(["false", "true"]);
  expect(q("file-diff")!.getAttribute("data-diff-style")).toBe("split");
  await click(q("diff-unified"));
  await show(client);
  expect([pressed("unified"), pressed("split")]).toEqual(["true", "false"]);
});

it("below md: an accordion of the files, each diff unified under its row; Expand all / Collapse all; no filter", async () => {
  saveDiffMode("uncommitted");
  narrow = true;
  localStorage.setItem("agent-deck.diffStyle", "split");
  const git = { status: REPO, diff: D([{ status: "M", path: "README.md", added: 1, removed: 1 }, { status: "A", path: "src/u.js", added: 1, removed: 0 }]), at: { [`${BASE}:README.md`]: "a = 1\n" } };
  const client = fakeClient({ "/p/src/u.js": "n\n", "/p/README.md": "a = 2\n" }, git);
  await show(client);
  const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("[data-testid=changed-file]")];
  expect(buttons().map((b) => b.textContent!.replace(/\s+/g, ""))).toEqual(["README.md+1-1", "src/u.jsAdded+1-0"]);
  expect(buttons().map((b) => b.querySelector("svg[data-icon]")?.getAttribute("data-icon"))).toEqual(["Readme", "Javascript"]);
  expect(q("file-diff")).toBeNull();
  expect(q("changes-filter")).toBeNull();
  expect(q("changes-filter-toggle")).toBeNull();
  await click(buttons()[1]);
  expect(buttons().map((b) => b.getAttribute("aria-expanded"))).toEqual(["false", "true"]);
  expect(document.querySelectorAll("[data-testid=file-diff]")).toHaveLength(1);
  expect(q("file-diff")!.getAttribute("data-diff-style")).toBe("unified");
  const all = () => q("expand-all")!;
  expect(all().textContent!.trim()).toBe("Expand all");
  await click(all());
  expect(document.querySelectorAll("[data-testid=file-diff]")).toHaveLength(2);
  expect(all().textContent!.trim()).toBe("Collapse all");
  await click(all());
  expect(document.querySelectorAll("[data-testid=file-diff]")).toHaveLength(0);
});

it("wide: single-child folders compact into one row; the list view shows files by path, kept per browser", async () => {
  saveDiffMode("branch");
  const git = {
    status: REPO,
    diff: D([{ status: "M", path: "z.md", added: 1, removed: 1 }, { status: "M", path: "a/b/c/y.ts", added: 1, removed: 1 }, { status: "M", path: "a/b/c/x.ts", added: 1, removed: 1 }]),
    at: { [`${BASE}:z.md`]: "z = 1\n", [`${BASE}:a/b/c/y.ts`]: "y = 1\n", [`${BASE}:a/b/c/x.ts`]: "x = 1\n" },
  };
  const client = fakeClient({ "/p/a/b/c/x.ts": "x = 2\n", "/p/a/b/c/y.ts": "y = 2\n", "/p/z.md": "z = 2\n" }, git);
  await show(client);
  const list = () => [...document.querySelectorAll<HTMLElement>("ul[aria-label='Changed files'] button")].map((b) => `${b.style.paddingLeft}|${b.textContent!.trim()}`);
  expect(list()).toEqual(["8px|a/b/c", "24px|x.ts", "24px|y.ts", "8px|z.md"]);
  expect(q("changes-list-view")!.getAttribute("aria-label")).toBe("View as list");
  await click(q("changes-list-view"));
  expect(list()).toEqual(["8px|a/b/c/x.ts", "8px|a/b/c/y.ts", "8px|z.md"]);
  expect(localStorage.getItem("agent-deck.changesListView")).toBe("list");
  await show(client);
  expect(q("changes-list-view")!.getAttribute("aria-pressed")).toBe("true");
  expect(list()).toHaveLength(3);
});

it("wide: the file sidebar resizes by arrow keys on its separator (kept per browser), not cycling files; double click restores the default width", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 1 }, { status: "M", path: "b.ts", added: 1, removed: 1 }]), at: { [`${BASE}:a.ts`]: "a = 1\n", [`${BASE}:b.ts`]: "b = 1\n" } };
  const client = fakeClient({ "/p/a.ts": "a = 2\n", "/p/b.ts": "b = 2\n" }, git);
  await show(client);
  const sep = () => q("changes-list-resizer")!;
  const list = () => sep().previousElementSibling as HTMLElement;
  const header = () => q("file-diff-header")!.textContent;
  expect(sep().getAttribute("aria-label")).toBe("Resize file list");
  const before = header();
  sep().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  await settle();
  expect(list().style.width).toMatch(/^min\(272px, /);
  expect(header()).toBe(before);
  await show(client);
  expect(list().style.width).toMatch(/^min\(272px, /);
  sep().dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  await settle();
  expect(list().style.width).toBe("");
});

it("previous/next buttons and the arrow keys cycle the selected file, not while typing", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 1 }, { status: "M", path: "b.ts", added: 1, removed: 1 }]), at: { [`${BASE}:a.ts`]: "a = 1\n", [`${BASE}:b.ts`]: "b = 1\n" } };
  const client = fakeClient({ "/p/a.ts": "a = 2\n", "/p/b.ts": "b = 2\n" }, git);
  await show(client);
  expect(q("file-position")!.textContent).toBe("1/2");
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
  await settle();
  expect(q("file-position")!.textContent).toBe("2/2");
  await click(q("changes-filter-toggle"));
  const filter = q<HTMLInputElement>("changes-filter")!;
  filter.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
  await settle();
  expect(q("file-position")!.textContent).toBe("2/2");
  await click(document.querySelector("button[aria-label='Previous file']"));
  expect(q("file-position")!.textContent).toBe("1/2");
});

it("filter is a search icon by default; clicking reveals and focuses the input; Escape clears and collapses it", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 1 }, { status: "M", path: "b.ts", added: 1, removed: 1 }]), at: { [`${BASE}:a.ts`]: "a = 2\n", [`${BASE}:b.ts`]: "b = 2\n" } };
  const client = fakeClient({ "/p/a.ts": "a = 2\n", "/p/b.ts": "b = 2\n" }, git);
  await show(client);
  expect(q("changes-filter")).toBeNull();
  const toggle = q("changes-filter-toggle")!;
  expect(toggle.querySelector("svg")).not.toBeNull();
  await click(toggle);
  const input = q<HTMLInputElement>("changes-filter")!;
  expect(document.activeElement).toBe(input);
  await typeInto(input, "b");
  expect(rows()).toEqual(["Modified b.ts, +1 -1"]);
  // A non-empty filter stays visible when it loses focus.
  input.blur();
  await settle();
  expect(q("changes-filter")).not.toBeNull();
  // Escape clears the filter and collapses back to the search icon.
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await settle();
  expect(q("changes-filter")).toBeNull();
  expect(q("changes-filter-toggle")).not.toBeNull();
  expect(rows()).toHaveLength(2);
  // Blurring an empty input collapses it too.
  await click(q("changes-filter-toggle"));
  q<HTMLInputElement>("changes-filter")!.blur();
  await settle();
  expect(q("changes-filter")).toBeNull();
});

it("shows an empty state without changes", async () => {
  await show(fakeClient({}));
  expect(q("changes-empty")!.textContent).toContain("No changes");
});

// ---- Diff modes ----
const BASE = "b".repeat(40);
const D = (files: GitDiff["files"], extra: Partial<GitDiff> = {}): GitDiff => ({ prefix: "", base: BASE, files, ...extra });
const REPO: GitStatus = { branch: "main", added: 0, removed: 0 };

it("Uncommitted lists git.diff files with kinds and +N -N; the diff is HEAD (git.fileAt) against the disk (fs.read)", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "src/a.ts", added: 1, removed: 1 }, { status: "A", path: "new.ts", added: 2, removed: 0 }, { status: "D", path: "old.ts", added: 0, removed: 3 }]), at: { [`${BASE}:src/a.ts`]: "a = 1\n", [`${BASE}:old.ts`]: "o\n" } };
  const client = fakeClient({ "/p/src/a.ts": "a = 2\n", "/p/new.ts": "x\ny\n" }, git);
  await show(client);
  expect(q("diff-mode")!.textContent).toContain("Uncommitted");
  expect(rows()).toEqual(["Modified src/a.ts, +1 -1", "Added new.ts, +2 -0", "Deleted old.ts, +0 -3"]);
  expect(gitCalls(client, "git.diff")).toEqual([{ type: "git.diff", cwd: "/p", base: "head" }]);
  expect(gitCalls(client, "git.fileAt")).toEqual([{ type: "git.fileAt", cwd: "/p", hash: BASE, path: "src/a.ts" }]);
});

it("GH-610 an untracked addition shows U (Untracked, text-destructive), an indexed new file A (Added, text-success)", { tags: ["regression"] }, async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "A", path: "tracked.ts", added: 1, removed: 0 }, { status: "A", path: "loose.ts", added: 1, removed: 0, untracked: true }]) };
  await show(fakeClient({ "/p/tracked.ts": "x\n", "/p/loose.ts": "y\n" }, git));
  expect(rows()).toEqual(["Untracked loose.ts, +1 -0", "Added tracked.ts, +1 -0"]);
  const badge = (i: number) => document.querySelectorAll<HTMLElement>("[data-testid=change-badge]")[i]!;
  expect([badge(0).textContent!.trim(), badge(0).title, badge(0).className.includes("text-destructive")]).toEqual(["U", "Untracked", true]);
  expect([badge(1).textContent!.trim(), badge(1).title, badge(1).className.includes("text-success")]).toEqual(["A", "Added", true]);
});

it("Uncommitted: each file has a checkbox, a commit sends only the checked ones (a rename: both sides), then the list reads again", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 0 }, { status: "R", path: "n.ts", oldPath: "o.ts", added: 0, removed: 0 }, { status: "M", path: "c.ts", added: 1, removed: 0 }]), at: { [`${BASE}:a.ts`]: "a\n", [`${BASE}:o.ts`]: "same\n", [`${BASE}:c.ts`]: "c\n" } };
  const client = fakeClient({ "/p/a.ts": "a2\n", "/p/n.ts": "same\n", "/p/c.ts": "c2\n" }, git);
  await show(client);
  const boxes = () => [...document.querySelectorAll<HTMLInputElement>("[data-testid=commit-check]")];
  expect(boxes()).toHaveLength(3);
  expect(boxes().every((b) => !b.checked)).toBe(true);
  expect(q<HTMLButtonElement>("commit-button")!.disabled).toBe(true);
  await click(boxes().find((b) => b.dataset.path === "/p/n.ts"));
  const ta = q<HTMLTextAreaElement>("commit-message")!;
  ta.value = "rename it";
  ta.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
  await click(q("commit-button"));
  await settle();
  expect(gitCalls(client, "git.commitFiles")).toEqual([{ type: "git.commitFiles", cwd: "/p", paths: ["n.ts", "o.ts"], message: "rename it" }]);
  expect(gitCalls(client, "git.diff").length).toBeGreaterThanOrEqual(2);
  expect(boxes().every((b) => !b.checked)).toBe(true);
  expect(q("changes-op-result")!.textContent).toContain("Committed abcdef1");
});

it("Uncommitted: a folder checkbox checks every file under it, shows mixed as indeterminate, and clears them", async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "src/a.ts", added: 1, removed: 0 }, { status: "M", path: "src/b.ts", added: 1, removed: 0 }, { status: "M", path: "c.ts", added: 1, removed: 0 }]), at: { [`${BASE}:src/a.ts`]: "a\n", [`${BASE}:src/b.ts`]: "b\n", [`${BASE}:c.ts`]: "c\n" } };
  await show(fakeClient({ "/p/src/a.ts": "a2\n", "/p/src/b.ts": "b2\n", "/p/c.ts": "c2\n" }, git));
  const folder = () => document.querySelector<HTMLInputElement>("[data-testid=commit-check-folder][data-path=src]")!;
  const box = (p: string) => document.querySelector<HTMLInputElement>(`[data-testid=commit-check][data-path='${p}']`)!;
  await click(box("/p/src/a.ts"));
  expect(folder().indeterminate).toBe(true);
  await click(folder());
  expect([box("/p/src/a.ts").checked, box("/p/src/b.ts").checked, box("/p/c.ts").checked]).toEqual([true, true, false]);
  expect(folder().checked).toBe(true);
  await click(folder());
  expect([box("/p/src/a.ts").checked, box("/p/src/b.ts").checked]).toEqual([false, false]);
});

it("a git default in a non-git cwd falls back to session changes and says why", async () => {
  saveDiffMode("uncommitted");
  await show(fakeClient({ "/p/a.ts": "a = 2\n" }));
  expect(q("changes-not-git")!.textContent!.trim()).toBe("Not a git repository: showing session changes.");
  expect(rows()).toEqual([]);
  expect(q("changes-empty")!.textContent).toContain("No changes in this session yet.");
});

const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag} ${i}\n`).join("");

// 20k lines of diff in jsdom can exceed 20 s on the 2-vCPU CI runner.
it("a rewritten 20000-line file shows a large-diff notice at once; Load anyway draws the diff", { tags: ["regression"], timeout: 60000 }, async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "big.ts", added: 20000, removed: 20000 }]), at: { [`${BASE}:big.ts`]: lines(20000, "old") } };
  const t0 = performance.now();
  await show(fakeClient({ "/p/big.ts": lines(20000, "new") }, git));
  expect(q("large-diff")!.textContent).toContain("20000 added and 20000 removed");
  expect(document.querySelector("diffs-container")).toBeNull();
  expect(performance.now() - t0).toBeLessThan(3000);
  await click(q("load-large-diff"));
  await vi.waitFor(() => expect(document.querySelector("diffs-container")).not.toBeNull(), { timeout: 10000 });
  expect(q("large-diff")).toBeNull();
});

it("3000 changed files mount only the rows near the viewport; Show changes of a far file selects and renders it", { tags: ["regression"] }, async () => {
  saveDiffMode("uncommitted");
  const files = Array.from({ length: 3000 }, (_, i) => ({ status: "M" as const, path: `d${String(i % 100).padStart(2, "0")}/f${String(i).padStart(4, "0")}.ts`, added: 1, removed: 0 }));
  const git = { status: REPO, diff: D(files) };
  const client = fakeClient(Object.fromEntries(files.map((f) => [`/p/${f.path}`, "x\n"])), git);
  const v = await show(client);
  expect(document.querySelectorAll("[data-testid=changed-file]").length).toBeLessThan(100);
  expect(q("changes-panel")!.textContent).toContain("3000");
  // Not the very last row: jsdom has no scroll height, which the virtualizer needs to place the end.
  const last = "/p/d50/f2150.ts";
  // jsdom has no layout and no Element.scrollTo: the list gets a height, and scrolling moves scrollTop and tells the virtualizer.
  const proto = HTMLElement.prototype as { scrollTo?: unknown };
  const sizes = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(93000);
  const clientH = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(768);
  proto.scrollTo = function (this: HTMLElement, o?: ScrollToOptions) {
    Object.defineProperty(this, "scrollTop", { value: o?.top ?? 0, configurable: true, writable: true });
    this.dispatchEvent(new Event("scroll"));
  };
  (v.props as { reveal?: unknown }).reveal = { path: last, seq: 1 };
  await settle();
  await vi.waitFor(() => expect(document.querySelector(`[data-testid=changed-file][data-path='${last}']`)?.getAttribute("aria-current")).toBe("true"));
  expect(document.querySelectorAll("[data-testid=changed-file]").length).toBeLessThan(100);
  expect(q("file-diff")!.textContent).toContain("f2150.ts");
  delete proto.scrollTo;
  sizes.mockRestore();
  clientH.mockRestore();
});

it("a Side changes panel sends git.status, git.diff and fs.read with its explicit Side", async () => {
  saveDiffMode("uncommitted");
  const client = fakeClient({ "/p/a.ts": "a = 2\n" }, { status: { branch: "main", added: 0, removed: 0 }, diff: { prefix: "", base: "b".repeat(40), files: [{ status: "M", path: "a.ts", added: 1, removed: 1 }] } });
  await show(client, { side: "wsl:Ubuntu" });
  const msgs = client.calls.mock.calls.map((a) => a[0] as Record<string, unknown>);
  for (const type of ["git.status", "git.diff", "fs.read"]) {
    const calls = msgs.filter((m) => m.type === type);
    expect(calls.length, type).toBeGreaterThan(0);
    expect(calls.every((m) => m.side === "wsl:Ubuntu"), type).toBe(true);
  }
});


class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  private listeners = new Map<string, ((ev: unknown) => void)[]>();
  onSend: ((msg: Record<string, unknown>) => void) | undefined;
  constructor(public url: string, public protocols?: string | string[]) {}
  addEventListener(type: string, fn: (ev: unknown) => void) {
    const l = this.listeners.get(type) ?? [];
    l.push(fn);
    this.listeners.set(type, l);
  }
  send(data: string) {
    this.onSend?.(JSON.parse(data));
  }
  close() {
    this.readyState = FakeSocket.CLOSED;
  }
  fire(type: "open" | "close" | "message", ev: Record<string, unknown> = {}) {
    if (type === "open") this.readyState = FakeSocket.OPEN;
    if (type === "close") this.readyState = FakeSocket.CLOSED;
    for (const fn of this.listeners.get(type) ?? []) fn({ type, ...ev });
  }
}

function scriptedDaemon(initialDisk: string) {
  const sockets: FakeSocket[] = [];
  class Socket extends FakeSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols);
      sockets.push(this);
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  const fsReads: { path?: string; side?: string }[] = [];
  const gitDiffs: Record<string, unknown>[] = [];
  let disk = initialDisk;
  let mtime = 1;
  const client = connect({ url: "ws://127.0.0.1:4280/ws", token: "", wakeEvents: () => () => {}, fsChangedWindowMs: 100 });
  const sock = sockets[0]!;
  const reply = (msg: Record<string, unknown>, result: unknown) => queueMicrotask(() => sock.fire("message", { data: JSON.stringify({ type: "reply", reqId: msg.reqId, result }) }));
  sock.onSend = (msg: Record<string, unknown>) => {
    switch (msg.type) {
      case "fs.watch":
        return reply(msg, { watching: msg.paths ?? [] });
      case "fs.read":
        fsReads.push({ path: String(msg.path), side: msg.side as string | undefined });
        return reply(msg, { content: msg.path === "/p/a.ts" ? disk : "a = 1\n", mtime });
      case "fs.list":
        return reply(msg, { entries: [] });
      case "git.status":
        return reply(msg, { status: { branch: "main", added: 0, removed: 0 } });
      case "git.diff":
        gitDiffs.push(msg);
        return reply(msg, { diff: { prefix: "", base: "b".repeat(40), files: [{ status: "M", path: "a.ts" }] } });
      case "git.operation":
        return reply(msg, { operation: null });
      case "git.fileAt":
        return reply(msg, { content: "a = 1\n" });
      case "git.log":
        return reply(msg, { log: { commits: [], more: false, branches: ["refs/heads/main"] } });
      default:
        return reply(msg, {});
    }
  };
  sock.fire("open");
  return { client, sock, fsReads, gitDiffs, setDisk: (d: string) => ((disk = d), mtime++) };
}

const realTick = () => new Promise<void>((r) => (globalThis as unknown as { setImmediate: (cb: () => void) => void }).setImmediate(r));
const flushAll = async () => {
  for (let i = 0; i < 10; i++) {
    flushSync();
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    await realTick();
    await Promise.resolve();
  }
};

it("a 1s burst of 50 fs.changed frames coalesces editor reads and gitNudge to 100 ms windows and converges to the latest disk content", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const daemon = scriptedDaemon("v0\n");
    const store = createEditorStore(() => daemon.client);
    await store.open("/p/a.ts", { cwd: "/p", preview: false });
    const el = document.body.appendChild(document.createElement("div"));
    const root = createRoot(el);
    root.render(FileEditorHost, { client: daemon.client, cwd: "/p", editors: store, sync: true });
    await flushAll();
    const readsBefore = daemon.fsReads.filter((m) => m.path === "/p/a.ts").length;
    const nudgeBefore = store.get().gitNudge;
    for (let i = 1; i <= 50; i++) {
      daemon.setDisk(`v${i}\n`);
      daemon.sock.fire("message", { data: JSON.stringify({ type: "fs.changed", path: "/p/a.ts", mtime: i }) });
      if (i % 5 === 0) {
        await flushAll();
        await vi.advanceTimersByTimeAsync(100);
        await flushAll();
      }
    }
    const readsDelta = daemon.fsReads.filter((m) => m.path === "/p/a.ts").length - readsBefore;
    expect(readsDelta).toBeGreaterThan(0);
    expect(readsDelta).toBeLessThanOrEqual(10);
    expect(store.get().gitNudge - nudgeBefore).toBeLessThanOrEqual(10);
    expect(store.get().tabs[editorKey("local", "/p/a.ts")]!.disk).toBe("v50\n");
    root.render(null);
    await flushAll();
    el.remove();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("a 1s burst of 50 fs.changed frames merges Changes git.diff into 100 ms windows without fresh reads and converges to the latest disk state", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  saveDiffMode("uncommitted");
  try {
    const daemon = scriptedDaemon("a = 1\nx\n");
    const el = document.body.appendChild(document.createElement("div"));
    const root = createRoot(el);
    root.render(ChangesPanel, { client: daemon.client, cwd: "/p", onOpen: () => {} });
    await flushAll();
    await flushAll();
    expect(daemon.gitDiffs.length).toBeGreaterThan(0);
    const diffsBefore = daemon.gitDiffs.length;
    for (let i = 1; i <= 50; i++) {
      daemon.setDisk(`a = 1\n${"x\n".repeat(i)}`);
      daemon.sock.fire("message", { data: JSON.stringify({ type: "fs.changed", path: "/p/a.ts", mtime: i }) });
      if (i % 5 === 0) {
        await flushAll();
        await vi.advanceTimersByTimeAsync(100);
        await flushAll();
      }
    }
    const added = daemon.gitDiffs.slice(diffsBefore);
    expect(added.length).toBeGreaterThan(0);
    expect(added.length).toBeLessThanOrEqual(10);
    expect(added.every((m) => m.fresh === undefined)).toBe(true);
    await flushAll();
    expect(document.querySelector("[data-testid=changed-file]")?.getAttribute("aria-label")).toContain("+50 -0");

    // An explicit window focus refreshes once with fresh:true.
    window.dispatchEvent(new Event("focus"));
    await flushAll();
    expect(daemon.gitDiffs.at(-1)!.fresh).toBe(true);

    root.render(null);
    await flushAll();
    el.remove();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("re-reads the changed file when it changes one more time (live)", async () => {
  saveDiffMode("uncommitted");
  const disk: Record<string, string> = { "/p/a.ts": "a = 2\n" };
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts" }]), at: { [`${BASE}:a.ts`]: "a = 1\n" } };
  const client = fakeClient(disk, git);
  await show(client);
  expect(rows()).toEqual(["Modified a.ts, +1 -1"]);
  disk["/p/a.ts"] = "a = 2\nc\n";
  client.changed("/p/a.ts");
  await vi.waitFor(() => expect(rows()).toEqual(["Modified a.ts, +2 -1"]), { timeout: 1000 });
});

it("a changed active file reads only that file, not every changed file", { tags: ["regression"] }, async () => {
  saveDiffMode("uncommitted");
  const git = { status: REPO, diff: D([{ status: "M", path: "a.ts", added: 1, removed: 1 }, { status: "M", path: "b.ts", added: 1, removed: 1 }]), at: { [`${BASE}:a.ts`]: "a = 1\n", [`${BASE}:b.ts`]: "b = 1\n" } };
  const client = fakeClient({ "/p/a.ts": "a = 2\n", "/p/b.ts": "b = 2\n" }, git);
  await show(client);
  const reads = () => gitCalls(client, "fs.read").map((m) => m.path);
  expect(reads()).toEqual(["/p/a.ts"]);
  // A new result for the active file A reads A only (the other changed file is not on screen / not read).
  client.changed("/p/a.ts");
  await vi.waitFor(() => expect(reads()).toEqual(["/p/a.ts", "/p/a.ts"]), { timeout: 1000 });
  await click(document.querySelectorAll("[data-testid=changed-file]")[1]);
  await vi.waitFor(() => expect(reads()).toEqual(["/p/a.ts", "/p/a.ts", "/p/b.ts"]), { timeout: 1000 });
});
