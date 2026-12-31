// @module-tag user-visible
// Whole-shell integration of the Git pane (replaces Changes and Git graph): pane tabs, shortcuts, default view,
// history height, lazy loading, read-only commits, Maximize2 popup and entry jumps.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitCommit, GitCommitDetail, GitCommitMenu, GitDiff, SessionListItem } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { HISTORY_HEIGHT_KEY } from "@web/git-pane-model.ts";
import { forgetRemoteOps } from "@web/git-remote-ops.ts";
import { forgetRepoChoices } from "@web/repo-choice.ts";
import { press, renderApp, replies, resetFakeDaemon, sent, settle } from "./app-test-utils.svelte.ts";

vi.mock("@web/client.ts", async (orig) => ({ ...(await orig<typeof import("@web/client.ts")>()), connect: (await import("./app-fake-daemon.ts")).fakeConnect }));

const ID = "11111111-2222-3333-4444-555555555555";
const item = (id: string, title: string): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd: "/p/demo", state: "idle", title, lastActivity: 0, transcript: true });
const hash = (i: number) => i.toString(16).padStart(40, "0");
const commit = (i: number, refs: string[] = []): GitCommit => ({ hash: hash(i), parents: i > 1 ? [hash(i - 1)] : [], author: "Ann", email: "a@x.test", time: 1_700_000_000 + i, subject: `commit ${i}`, refs });
const ALL = Array.from({ length: 45 }, (_, k) => { const i = 45 - k; return commit(i, i === 45 ? ["HEAD", "refs/heads/main", "refs/remotes/origin/main"] : []); });
const BASE = "b".repeat(40);
const DIFF: GitDiff = { prefix: "", base: BASE, files: [{ status: "M", path: "a.ts", added: 1, removed: 1 }, { status: "A", path: "b.ts", added: 2, removed: 0 }] };
const COMMIT_FILES: GitCommitDetail["files"] = [{ status: "M", path: "a.ts", added: 1, removed: 1 }, { status: "A", path: "new.ts", added: 3, removed: 0 }];
const menuOf = (h: string): GitCommitMenu => ({ hash: h, parents: 1, parent: hash(44), headRef: "refs/heads/main", headHash: hash(45), undo: ["reset", "--soft", "HEAD~1"], revert: ["revert", "--no-edit", h], cherryPick: ["cherry-pick", h], reword: "amend", reset: { soft: ["reset", "--soft", h], mixed: ["reset", "--mixed", h], hard: ["reset", "--hard", h] } });
const ENT = (path: string, isDir = false) => ({ name: path.split("/").at(-1)!, path, isDir });

const LIST_H = 168;
beforeAll(() => {
  const rect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    return this.getAttribute("role") === "listbox" ? ({ width: 400, height: LIST_H, top: 0, left: 0, right: 400, bottom: LIST_H, x: 0, y: 0, toJSON() {} } as DOMRect) : rect.call(this);
  };
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never;
});

let page: ReturnType<typeof renderApp>;
const sidePanel = () => page.el.querySelector<HTMLElement>('[data-testid="side-panel"]')!;
const openSide = async () => {
  const toggle = page.el.querySelector<HTMLElement>('[data-testid="panel-toggle"]')!;
  if (toggle.getAttribute("aria-expanded") !== "true") toggle.click();
  await settle();
};
const remount = async () => {
  page.unmount();
  page = renderApp();
  await settle();
};
const changesPanel = () => page.el.querySelector<HTMLElement>('[data-testid="changes-panel"]');
const changesShown = () => !!changesPanel() && !changesPanel()!.hasAttribute("hidden");
const commitRows = () => [...page.el.querySelectorAll<HTMLElement>('[data-testid="commit-row"]')];
const logs = () => sent.filter((m) => m.type === "git.log");

