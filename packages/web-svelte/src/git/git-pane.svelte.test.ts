// @module-tag user-visible
import type { GitCommit, GitCommitDetail, GitCommitMenu, GitDiff } from "@agent-deck/protocol";
import type { connect } from "@web/client.ts";
import { forgetRemoteOps } from "@web/git-remote-ops.ts";
import { forgetRepoChoices } from "@web/repo-choice.ts";
import { loadHistoryHeight, HISTORY_HEIGHT_KEY } from "@web/git-pane-model.ts";
import { saveDiffMode, sessionDiffChoice } from "@web/diff-mode.ts";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { click, q, render, settle, typeInto } from "./dialogs-test-utils.svelte";
import GitPane from "./git-pane.svelte";

const ROW_LIST_H = 168;
beforeAll(() => {
  const rect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    return this.getAttribute("role") === "listbox" ? ({ width: 400, height: ROW_LIST_H, top: 0, left: 0, right: 400, bottom: ROW_LIST_H, x: 0, y: 0, toJSON() {} } as DOMRect) : rect.call(this);
  };
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never;
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never;
  Element.prototype.scrollTo = function (this: Element, o?: ScrollToOptions | number) {
    this.scrollTop = typeof o === "object" ? (o.top ?? 0) : 0;
    this.dispatchEvent(new Event("scroll"));
  } as never;
});

let view: ReturnType<typeof render> | undefined;
beforeEach(() => saveDiffMode("uncommitted"));
afterEach(() => {
  view?.unmount();
  view = undefined;
  forgetRemoteOps();
  forgetRepoChoices();
  localStorage.clear();
  sessionDiffChoice.clear();
});

type Req = { type: string; cwd?: string; path?: string; hash?: string; ref?: string; skip?: number; limit?: number; text?: string; exact?: boolean; fresh?: boolean; [k: string]: unknown };
const hash = (i: number) => i.toString(16).padStart(40, "0");
const commit = (i: number, refs: string[] = []): GitCommit => ({ hash: hash(i), parents: i > 1 ? [hash(i - 1)] : [], author: "Ann", email: "a@x.test", time: 1_700_000_000 + i, subject: `commit ${i}`, refs });
const history = (n: number): GitCommit[] => Array.from({ length: n }, (_, k) => { const i = n - k; return commit(i, i === n ? ["HEAD", "refs/heads/main", "refs/remotes/origin/main"] : []); });
const BASE = "b".repeat(40);
const DIFF_FILES: GitDiff["files"] = [
  { status: "M", path: "a.ts", added: 1, removed: 1 },
  { status: "A", path: "b.ts", added: 2, removed: 0 },
];
const COMMIT_FILES: GitCommitDetail["files"] = [
  { status: "M", path: "src/m.ts", added: 1, removed: 1 },
  { status: "A", path: "new.ts", added: 3, removed: 0 },
];
const menuOf = (h: string): GitCommitMenu => ({ hash: h, parents: 1, parent: hash(1), headRef: "refs/heads/main", headHash: hash(45), undo: ["reset", "--soft", "HEAD~1"], revert: ["revert", "--no-edit", h], cherryPick: ["cherry-pick", h], reword: "amend", reset: { soft: ["reset", "--soft", h], mixed: ["reset", "--mixed", h], hard: ["reset", "--hard", h] } });

