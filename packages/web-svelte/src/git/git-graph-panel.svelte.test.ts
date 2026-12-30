// @module-tag user-visible
import type { GitBranchInfo, GitCommit, GitCommitDetail, GitCommitMenu } from "@agent-deck/protocol";
import type { connect } from "@web/client.ts";
import { forgetRemoteOps } from "@web/git-remote-ops.ts";
import { forgetRepoChoices } from "@web/repo-choice.ts";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { click, q, render, settle, typeInto } from "./dialogs-test-utils.svelte";
import GraphPane from "./git-graph-panel-graph-pane.svelte";
import GraphPanel from "./git-graph-panel.svelte";

// jsdom has no layout: the list reports a size, so the virtualizer shows its rows.
beforeAll(() => {
  const rect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    return this.getAttribute("role") === "listbox" ? ({ width: 400, height: 500, top: 0, left: 0, right: 400, bottom: 500, x: 0, y: 0, toJSON() {} } as DOMRect) : rect.call(this);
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
afterEach(() => {
  view?.unmount();
  forgetRemoteOps();
  forgetRepoChoices();
  localStorage.clear();
});

type Req = { type: string; cwd?: string; ref?: string; hash?: string; path?: string; [k: string]: unknown };
const hash = (i: number) => i.toString(16).padStart(40, "0");
const commit = (i: number, refs: string[] = []): GitCommit => ({ hash: hash(i), parents: i > 1 ? [hash(i - 1)] : [], author: "Ann", email: "a@x.test", time: 1_700_000_000 + i, subject: `commit ${i}`, refs });
const COMMITS = [commit(3, ["HEAD", "refs/heads/main", "refs/remotes/origin/main"]), commit(2), commit(1)];
const detailOf = (c: GitCommit): GitCommitDetail => ({
  ...c,
  message: `${c.subject}\n\nbody text`,
  committer: "Ann",
  committerTime: c.time,
  files: [
    { status: "M", path: "a.txt", added: 2, removed: 1 },
    { status: "A", path: "b.txt", added: 5, removed: 0 },
  ],
});
const menuOf = (h: string): GitCommitMenu => ({
  hash: h,
  parents: 1,
  parent: hash(1),
  headRef: "refs/heads/main",
  headHash: hash(3),
  undo: ["reset", "--soft", "HEAD~1"],
  revert: ["revert", "--no-edit", h],
  cherryPick: ["cherry-pick", h],
  reword: "amend",
  reset: { soft: ["reset", "--soft", h], mixed: ["reset", "--mixed", h], hard: ["reset", "--hard", h] },
});

const branchInfoOf = (ref: string): GitBranchInfo => ({
  ref,
  local: hash(3),
  ...(ref === "refs/heads/main" ? { checkedOut: "here" as const } : {}),
  remote: "origin",
  remoteRef: "refs/heads/main",
  tracking: "refs/remotes/origin/main",
  trackingHash: hash(2),
  upstream: "origin/main",
  ahead: 1,
  behind: 0,
  push: ["push", "origin", "refs/heads/main:refs/heads/main"],
  forcePush: ["push", `--force-with-lease=refs/heads/main:${hash(2)}`, "origin", "refs/heads/main:refs/heads/main"],
  pull: ["pull", "--no-rebase", "--ff-only", "origin", "refs/heads/main"],
  headRef: "refs/heads/main",
  headHash: hash(3),
  merge: ["merge", "--no-edit", ref],
  rebase: ["rebase", ref],
});

function fake(o: { log?: unknown; stamp?: string; branches?: string[]; detached?: boolean; branchInfo?: (ref: string) => GitBranchInfo } = {}) {
  const sent: Req[] = [];
  const request = vi.fn(async (m: Req) => {
    sent.push(m);
    switch (m.type) {
      case "git.log": {
        if (o.log !== undefined) return { log: o.log };
        const text = m.text as string | undefined;
        const commits = text ? COMMITS.filter((c) => c.subject.includes(text) || c.hash.startsWith(text)) : COMMITS;
        return { log: { commits, more: false, branches: o.branches ?? ["refs/heads/main", "refs/remotes/origin/main"], ...(o.detached ? {} : { head: "refs/heads/main" }), refs: o.stamp ?? "s1" } };
      }
      case "git.refs":
        return { refs: o.stamp ?? "s1" };
      case "git.commit":
        return { commit: detailOf(COMMITS.find((c) => c.hash === m.hash)!) };
      case "git.commitMenu":
        return { commitMenu: menuOf(m.hash!) };
      case "git.branch":
        return { branch: o.branchInfo ? o.branchInfo(String(m.ref)) : branchInfoOf(String(m.ref)) };
      case "git.repos":
        return { repos: [{ path: "/p", rel: ".", kind: "main" }] };
      case "git.stashList":
        return { stashes: [] };
      default:
        return {};
    }
  });
  return Object.assign({ request, onFsChanged: () => () => {} } as unknown as ReturnType<typeof connect>, { sent });
}
const mountPanel = async (c: ReturnType<typeof fake>, over: Record<string, unknown> = {}) => {
  view = render(GraphPanel as never, { client: c, cwd: "/p", ...over });
  await settle();
};
const rowEls = () => [...document.querySelectorAll<HTMLElement>("[data-testid=commit-row]")];
const logs = (c: ReturnType<typeof fake>) => c.sent.filter((m) => m.type === "git.log");
const contextMenu = async (el: Element) => {
  el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 4, clientY: 4 }));
  await settle();
  await new Promise((r) => setTimeout(r, 30));
  await settle();
};