beforeEach(async () => {
  resetFakeDaemon();
  clearDrafts();
  localStorage.clear();
  Object.assign(replies, {
    "session.list": { sessions: [item(ID, "Demo")], projects: ["/p/demo"] },
    "session.subscribe": { logEpoch: "e1", session: item(ID, "Demo") },
    "models.list": { models: [] },
    "terminal.list": { terminals: [] },
    "databases.list": { machine: { status: "ok", platform: "linux", sources: [] }, projects: { status: "ok", sources: [] } },
    "addons.list": { addons: [], picks: {} },
    "fs.list": (m: { path?: string }) => ({ entries: m.path === "/p/demo" ? [ENT("/p/demo/a.ts"), ENT("/p/demo/nested", true)] : m.path === "/p/demo/nested" ? [ENT("/p/demo/nested/n.ts")] : [] }),
    "fs.read": { content: "disk\n", mtime: 1 },
    "git.repos": { repos: [{ path: "/p/demo", rel: "", kind: "main", branch: "main" }, { path: "/p/demo/nested", rel: "nested", kind: "nested" }] },
    "git.status": { status: { branch: "main", added: 0, removed: 0 } },
    "git.diff": { diff: DIFF },
    "git.operation": { operation: null },
    "git.log": (m: { skip?: number; limit?: number; text?: string }) => {
      const skip = m.skip ?? 0;
      const limit = m.limit ?? 20;
      const list = m.text ? ALL.filter((c) => c.hash.startsWith(String(m.text)) || c.subject.includes(String(m.text))) : ALL;
      return { log: { commits: list.slice(skip, skip + limit), more: skip + limit < list.length, ...(skip === 0 && { branches: ["refs/heads/main", "refs/remotes/origin/main"], head: "refs/heads/main", refs: "s1" }) } };
    },
    "git.commit": (m: { hash?: string }) => { const c = ALL.find((x) => x.hash === m.hash) ?? commit(1); return { commit: { ...c, message: `${c.subject}\n\nbody text`, committer: "Ann", committerTime: c.time, files: COMMIT_FILES } }; },
    "git.fileAt": { content: "before\n" },
    "git.commitMenu": (m: { hash?: string }) => ({ commitMenu: menuOf(String(m.hash)) }),
    "git.branch": { branch: null },
    "git.stashList": { stashes: [] },
    "git.refs": { refs: "s1" },
    "git.fetch": { remote: { output: "", refs: null } },
  });
  location.hash = `#${ID}`;
  page = renderApp();
  await settle();
});
afterEach(() => {
  page.unmount();
  window.dispatchEvent(new Event("pagehide"));
  forgetRemoteOps();
  forgetRepoChoices();
  localStorage.clear();
  sessionStorage.clear();
});