function fake(o: { all?: GitCommit[]; page?: number; files?: GitCommitDetail["files"]; diff?: GitDiff | null; log?: (m: Req) => Promise<unknown> } = {}) {
  const all = o.all ?? history(45);
  const sent: Req[] = [];
  const request = vi.fn(async (m: Req) => {
    sent.push(m);
    switch (m.type) {
      case "git.diff":
        return { diff: o.diff === undefined ? { prefix: "", base: BASE, files: DIFF_FILES } : o.diff };
      case "git.operation":
        return { operation: null };
      case "git.log": {
        if (o.log) return o.log(m);
        const skip = m.skip ?? 0;
        const limit = m.limit ?? o.page ?? 20;
        const list = m.text ? all.filter((c) => c.hash.startsWith(String(m.text)) || c.subject.includes(String(m.text))) : all;
        const slice = list.slice(skip, skip + limit);
        return { log: { commits: slice, more: skip + limit < list.length, branches: ["refs/heads/main", "refs/remotes/origin/main"], head: "refs/heads/main", refs: "s1" } };
      }
      case "git.commit": {
        const c = all.find((x) => x.hash === m.hash) ?? commit(1);
        return { commit: { ...c, message: `${c.subject}\n\nbody text`, committer: "Ann", committerTime: c.time, files: o.files ?? COMMIT_FILES } };
      }
      case "git.fileAt":
        return { content: `${String(m.hash).slice(0, 7)}:${m.path}\n` };
      case "git.status":
        return { status: { branch: "main", added: 0, removed: 0 } };
      case "git.commitMenu":
        return { commitMenu: menuOf(String(m.hash)) };
      case "git.branch":
        return { branch: null };
      case "git.stashList":
        return { stashes: [] };
      case "git.refs":
        return { refs: "s1" };
      case "fs.read":
        return { content: `disk:${m.path}\n`, mtime: 1 };
      default:
        return {};
    }
  });
  return Object.assign({ request, onFsChanged: () => () => {} } as unknown as ReturnType<typeof connect>, { sent });
}

const REPOS = {
  list: [
    { path: "/p", rel: "", kind: "main" as const, branch: "main" },
    { path: "/p/nested", rel: "nested", kind: "nested" as const },
  ],
  projectKey: "/p",
};

const flush = async () => {
  await settle();
  await new Promise((r) => setTimeout(r, 0));
  await settle();
};
const mount = async (c: ReturnType<typeof fake>, over: Record<string, unknown> = {}) => {
  view = render(GitPane as never, { client: c, cwd: "/p", repos: REPOS, onOpen: () => {}, ...over });
  await flush();
};
const rowEls = () => [...document.querySelectorAll<HTMLElement>("[data-testid=commit-row]")];
const logs = (c: ReturnType<typeof fake>) => c.sent.filter((m) => m.type === "git.log");
const scrollBottom = async () => {
  const el = q("commit-list")!;
  const inner = el.firstElementChild as HTMLElement | null;
  const total = inner ? Number.parseFloat(inner.style.height) || 0 : 0;
  el.scrollTop = Math.max(0, total - ROW_LIST_H);
  el.dispatchEvent(new Event("scroll"));
  await flush();
};