it("lists the commits with their ref chips, selecting one shows its message, parents and files with +N -N", async () => {
  const c = fake();
  await mountPanel(c);
  expect(rowEls()).toHaveLength(3);
  expect(rowEls()[0]!.querySelectorAll("[data-testid=commit-ref]")).toHaveLength(2);
  expect(rowEls()[0]!.querySelector("[data-testid=commit-graph]")).not.toBeNull();
  await click(rowEls()[0]!);
  expect(c.sent.find((m) => m.type === "git.commit")).toMatchObject({ cwd: "/p", hash: hash(3) });
  const details = q("commit-details")!;
  expect(details.textContent).toContain("commit 3");
  expect(details.textContent).toContain("body text");
  expect(details.textContent).toContain("2 files changed");
  const files = [...details.querySelectorAll("[data-testid=commit-file]")];
  expect(files.map((f) => f.querySelector("[data-testid=change-badge]")!.textContent)).toEqual(["M", "A"]);
  expect(files[0]!.querySelector("[data-testid=change-stats]")!.textContent).toBe("+2-1");
});

it("the toolbar Refresh reloads git.log fresh and asks the repository list to reload", async () => {
  const c = fake();
  const onRefresh = vi.fn();
  await mountPanel(c, { onRefresh });
  expect(logs(c)).toHaveLength(1);
  expect(logs(c)[0]).not.toHaveProperty("fresh");
  await click(q("graph-refresh")!);
  await settle();
  expect(logs(c)).toHaveLength(2);
  expect(logs(c)[1]).toMatchObject({ fresh: true });
  expect(onRefresh).toHaveBeenCalledTimes(1);
});

it("a text filter asks git.log with the text and hides the graph column", async () => {
  const c = fake();
  await mountPanel(c);
  await typeInto(q<HTMLInputElement>("graph-filter-text"), "commit 2");
  await new Promise((r) => setTimeout(r, 350));
  await settle();
  expect(logs(c).at(-1)).toMatchObject({ text: "commit 2" });
  expect(rowEls()).toHaveLength(1);
  expect(q("commit-graph")).toBeNull();
});

it("a null log says Not a git repository", async () => {
  await mountPanel(fake({ log: null }));
  expect(q("graph-panel")!.textContent).toContain("Not a git repository");
});