describe("Git pane in the workbench shell", () => {
  it("Side panel has the single Git pane instead of Changes and Git graph; pane.git and mod+shift+g open it on Current changes, no old commands or mod+shift+h", async () => {
    await openSide();
    const tabs = [...sidePanel().querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]')].map((t) => t.dataset.paneTab);
    expect.soft(tabs, "tabs").toEqual(["files", "git", "work"]);
    expect.soft(page.el.querySelector('[data-testid="pane-changes"]'), "page.el.querySelector('[data-testid=\"pane-changes\"]')").toBeNull();
    expect.soft(page.el.querySelector('[data-testid="pane-graph"]'), "page.el.querySelector('[data-testid=\"pane-graph\"]')").toBeNull();
    // mod+shift+g opens the Git pane and lands on Current changes.
    await press({ key: "g", code: "KeyG", ctrlKey: true, shiftKey: true });
    await settle(80);
    expect.soft(sidePanel().querySelector<HTMLElement>('[data-testid="pane-git"]')?.getAttribute("aria-selected"), "sidePanel().querySelector<HTMLElement>('[data-testid=\"pane-git\"]')?.getAttribute(\"aria-selected\"").toBe("true");
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="git-pane"]')).not.toBeNull(), { timeout: 5000 });
    expect.soft(changesShown(), "starts on Current changes").toBe(true);
    expect.soft(page.el.querySelector('[data-testid="changes-summary"]')?.textContent, "summary").toContain("2 files");
    expect.soft(page.el.querySelector('[data-testid="current-changes-row"]'), "no separate Current changes row").toBeNull();
    expect.soft(page.el.querySelector('[data-testid="pane-git"]')?.textContent?.trim(), "pane tab has no count").toBe("git");
    // mod+shift+h (the old Git graph shortcut) is gone.
    const before = logs().length;
    await press({ key: "h", code: "KeyH", ctrlKey: true, shiftKey: true });
    await settle();
    expect.soft(page.el.querySelector('[data-testid="palette"]'), "page.el.querySelector('[data-testid=\"palette\"]')").toBeNull();
    expect.soft(logs().length, "logs().length").toBe(before);
    // Only pane.git exists in the palette; pane.changes and pane.graph have no aliases.
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    const ids = [...document.querySelectorAll<HTMLElement>("[data-id]")].map((e) => e.dataset.id);
    expect.soft(ids, "ids").toContain("pane.git");
    expect.soft(ids, "ids").not.toContain("pane.changes");
    expect.soft(ids, "ids").not.toContain("pane.graph");
    const text = document.querySelector('[data-testid="palette"]')!.textContent!;
    expect.soft(text, "text").toContain("Show git");
    expect.soft(text, "text").not.toContain("Show changes");
    expect.soft(text, "text").not.toContain("Show git graph");
  });

  it("old cached paneTabs values are ignored and fall back to Files", async () => {
    for (const old of ["changes", "graph", "plan", "tickets", "artifacts"]) {
      page.unmount();
      localStorage.setItem("agent-deck.paneTabs", JSON.stringify({ side: old, narrow: old }));
      page = renderApp();
      await settle();
      await openSide();
      expect.soft(sidePanel().querySelector<HTMLElement>('[data-testid="pane-files"]')?.getAttribute("aria-selected"), old).toBe("true");
    }
  });

  it("Git pane workspace: default 6 commits height, remembered drag, lazy 20, CommitBox and read-only commit; reopening returns to Current changes", async () => {
    await press({ key: "g", code: "KeyG", ctrlKey: true, shiftKey: true });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="git-pane"]')).not.toBeNull(), { timeout: 5000 });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="commit-button"]')).not.toBeNull(), { timeout: 5000 });
    expect.soft(page.el.querySelector<HTMLElement>('[data-testid="git-history"]')!.style.height, "height").toBe("168px");
    expect.soft(page.el.querySelectorAll('[data-testid="commit-check"]'), "page.el.querySelectorAll('[data-testid=\"commit-check\"]')").toHaveLength(2);
    expect.soft(logs()[0], "logs()[0]").toMatchObject({ cwd: "/p/demo", skip: 0, limit: 20, ref: "HEAD" });
    // History height drag keystroke is remembered in this browser.
    const resizer = page.el.querySelector<HTMLElement>('[data-testid="git-history-resizer"]')!;
    resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    await settle();
    expect.soft(page.el.querySelector<HTMLElement>('[data-testid="git-history"]')!.style.height, "height").toBe("200px");
    expect.soft(localStorage.getItem(HISTORY_HEIGHT_KEY), "localStorage.getItem(HISTORY_HEIGHT_KEY)").toBe("200");
    // Lazy load the next 20 commits at the bottom of the list.
    const list = page.el.querySelector<HTMLElement>('[data-testid="commit-list"]')!;
    const inner = list.firstElementChild as HTMLElement;
    list.scrollTop = Math.max(0, (Number.parseFloat(inner.style.height) || 0) - LIST_H);
    list.dispatchEvent(new Event("scroll"));
    await settle(80);
    expect.soft(logs().map((m) => m.skip), "logs().map((m) => m.skip)").toEqual([0, 20]);
    // Select a loaded commit: read-only detail with the compact header and the same files + diff layout; no CommitBox or checkboxes.
    const row = commitRows()[0]!;
    row.click();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="commit-detail"]')).not.toBeNull(), { timeout: 5000 });
    const d = page.el.querySelector<HTMLElement>('[data-testid="commit-detail"]')!;
    // Embedded sidebar hides the commit metadata and shows the back button before the file count.
    expect.soft(d.querySelector('[data-testid="commit-meta"]'), "embedded hides commit metadata").toBeNull();
    expect.soft(d.textContent, "d.textContent").not.toContain("body text");
    expect.soft(d.querySelector('[data-testid="commit-back"]'), "d.querySelector('[data-testid=\"commit-back\"]')").not.toBeNull();
    expect.soft(d.querySelector('[data-testid="commit-files-header"]')?.textContent, "commit header").toContain("2 files changed");
    expect.soft(d.querySelector('[data-testid="commit-check"]'), "d.querySelector('[data-testid=\"commit-check\"]')").toBeNull();
    expect.soft(d.querySelector('[data-testid="commit-button"]'), "d.querySelector('[data-testid=\"commit-button\"]')").toBeNull();
    expect.soft(d.querySelectorAll('[data-testid="commit-file-row"]'), "d.querySelectorAll('[data-testid=\"commit-file-row\"]')").toHaveLength(2);
    expect.soft(d.querySelector('[data-testid="file-diff-header"]')?.textContent, "d.querySelector('[data-testid=\"file-diff-header\"]')?.textContent").toContain("a.ts");
    // Switching panes and back returns to Current changes, not the last commit.
    sidePanel().querySelector<HTMLElement>('[data-testid="pane-files"]')!.click();
    await settle();
    sidePanel().querySelector<HTMLElement>('[data-testid="pane-git"]')!.click();
    await vi.waitFor(() => expect(changesShown()).toBe(true), { timeout: 5000 });
    expect.soft(page.el.querySelector('[data-testid="commit-detail"]'), "commit detail closed").toBeNull();
  });

  it("Maximize2 opens the full viewer popup for Current changes and for a selected commit, and the dragged height survives reload", async () => {
    page.unmount();
    localStorage.setItem(HISTORY_HEIGHT_KEY, "228");
    page = renderApp();
    await settle();
    await press({ key: "g", code: "KeyG", ctrlKey: true, shiftKey: true });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="git-history"]')).not.toBeNull(), { timeout: 5000 });
    expect.soft(page.el.querySelector<HTMLElement>('[data-testid="git-history"]')!.style.height, "page.el.querySelector<HTMLElement>('[data-testid=\"git-history\"]')!.style.height").toBe("228px");
    // Current changes popup.
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="changes-popout"]')).not.toBeNull(), { timeout: 5000 });
    page.el.querySelector<HTMLElement>('[data-testid="changes-popout"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="viewer-dialog"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(document.querySelector<HTMLElement>('[data-testid="viewer-dialog"]')!.dataset.kind, "document.querySelector<HTMLElement>('[data-testid=\"viewer-dialog\"]')!.dataset.kind").toBe("changes");
    document.querySelector<HTMLElement>('[data-testid="viewer-close"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="viewer-dialog"]')).toBeNull(), { timeout: 3000 });
    // Commit popup.
    await vi.waitFor(() => expect(commitRows().length).toBeGreaterThan(0), { timeout: 5000 });
    commitRows().find((r) => r.dataset.hash === hash(45))!.click();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="commit-maximize"]')).not.toBeNull(), { timeout: 5000 });
    page.el.querySelector<HTMLElement>('[data-testid="commit-maximize"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="viewer-dialog"]')).not.toBeNull(), { timeout: 3000 });
    const viewer = document.querySelector<HTMLElement>('[data-testid="viewer-dialog"]')!;
    expect.soft(viewer.dataset.kind, "viewer.dataset.kind").toBe("commit");
    await vi.waitFor(() => expect(viewer.querySelector('[data-testid="commit-detail"]')?.textContent).toContain("commit 45"), { timeout: 5000 });
    expect.soft(viewer.querySelector('[data-testid="commit-meta"]')?.textContent, "viewer.querySelector('[data-testid=\"commit-meta\"]')?.textContent").toContain(hash(45));
    // In the popup the full diff controls are available again.
    await vi.waitFor(() => expect(viewer.querySelector('[data-testid="commit-file-row"]')).not.toBeNull(), { timeout: 5000 });
    expect.soft(viewer.querySelector('[data-testid="commit-file-position"]'), "popup file position").not.toBeNull();
    expect.soft(viewer.querySelector('[data-testid="commit-prev"]'), "popup previous file").not.toBeNull();
    expect.soft(viewer.querySelector('[data-testid="commit-next"]'), "popup next file").not.toBeNull();
    expect.soft(viewer.querySelector('[data-testid="commit-diff-unified"]'), "popup unified toggle").not.toBeNull();
    expect.soft(viewer.querySelector('[data-testid="commit-filter-toggle"]'), "popup filter toggle").not.toBeNull();
  });

  it("pane.git, mod+shift+g and the palette Show git reset the Git pane to Current changes even when a commit is selected", async () => {
    await press({ key: "g", code: "KeyG", ctrlKey: true, shiftKey: true });
    await vi.waitFor(() => expect(commitRows().length).toBeGreaterThan(0), { timeout: 5000 });
    expect.soft(changesShown(), "starts on Current changes").toBe(true);
    commitRows()[0]!.click();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="commit-detail"]')).not.toBeNull(), { timeout: 5000 });
    expect.soft(changesShown(), "commit selected").toBe(false);

    // The back button in the commit header returns to Current changes.
    page.el.querySelector<HTMLElement>('[data-testid="commit-back"]')!.click();
    await vi.waitFor(() => expect(changesShown()).toBe(true), { timeout: 5000 });
    commitRows()[0]!.click();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="commit-detail"]')).not.toBeNull(), { timeout: 5000 });

    // mod+shift+g while the Git pane is already visible on a commit lands back on Current changes.
    await press({ key: "g", code: "KeyG", ctrlKey: true, shiftKey: true });
    await vi.waitFor(() => expect(changesShown()).toBe(true), { timeout: 5000 });
    expect.soft(page.el.querySelector('[data-testid="commit-detail"]'), "mod+shift+g closes the commit detail").toBeNull();

    // The palette command Show git has the same reset behavior.
    commitRows()[0]!.click();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="commit-detail"]')).not.toBeNull(), { timeout: 5000 });
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    const item = document.querySelector<HTMLElement>('[data-id="pane.git"]');
    expect.soft(item, "palette lists pane.git").not.toBeNull();
    item?.click();
    await vi.waitFor(() => expect(changesShown()).toBe(true), { timeout: 5000 });
    expect.soft(page.el.querySelector('[data-testid="commit-detail"]'), "palette Show git closes the commit detail").toBeNull();
  });

  it("Git's own toolbar Refresh re-reads status, diffs, log fresh and the repository list, and there is no global refresh", async () => {
    await press({ key: "g", code: "KeyG", ctrlKey: true, shiftKey: true });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="git-refresh"]')).not.toBeNull(), { timeout: 5000 });
    expect.soft(page.el.querySelector('[data-testid^="dock-refresh"]'), "page.el.querySelector('[data-testid^=\"dock-refresh\"]')").toBeNull();
    expect.soft(page.el.querySelector('[data-testid="pane-tabs-refresh"]'), "page.el.querySelector('[data-testid=\"pane-tabs-refresh\"]')").toBeNull();
    const diffs = () => sent.filter((m) => m.type === "git.diff").length;
    const repos = () => sent.filter((m) => m.type === "git.repos").length;
    const before = { diffs: diffs(), repos: repos(), logs: logs().length };
    page.el.querySelector<HTMLElement>('[data-testid="git-refresh"]')!.click();
    await vi.waitFor(() => expect(diffs()).toBeGreaterThan(before.diffs));
    await vi.waitFor(() => expect(repos()).toBeGreaterThan(before.repos));
    await vi.waitFor(() => expect(logs().length).toBeGreaterThan(before.logs));
    expect.soft(logs().at(-1), "logs().at(-1)").toMatchObject({ fresh: true, skip: 0 });
    await vi.waitFor(() => expect(sent.some((m) => m.type === "git.diff" && m.fresh === true)).toBe(true));
  });

  it("palette commit box opens the Git pane Current changes commit box; file tree Show changes and Show graph route to the Git pane", async () => {
    // Palette Git: Commit reveals the Git pane and focuses the Current changes commit box.
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    const commitCmd = document.querySelector<HTMLElement>('[data-id="git.commit"]')!;
    expect.soft(commitCmd, "commitCmd").not.toBeNull();
    commitCmd.click();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="pane-git"]')?.getAttribute("aria-selected")).toBe("true"), { timeout: 5000 });
    await vi.waitFor(() => expect(document.activeElement).toBe(page.el.querySelector('[data-testid="commit-message"]')), { timeout: 5000 });
    expect.soft(changesShown(), "opens on Current changes").toBe(true);
    // File tree Show changes -> Git pane Current changes with the file selected.
    await import("@/files/files-panel.svelte");
    sidePanel().querySelector<HTMLElement>('[data-testid="pane-files"]')!.click();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="tree-entry"][data-path="/p/demo/a.ts"]')).not.toBeNull(), { timeout: 5000 });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="tree-entry"][data-path="/p/demo/a.ts"] [data-testid="git-mark"]')).not.toBeNull(), { timeout: 5000 });
    page.el.querySelector<HTMLElement>('[data-testid="tree-entry"][data-path="/p/demo/a.ts"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 }));
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tree-menu-changes"]')).not.toBeNull(), { timeout: 3000 });
    document.querySelector<HTMLElement>('[data-testid="tree-menu-changes"]')!.click();
    await vi.waitFor(() => expect(sidePanel().querySelector<HTMLElement>('[data-testid="pane-git"]')?.getAttribute("aria-selected")).toBe("true"), { timeout: 5000 });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="changed-file"][data-path="/p/demo/a.ts"]')?.getAttribute("aria-current")).toBe("true"), { timeout: 5000 });
    // File tree Show graph on a repository folder -> Git pane.
    sidePanel().querySelector<HTMLElement>('[data-testid="pane-files"]')!.click();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="tree-entry"][data-path="/p/demo/nested"]')).not.toBeNull(), { timeout: 5000 });
    page.el.querySelector<HTMLElement>('[data-testid="tree-entry"][data-path="/p/demo/nested"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 }));
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tree-menu-repoGraph"]')).not.toBeNull(), { timeout: 3000 });
    document.querySelector<HTMLElement>('[data-testid="tree-menu-repoGraph"]')!.click();
    await vi.waitFor(() => expect(sidePanel().querySelector<HTMLElement>('[data-testid="pane-git"]')?.getAttribute("aria-selected")).toBe("true"), { timeout: 5000 });
    expect.soft(changesShown(), "opens on Current changes").toBe(true);
  });
});