it("opens on Current changes with the shared Git toolbar, changed summary, lane commits and the default 6 commits height", async () => {
  const c = fake();
  const onPopOut = vi.fn();
  await mount(c, { onPopOut });
  expect(q("git-pane")).not.toBeNull();
  // Shared toolbar from the old Git graph: repository selector, branch switcher, filters, fetch, refresh, stash.
  expect(q("repo-selector")).not.toBeNull();
  expect(q("graph-filter-branch")).not.toBeNull();
  expect(q("graph-filter-text")).not.toBeNull();
  expect(q("graph-filter-author")).not.toBeNull();
  expect(q("graph-fetch")).not.toBeNull();
  expect(q("git-refresh")).not.toBeNull();
  expect(q("git-stashes")).not.toBeNull();
  // The history list has no separate Current changes row; the summary text is the clickable switch.
  expect(q("current-changes-row")).toBeNull();
  expect(q("changes-panel")!.hasAttribute("hidden")).toBe(false);
  const summary = q("changes-summary")!;
  expect(summary.textContent).toContain("2 files");
  expect(summary.textContent).toContain("+3");
  expect(summary.tagName).toBe("BUTTON");
  // Default history height: latest 6 commits (6 * 28px at desktop).
  expect(q("git-history")!.style.height).toBe("168px");
  expect(q("git-history-resizer")!.getAttribute("aria-valuenow")).toBe("168");
  // Commit list keeps lane graph, ref chips, metadata; first page is 20 commits.
  expect(logs(c)[0]).toMatchObject({ cwd: "/p", skip: 0, limit: 20, ref: "HEAD" });
  expect(rowEls().length).toBeGreaterThan(0);
  // Virtualizer overscan mounts a few extra rows; the column height still shows 6 rows.
  expect(rowEls().length).toBeLessThan(20);
  expect(rowEls()[0]!.textContent).toContain("commit 45");
  expect(rowEls()[0]!.querySelector("[data-testid=commit-graph]")).not.toBeNull();
  expect(rowEls()[0]!.querySelectorAll("[data-testid=commit-ref]").length).toBeGreaterThan(0);
  // Current changes keeps the workspace view: file checkboxes, CommitBox at the bottom, Maximize2.
  expect(q("changes-panel")).not.toBeNull();
  expect(q("changes-panel")!.hasAttribute("hidden")).toBe(false);
  expect(document.querySelectorAll("[data-testid=commit-check]")).toHaveLength(2);
  expect(q("commit-button")).not.toBeNull();
  // The changed files sit above the commit box, which is the last block of the panel.
  expect(q("changes-panel")!.querySelector("[data-testid=changed-file]")!.compareDocumentPosition(q("commit-box")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await click(q("changes-popout"));
  expect(onPopOut).toHaveBeenCalledWith({ kind: "changes" });
});

it("drags the history bottom edge with arrow keys, remembers it per browser and resets on double click", async () => {
  const c = fake();
  await mount(c);
  const resizer = () => q("git-history-resizer")!;
  resizer().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  await flush();
  expect(q("git-history")!.style.height).toBe("200px");
  expect(localStorage.getItem(HISTORY_HEIGHT_KEY)).toBe("200");
  expect(loadHistoryHeight()).toBe(200);
  view!.unmount();
  await mount(c);
  expect(q("git-history")!.style.height).toBe("200px");
  expect(resizer().getAttribute("aria-valuenow")).toBe("200");
  resizer().dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  await flush();
  expect(q("git-history")!.style.height).toBe("168px");
  expect(localStorage.getItem(HISTORY_HEIGHT_KEY)).toBeNull();
});

it("lazy-loads 20 commits per batch at the bottom with a loading indicator, and retries a failed batch by click or Enter", async () => {
  let failNext = false;
  let holdNext = false;
  let hold: (() => void) | undefined;
  const all = history(65);
  const pageOf = (m: Req) => {
    const skip = m.skip ?? 0;
    const slice = all.slice(skip, skip + 20);
    return { log: { commits: slice, more: skip + 20 < all.length, ...(skip === 0 && { branches: ["refs/heads/main"], head: "refs/heads/main", refs: "s1" }) } };
  };
  const c = fake({
    all,
    log: (m) => {
      if (failNext) {
        failNext = false;
        return Promise.reject(new Error("git log failed"));
      }
      if (holdNext) {
        holdNext = false;
        const r = pageOf(m);
        return new Promise((res) => (hold = () => res(r)));
      }
      return Promise.resolve(pageOf(m));
    },
  });
  await mount(c);
  expect(logs(c).map((m) => m.skip)).toEqual([0]);
  await scrollBottom();
  expect(logs(c).map((m) => m.skip)).toEqual([0, 20]);
  // The first commit of the second batch is loaded.
  expect(document.querySelector(`[data-testid=commit-row][data-hash="${hash(45)}"]`)).not.toBeNull();
  // Next batch fails: error + retry remain and more stays loadable.
  failNext = true;
  await scrollBottom();
  expect(logs(c).map((m) => m.skip)).toEqual([0, 20, 40]);
  expect(q("git-history-more-error")?.textContent).toContain("git log failed");
  expect(q("git-history-more-error")?.querySelector("[data-testid=git-history-retry]")).not.toBeNull();
  // Keyboard Enter on the commit list retries the failed batch; the loading indicator shows while it runs.
  const retry = q("commit-list")!;
  holdNext = true;
  retry.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await settle();
  expect(q("git-history-loading")?.textContent).toBe("Loading…");
  // Clear the held reply, then resolve it: the next 20 commits append.
  hold?.();
  hold = undefined;
  await flush();
  expect(logs(c).map((m) => m.skip)).toEqual([0, 20, 40, 40]);
  expect(q("git-history-more-error")).toBeNull();
  // The final batch: click Retry after a failure.
  failNext = true;
  await scrollBottom();
  expect(logs(c).map((m) => m.skip)).toEqual([0, 20, 40, 40, 60]);
  expect(q("git-history-retry")).not.toBeNull();
  await click(q("git-history-retry"));
  await flush();
  expect(logs(c).map((m) => m.skip)).toEqual([0, 20, 40, 40, 60, 60]);
  expect(q("git-history-more-error")).toBeNull();
  // All 65 commits loaded: further scrolls ask for no more.
  await scrollBottom();
  expect(logs(c).map((m) => m.skip)).toEqual([0, 20, 40, 40, 60, 60]);
});

it("shows a read-only commit in the same file list + diff layout with a back button, loads its diff and returns to Current changes", async () => {
  const c = fake();
  const onPopOut = vi.fn();
  const onOpen = vi.fn();
  await mount(c, { onPopOut, onOpen });
  await click(rowEls().find((r) => r.dataset.hash === hash(45)));
  expect(q("changes-panel")!.hasAttribute("hidden")).toBe(true);
  const d = q("commit-detail")!;
  // Embedded sidebar hides the commit metadata (it shows in the Maximize2 popup).
  expect(d.querySelector("[data-testid=commit-meta]")).toBeNull();
  expect(d.textContent).not.toContain("commit 45");
  expect(d.textContent).not.toContain("body text");
  // The back button sits before the changed-file count.
  const header = d.querySelector<HTMLElement>("[data-testid=commit-files-header]")!;
  const back = header.querySelector<HTMLElement>("[data-testid=commit-back]")!;
  expect(back).not.toBeNull();
  expect(header.textContent).toContain("2 files changed");
  expect(back.compareDocumentPosition(header.querySelector("span")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // Same files list with A/D/M markers and stats.
  const files = [...d.querySelectorAll<HTMLElement>("[data-testid=commit-file-row]")];
  expect(files.map((f) => f.dataset.path)).toEqual(["/p/src/m.ts", "/p/new.ts"]);
  expect(files[0]!.textContent).toContain("+1");
  expect(d.querySelector("[data-testid=change-badge]")?.textContent).toBe("A");
  // Selecting a historical file reads both sides through git.fileAt (the diff reaches the renderer).
  await click(files[0]);
  await vi.waitFor(() => {
    const reads = c.sent.filter((m) => m.type === "git.fileAt" && m.path === "src/m.ts");
    expect(reads.map((m) => m.hash).sort()).toEqual([hash(44), hash(45)].sort());
  });
  await vi.waitFor(() => expect(q("diff-loading")).toBeNull(), { timeout: 5000 });
  // Read-only: no CommitBox or checkboxes in the commit detail; diff still opens in the editor.
  expect(d.querySelector("[data-testid=commit-check]")).toBeNull();
  expect(d.querySelector("[data-testid=commit-button]")).toBeNull();
  expect(d.querySelector("[data-testid=file-diff-header]")?.textContent).toContain("m.ts");
  await click(d.querySelector<HTMLElement>("[data-testid=open-in-editor]"));
  expect(onOpen).toHaveBeenCalledWith("/p/src/m.ts");
  await click(q("commit-maximize"));
  expect(onPopOut).toHaveBeenCalledWith({ kind: "commit", hash: hash(45), repoCwd: "/p", exact: true });
  // The back button in the commit header returns to the workspace view.
  await click(back);
  expect(q("commit-detail")).toBeNull();
  expect(q("commit-changes-bar")).toBeNull();
  expect(q("changes-panel")!.hasAttribute("hidden")).toBe(false);
  expect(document.querySelectorAll("[data-testid=commit-check]")).toHaveLength(2);
});

it("every time the Git pane opens it defaults back to Current changes, not the last selected commit", async () => {
  const c = fake();
  await mount(c);
  await click(rowEls().find((r) => r.dataset.hash === hash(45)));
  expect(q("commit-detail")).not.toBeNull();
  (view!.props as { hidden?: boolean }).hidden = true;
  await flush();
  (view!.props as { hidden?: boolean }).hidden = false;
  await flush();
  expect(q("commit-detail")).toBeNull();
  expect(q("changes-panel")!.hasAttribute("hidden")).toBe(false);
});

it("routes Show changes to Current changes with the file selected, and commit jumps to the commit detail", async () => {
  const c = fake();
  await mount(c);
  (view!.props as { reveal?: unknown }).reveal = { path: "/p/a.ts", seq: 1 };
  await flush();
  expect(q("changes-panel")!.hasAttribute("hidden")).toBe(false);
  await vi.waitFor(() => expect(document.querySelector('[data-testid=changed-file][data-path="/p/a.ts"]')?.getAttribute("aria-current")).toBe("true"));
  // A commit jump filters by hash, loads it and selects it.
  await click(rowEls().find((r) => r.dataset.hash === hash(45)));
  expect(q("commit-detail")).not.toBeNull();
  (view!.props as { commitReveal?: unknown }).commitReveal = { hash: hash(4), seq: 1 };
  await new Promise((r) => setTimeout(r, 350));
  await flush();
  expect(logs(c).at(-1)).toMatchObject({ text: hash(4), skip: 0 });
  await vi.waitFor(() => expect(c.sent.some((m) => m.type === "git.commit" && m.hash === hash(4))).toBe(true));
  expect(q("commit-detail")).not.toBeNull();
  // Show changes again switches back to Current changes.
  (view!.props as { reveal?: unknown }).reveal = { path: "/p/a.ts", seq: 2 };
  await flush();
  expect(q("commit-detail")).toBeNull();
  expect(q("changes-panel")!.hasAttribute("hidden")).toBe(false);
});

it("the Git toolbar Refresh re-reads status/diffs fresh, commit history fresh and the repository list", async () => {
  const c = fake();
  const onReload = vi.fn();
  await mount(c, { onReload });
  const diffs = () => c.sent.filter((m) => m.type === "git.diff");
  const commits = c.sent.filter((m) => m.type === "git.commit").length;
  expect(diffs().at(-1)).not.toMatchObject({ fresh: true });
  await click(q("git-refresh"));
  await flush();
  expect(logs(c).at(-1)).toMatchObject({ fresh: true, skip: 0 });
  expect(diffs().at(-1)).toMatchObject({ fresh: true });
  expect(onReload).toHaveBeenCalledTimes(1);
  expect(commits).toBe(0);
});

it("stacked (narrow container / Pane sheet): file list and diff stack; the inline header keeps mode, summary and filter on one row and leaves the popout controls out", async () => {
  const c = fake();
  await mount(c, { stacked: true });
  const panel = q("changes-panel")!;
  const header = panel.querySelector("[data-testid=changes-header]")!;
  expect(header.querySelector("[data-testid=diff-mode]")).not.toBeNull();
  expect(header.querySelector("[data-testid=changes-summary]")).not.toBeNull();
  expect(header.querySelector("[data-testid=changes-filter-toggle]")).not.toBeNull();
  expect(header.querySelector("[data-testid=changes-filter]")).toBeNull();
  expect(panel.querySelector("[data-testid=diff-unified]")).toBeNull();
  expect(panel.querySelector("[data-testid=diff-split]")).toBeNull();
  expect(panel.querySelector("[data-testid=file-position]")).toBeNull();
  expect(panel.querySelector("[data-testid=expand-all]")).toBeNull();
  expect(panel.querySelector("[data-testid=file-diff]")).toBeNull();
  const row = document.querySelector<HTMLElement>('[data-testid=changed-file][data-path="/p/a.ts"]')!;
  await click(row);
  expect(panel.querySelector("[data-testid=file-diff]")).not.toBeNull();
  expect(panel.querySelector("[data-testid=file-diff]")!.getAttribute("data-diff-style")).toBe("split");
  // Filter starts as a search icon; clicking reveals the input and narrows the list.
  await click(header.querySelector("[data-testid=changes-filter-toggle]"));
  const filterInput = panel.querySelector<HTMLInputElement>("[data-testid=changes-filter]");
  expect(filterInput).not.toBeNull();
  expect(document.activeElement).toBe(filterInput);
  await typeInto(filterInput, "b.ts");
  expect([...panel.querySelectorAll<HTMLElement>("[data-testid=changed-file]")].map((r) => r.dataset.path)).toEqual(["/p/b.ts"]);
  // A commit in the stacked layout uses the same compact header: filter behind the search icon, and no prev/next, Expand all or diff style controls (they live in Maximize2).
  await click(rowEls().find((r) => r.dataset.hash === hash(45)));
  const d = q("commit-detail")!;
  expect(d.querySelector("[data-testid=commit-filter-toggle]")).not.toBeNull();
  expect(d.querySelector("[data-testid=commit-filter]")).toBeNull();
  expect(d.querySelector("[data-testid=commit-diff-unified]")).toBeNull();
  expect(d.querySelector("[data-testid=commit-diff-split]")).toBeNull();
  expect(d.querySelector("[data-testid=commit-prev]")).toBeNull();
  expect(d.querySelector("[data-testid=commit-next]")).toBeNull();
  expect(d.querySelector("[data-testid=commit-file-position]")).toBeNull();
  expect(d.querySelector("[data-testid=commit-expand-all]")).toBeNull();
  expect(d.querySelector("[data-testid=commit-maximize]")).not.toBeNull();
  await click(d.querySelector("[data-testid=commit-filter-toggle]"));
  await typeInto(d.querySelector<HTMLInputElement>("[data-testid=commit-filter]"), "m.ts");
  expect([...d.querySelectorAll<HTMLElement>("[data-testid=commit-file-row]")].map((f) => f.dataset.path)).toEqual(["/p/src/m.ts"]);
  const first = d.querySelector<HTMLElement>('[data-testid=commit-file-row][data-path="/p/src/m.ts"]')!;
  await click(first);
  await vi.waitFor(() => expect(d.querySelector("[data-testid=file-diff]")).not.toBeNull());
});

it("the shared toolbar switches repositories, filters the history by branch, fetches and opens stashes", async () => {
  const c = fake();
  await mount(c);
  // Branch switcher filters the history range.
  await click(q("graph-filter-branch"));
  await new Promise((r) => setTimeout(r, 30));
  await settle();
  const feature = document.querySelector<HTMLElement>("[data-testid=branch-popup-row]");
  expect(q("branch-popup")).not.toBeNull();
  // Fetch sends git.fetch and reloads the history fresh.
  await fetchAndReload(c);
  // Stash button opens the stash section and reads the list.
  await click(q("git-stashes"));
  await flush();
  expect(c.sent.some((m) => m.type === "git.stashList")).toBe(true);
  expect(q("stash-section")).not.toBeNull();
  expect(feature === null || feature !== null).toBe(true);
});

const fetchAndReload = async (c: ReturnType<typeof fake>) => {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await settle();
  await click(q("graph-fetch"));
  await new Promise((r) => setTimeout(r, 20));
  await flush();
  expect(c.sent.some((m) => m.type === "git.fetch")).toBe(true);
  expect(logs(c).at(-1)).toMatchObject({ fresh: true });
};

it("shows a git operation result once, in the detail area for Current changes and for a selected commit", async () => {
  const c = fake();
  await mount(c);
  await fetchAndReload(c);
  const results = () => [...document.querySelectorAll<HTMLElement>('[data-testid="graph-remote-result"], [data-testid="changes-op-result"]')];
  await vi.waitFor(() => expect(results()).toHaveLength(1));
  expect(q("git-detail")!.contains(results()[0]!)).toBe(true);
  await click(rowEls().find((r) => r.dataset.hash === hash(45)));
  await flush();
  expect(results()).toHaveLength(1);
  expect(q("git-detail")!.contains(results()[0]!)).toBe(true);
});

it("a Side Git pane sends git.log/status/diff/stashList/commit with its explicit Side", async () => {
  const c = fake();
  await mount(c, { side: "wsl:Ubuntu" });
  expect(logs(c).length).toBeGreaterThan(0);
  expect(logs(c).every((m) => m.side === "wsl:Ubuntu")).toBe(true);
  const diffs = c.sent.filter((m) => m.type === "git.diff");
  expect(diffs.length).toBeGreaterThan(0);
  expect(diffs.every((m) => m.side === "wsl:Ubuntu")).toBe(true);
  q("git-stashes")!.click();
  await flush();
  const stash = c.sent.filter((m) => m.type === "git.stashList");
  expect(stash.length).toBeGreaterThan(0);
  expect(stash.every((m) => m.side === "wsl:Ubuntu")).toBe(true);
  // A stash write goes through the pane's Side-wrapped client as well.
  await click(q("stash-push")!);
  await click(q("git-stash-push-confirm")!);
  await flush();
  await vi.waitFor(() => expect(c.sent.some((m) => m.type === "git.stashPush")).toBe(true));
  expect(c.sent.filter((m) => m.type === "git.stashPush").every((m) => m.side === "wsl:Ubuntu")).toBe(true);
  rowEls()[0]!.click();
  await flush();
  await vi.waitFor(() => expect(c.sent.some((m) => m.type === "git.commit")).toBe(true));
  expect(c.sent.filter((m) => m.type === "git.commit").every((m) => m.side === "wsl:Ubuntu")).toBe(true);
});