it("ArrowDown selects the next commit and sets aria-activedescendant", async () => {
  await mountPanel(fake());
  const list = q("commit-list")!;
  list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  await settle();
  expect(list.getAttribute("aria-activedescendant")).toBe(`commit-${hash(3)}`);
  list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  await settle();
  expect(list.getAttribute("aria-activedescendant")).toBe(`commit-${hash(2)}`);
});

it("a hidden panel keeps its list; shown again it asks git.refs and reloads only when the stamp changed", { tags: ["regression"] }, async () => {
  const c = fake();
  await mountPanel(c, { hidden: true });
  expect(logs(c)).toHaveLength(0);
  view!.props.hidden = false;
  await settle();
  expect(logs(c)).toHaveLength(1);
  view!.props.hidden = true;
  await settle();
  view!.props.hidden = false;
  await settle();
  expect(c.sent.filter((m) => m.type === "git.refs")).toHaveLength(2);
  expect(logs(c), "equal stamp: no second git.log").toHaveLength(1);
});

it("right click on a row offers Copy Revision Number, Cherry-Pick, Reset, Revert and (HEAD only) Undo", async () => {
  const c = fake();
  await mountPanel(c);
  await contextMenu(rowEls()[0]!);
  const menu = q("branch-menu")!;
  expect(menu).not.toBeNull();
  expect(c.sent.find((m) => m.type === "git.commitMenu")).toMatchObject({ hash: hash(3) });
  for (const id of ["commit-copy-hash", "commit-cherry-pick", "commit-reset", "commit-revert", "commit-undo", "commit-reword", "branch-new", "tag-new"]) expect(q(id, menu), id).not.toBeNull();
});

it("Revert Commit and Cherry-Pick send their request and close the commit menu", async () => {
  for (const [id, type] of [["commit-revert", "git.revert"], ["commit-cherry-pick", "git.cherryPick"]] as const) {
    const c = fake();
    await mountPanel(c);
    await contextMenu(rowEls()[0]!);
    await click(q(id));
    await new Promise((r) => setTimeout(r, 50));
    await settle();
    expect(c.sent.find((m) => m.type === type), id).toMatchObject({ hash: hash(3) });
    expect(q("branch-menu"), id).toBeNull();
    view!.unmount();
    forgetRemoteOps();
  }
});

it("right click on a local branch chip offers its actions; Push opens a dialog with the exact command and Confirm sends git.push", async () => {
  const info = { ref: "refs/heads/main", local: hash(3), checkedOut: "here", remote: "origin", tracking: "refs/remotes/origin/main", trackingHash: hash(2), headRef: "refs/heads/main", headHash: hash(3), push: ["push", "origin", "refs/heads/main:refs/heads/main"], forcePush: ["push", "--force-with-lease", "origin", "x"], pull: ["pull", "--ff-only"], ahead: 1, behind: 0 };
  const c = fake();
  const inner = c.request as unknown as (m: Req) => Promise<unknown>;
  (c as unknown as { request: unknown }).request = vi.fn(async (m: Req) => (m.type === "git.branch" ? (c.sent.push(m), { branch: info }) : inner(m)));
  await mountPanel(c);
  const chip = rowEls()[0]!.querySelector<HTMLElement>('[data-ref="refs/heads/main"]')!;
  await contextMenu(chip);
  expect(q("branch-menu-head")!.textContent).toContain("main");
  await click(q("branch-push"));
  expect(q("git-push-dialog")!.textContent).toContain("git push origin refs/heads/main:refs/heads/main");
  await click(q("git-push-confirm"));
  expect(c.sent.find((m) => m.type === "git.push")).toMatchObject({ ref: "refs/heads/main", argv: info.push });
});

it("the branch switcher groups All branches, HEAD, Local, keeps Remote collapsed; a search expands Remote and highlights the match", async () => {
  const c = fake({ branches: ["refs/heads/main", "refs/heads/feature", "refs/remotes/origin/main"] });
  await mountPanel(c);
  await click(q("graph-filter-branch"));
  await new Promise((r) => setTimeout(r, 30));
  await settle();
  const rows = () => [...document.querySelectorAll<HTMLElement>("[data-testid=branch-popup-row]")].map((r) => r.textContent!.trim());
  expect(q("branch-popup")).not.toBeNull();
  expect(rows()).toEqual(["All branches", "HEAD (main)", "main", "feature", "Remote"]);
  document.querySelector<HTMLElement>("[aria-expanded=false][role=button]")!.click();
  await settle();
  expect(rows()).toEqual(["All branches", "HEAD (main)", "main", "feature", "Remote", "origin/main"]);
  const input = q<HTMLInputElement>("branch-popup-search")!;
  await typeInto(input, "orig");
  expect(rows()).toEqual(["origin/main"]);
  expect(q("branch-popup-match")!.textContent).toBe("orig");
});

it("clicking a local branch in the switcher checks it out and keeps the graph on HEAD", async () => {
  const c = fake({ branches: ["refs/heads/main", "refs/heads/feature"] });
  await mountPanel(c);
  await click(q("graph-filter-branch"));
  await new Promise((r) => setTimeout(r, 30));
  await settle();
  const row = [...document.querySelectorAll<HTMLElement>("[data-testid=branch-popup-row]")].find((r) => r.textContent!.trim() === "feature")!;
  await click(row);
  await new Promise((r) => setTimeout(r, 50));
  await settle();
  expect(c.sent.find((m) => m.type === "git.checkout")).toMatchObject({ cwd: "/p", ref: "refs/heads/feature" });
  expect(c.sent.some((m) => m.type === "git.log" && m.ref === "refs/heads/feature")).toBe(false);
  expect(logs(c).at(-1)).toMatchObject({ ref: "HEAD" });
});

it("clicking a remote branch checks it out as a new local branch; a local branch of the same name is switched to instead", async () => {
  const c = fake({ branches: ["refs/heads/main", "refs/heads/feature", "refs/remotes/origin/feature", "refs/remotes/origin/topic"] });
  await mountPanel(c);
  const pick = async (label: string) => {
    await click(q("graph-filter-branch"));
    await new Promise((r) => setTimeout(r, 30));
    await settle();
    const group = document.querySelector<HTMLElement>("[aria-expanded=false][role=button]");
    if (group) {
      group.click();
      await settle();
    }
    const row = [...document.querySelectorAll<HTMLElement>("[data-testid=branch-popup-row]")].find((r) => r.textContent!.trim() === label)!;
    await click(row);
    await new Promise((r) => setTimeout(r, 50));
    await settle();
  };
  await pick("origin/feature");
  expect(c.sent.filter((m) => m.type === "git.checkout").at(-1)).toMatchObject({ ref: "refs/heads/feature" });
  await pick("origin/topic");
  expect(c.sent.filter((m) => m.type === "git.checkout").at(-1)).toMatchObject({ ref: "refs/remotes/origin/topic" });
});

it("All branches stays the graph's display range when a branch is switched from the switcher", async () => {
  const c = fake({ branches: ["refs/heads/main", "refs/heads/feature"] });
  await mountPanel(c);
  await click(q("graph-filter-branch"));
  await new Promise((r) => setTimeout(r, 30));
  await settle();
  const all = [...document.querySelectorAll<HTMLElement>("[data-testid=branch-popup-row]")].find((r) => r.textContent!.trim() === "All branches")!;
  await click(all);
  await settle();
  expect(logs(c).at(-1)).not.toHaveProperty("ref");
  await click(q("graph-filter-branch"));
  await new Promise((r) => setTimeout(r, 30));
  await settle();
  const feature = [...document.querySelectorAll<HTMLElement>("[data-testid=branch-popup-row]")].find((r) => r.textContent!.trim() === "feature")!;
  await click(feature);
  await new Promise((r) => setTimeout(r, 50));
  await settle();
  expect(c.sent.find((m) => m.type === "git.checkout")).toMatchObject({ ref: "refs/heads/feature" });
  expect(logs(c).at(-1)).not.toHaveProperty("ref");
});

it("Fetch sends git.fetch and the graph reloads with fresh after it", async () => {
  const c = fake();
  await mountPanel(c);
  await click(q("graph-fetch"));
  await new Promise((r) => setTimeout(r, 20));
  await settle();
  expect(c.sent.find((m) => m.type === "git.fetch")).toMatchObject({ cwd: "/p" });
  expect(logs(c).at(-1)).toMatchObject({ fresh: true });
});

const openFetchMenu = async () => {
  q("graph-fetch-menu")!.click();
  await settle();
  await new Promise((r) => setTimeout(r, 50));
  await settle();
};
const fetchItems = () => [...(q("graph-fetch-popover")?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])].map((i) => i.textContent!.replace(/\s+/g, " ").trim());
const fetchBranchRows = () => [...document.querySelectorAll<HTMLElement>("[data-testid=graph-fetch-branch-row]")].map((r) => r.textContent!.trim());
const closeFetchMenu = async () => {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await settle();
  await new Promise((r) => setTimeout(r, 300));
  await settle();
};

it("the Fetch split button labels Fetch and its chevron opens the branch actions of HEAD with a branch selector", async () => {
  const c = fake();
  await mountPanel(c);
  expect(q("graph-fetch")!.textContent).toContain("Fetch");
  await openFetchMenu();
  expect(q("graph-fetch-popover")).not.toBeNull();
  expect(q("graph-fetch-branch")!.textContent).toContain("main");
  expect(fetchItems()).toEqual(["Push", "Force push…", "Pull", "Merge into main…", "New branch from main…"]);
  expect(c.sent.filter((m) => m.type === "git.branch")).toEqual([{ type: "git.branch", cwd: "/p", ref: "refs/heads/main" }]);
});

it("the Fetch dropdown changes the branch its actions apply to and remembers the choice; remote branches offer Checkout only", async () => {
  const c = fake({ branches: ["refs/heads/main", "refs/heads/feature", "refs/remotes/origin/main"] });
  await mountPanel(c);
  await openFetchMenu();
  await click(q("graph-fetch-branch"));
  const input = q<HTMLInputElement>("graph-fetch-branch-search")!;
  expect(input).not.toBeNull();
  expect(fetchBranchRows()).toEqual(["main", "feature"]);
  await typeInto(input, "feat");
  expect(fetchBranchRows()).toEqual(["feature"]);
  await click(q("graph-fetch-branch-row"));
  expect(q("graph-fetch-branch-search")).toBeNull();
  expect(q("graph-fetch-branch")!.textContent).toContain("feature");
  expect(fetchItems()).toEqual(["Checkout", "Push", "Force push…", "Pull", "Merge into main…", "Rebase main onto feature…", "New branch from feature…"]);
  expect(c.sent.filter((m) => m.type === "git.branch").at(-1)).toMatchObject({ ref: "refs/heads/feature" });
  await click(q("graph-fetch-branch"));
  await click(q("graph-fetch-remote-group"));
  expect(fetchBranchRows()).toEqual(["main", "feature", "origin/main"]);
  await click(document.querySelector<HTMLElement>("[data-testid=graph-fetch-branch-row][data-ref='refs/remotes/origin/main']")!);
  expect(fetchItems()).toEqual(["Checkout as new local branch", "New branch from origin/main…"]);
  await closeFetchMenu();
  expect(q("graph-fetch-popover")).toBeNull();
  await openFetchMenu();
  expect(q("graph-fetch-branch")!.textContent).toContain("origin/main");
});

it("Merge into the current branch opens the picker of non-HEAD local branches and runs git.merge for the chosen one", async () => {
  const c = fake({ branches: ["refs/heads/main", "refs/heads/feature", "refs/remotes/origin/main"] });
  await mountPanel(c);
  await openFetchMenu();
  await click(q("branch-merge"));
  await new Promise((r) => setTimeout(r, 80));
  await settle();
  expect(q("branch-popup-pick")!.textContent).toContain("Merge into the current branch");
  const rows = [...document.querySelectorAll<HTMLElement>("[data-testid=branch-popup-row]")].map((r) => r.textContent!.trim());
  expect(rows).toEqual(["feature"]);
  await click(document.querySelector<HTMLElement>("[data-testid=branch-popup-row]")!);
  await new Promise((r) => setTimeout(r, 80));
  await settle();
  expect(c.sent.filter((m) => m.type === "git.branch").at(-1)).toMatchObject({ ref: "refs/heads/feature" });
  expect(q("git-merge-dialog")).not.toBeNull();
  expect(q("git-command")!.textContent).toContain("git merge --no-edit");
  await click(q("git-merge-confirm"));
  await settle();
  expect(c.sent.find((m) => m.type === "git.merge")).toMatchObject({ ref: "refs/heads/feature", headRef: "refs/heads/main" });
});

it("with detached HEAD the Fetch dropdown asks to pick a branch before showing actions", async () => {
  const c = fake({ detached: true });
  await mountPanel(c);
  await openFetchMenu();
  expect(q("graph-fetch-no-branch")!.textContent).toContain("Detached HEAD");
  expect(fetchItems()).toEqual([]);
  expect(c.sent.some((m) => m.type === "git.branch")).toBe(false);
  await click(q("graph-fetch-branch"));
  await click(document.querySelector<HTMLElement>("[data-testid=graph-fetch-branch-row][data-ref='refs/heads/main']")!);
  expect(q("graph-fetch-branch")!.textContent).toContain("main");
  expect(fetchItems()).toEqual(["Push", "Force push…", "Pull", "Merge into main…", "New branch from main…"]);
});

it("with an unborn branch the Fetch dropdown says No commits yet.", async () => {
  const c = fake({ log: { commits: [], more: false, branches: [], head: "refs/heads/main", refs: "s1" } });
  await mountPanel(c);
  await openFetchMenu();
  expect(q("graph-fetch-no-branch")!.textContent).toBe("No commits yet.");
  expect(fetchItems()).toEqual([]);
  expect(c.sent.some((m) => m.type === "git.branch")).toBe(false);
});

it("an action from the Fetch dropdown closes it and runs for the chosen branch", async () => {
  const c = fake({ branches: ["refs/heads/main", "refs/heads/feature"] });
  await mountPanel(c);
  await openFetchMenu();
  await click(q("graph-fetch-branch"));
  await click(document.querySelector<HTMLElement>("[data-testid=graph-fetch-branch-row][data-ref='refs/heads/feature']")!);
  await click(q("branch-push"));
  await new Promise((r) => setTimeout(r, 300));
  await settle();
  expect(q("graph-fetch-popover")).toBeNull();
  expect(q("git-push-dialog")).not.toBeNull();
  await click(q("git-push-confirm"));
  expect(c.sent.find((m) => m.type === "git.push")).toMatchObject({ ref: "refs/heads/feature" });
  await openFetchMenu();
  expect(q("graph-fetch-branch")!.textContent).toContain("feature");
  await click(q("branch-checkout"));
  await new Promise((r) => setTimeout(r, 300));
  await settle();
  expect(q("graph-fetch-popover")).toBeNull();
  expect(c.sent.find((m) => m.type === "git.checkout")).toMatchObject({ ref: "refs/heads/feature" });
});

it("GraphPane: without a repository list it says Loading graph… and reads nothing", async () => {
  const c = fake();
  view = render(GraphPane as never, { client: c, cwd: "/p", repos: undefined });
  await settle();
  expect(document.body.textContent).toContain("Loading graph…");
  expect(c.sent).toHaveLength(0);
});
