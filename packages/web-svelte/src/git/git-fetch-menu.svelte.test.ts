// @module-tag user-visible
import { afterEach, expect, it, vi } from "vitest";
import { click, q, render, settle } from "./dialogs-test-utils.svelte";
import FetchMenu from "./git-fetch-menu.svelte";

let view: ReturnType<typeof render> | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
});

const INFO = {
  ref: "refs/heads/main",
  local: "a".repeat(40),
  checkedOut: "here",
  headRef: "refs/heads/main",
  headHash: "a".repeat(40),
  push: ["-c", "core.fsmonitor=false", "push", "origin", "main"],
  why: {},
};

function mount(head: string | undefined, info: Record<string, unknown> = INFO) {
  const request = vi.fn(async () => ({ branch: info }));
  const client = { request, onFsChanged: () => () => {} } as never;
  const onRun = vi.fn();
  view = render(FetchMenu as never, {
    client,
    cwd: "/p",
    busy: false,
    notGit: false,
    onRun,
    branches: ["refs/heads/main", "refs/heads/feature", "refs/remotes/origin/main"],
    ...(head && { head }),
  });
  return { request, onRun };
}

it("Fetch has no refresh icon in front of its label", async () => {
  mount("refs/heads/main");
  await settle();
  const button = q("graph-fetch")!;
  expect(button.textContent!.trim()).toBe("Fetch");
  expect(button.querySelector("svg")).toBeNull();
});

it("Fetch actions dropdown has no branch picker: it lists the current branch's actions directly", async () => {
  mount("refs/heads/main");
  await settle();
  await click(q("graph-fetch-menu"));
  expect(q("graph-fetch-popover")).not.toBeNull();
  expect(q("graph-fetch-branch")).toBeNull();
  expect(q("graph-fetch-branch-search")).toBeNull();
  expect(q("graph-fetch-branch-row")).toBeNull();
  await vi.waitFor(() => expect(q("branch-push")).not.toBeNull());
  expect(q("graph-fetch-popover")!.textContent).toContain("main");
});

it("detached HEAD keeps showing that there is no branch to act on", async () => {
  mount(undefined);
  await settle();
  await click(q("graph-fetch-menu"));
  expect(q("graph-fetch-no-branch")).not.toBeNull();
});

it("Create pull request opens the host's create page in a new tab and closes the dropdown", async () => {
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  try {
    mount("refs/heads/main", { ...INFO, pullRequest: { kind: "pull", url: "https://github.com/acme/web/compare/main...main?expand=1" } });
    await settle();
    await click(q("graph-fetch-menu"));
    await vi.waitFor(() => expect(q("branch-pull-request")).not.toBeNull());
    const item = q("branch-pull-request")!;
    expect(item.textContent!.replace(/\s+/g, " ").trim()).toBe("Create pull request…");
    await click(item);
    expect(open).toHaveBeenCalledWith("https://github.com/acme/web/compare/main...main?expand=1", "_blank", "noopener,noreferrer");
    await vi.waitFor(() => expect(q("graph-fetch-popover")).toBeNull());
  } finally {
    open.mockRestore();
  }
});

it("Create merge request uses GitLab's label; a blocked entry is disabled with its reason", async () => {
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  try {
    mount("refs/heads/main", { ...INFO, pullRequest: { kind: "merge", why: "2 commits not pushed" } });
    await settle();
    await click(q("graph-fetch-menu"));
    await vi.waitFor(() => expect(q("branch-pull-request")).not.toBeNull());
    const item = q("branch-pull-request")!;
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.textContent!.replace(/\s+/g, " ").trim()).toBe("Create merge request… 2 commits not pushed");
    expect(item.getAttribute("title")).toBe("2 commits not pushed");
    await click(item);
    expect(open).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
});

const DIVERGED = {
  ...INFO,
  upstream: "origin/main",
  upstreamHash: "b".repeat(40),
  pullRebase: ["-c", "core.fsmonitor=false", "pull", "--no-recurse-submodules", "--rebase", "origin", "refs/heads/main"],
  pullMerge: ["-c", "core.fsmonitor=false", "pull", "--no-recurse-submodules", "--no-rebase", "--no-edit", "origin", "refs/heads/main"],
};

it("a branch with upstream offers explicit rebase and merge pull entries, then sends the chosen strategy", async () => {
  const { onRun } = mount("refs/heads/main", DIVERGED);
  await settle();
  await click(q("graph-fetch-menu"));
  await vi.waitFor(() => expect(q("branch-pull-rebase")).not.toBeNull());
  expect(q("branch-pull-rebase")!.textContent!.replace(/\s+/g, " ").trim()).toBe("Rebase main onto origin/main…");
  expect(q("branch-pull-merge")!.textContent!.replace(/\s+/g, " ").trim()).toBe("Merge origin/main into main…");
  await click(q("branch-pull-rebase"));
  await vi.waitFor(() => expect(q("git-pull-rebase-dialog")).not.toBeNull());
  expect(q("git-pull-rebase-dialog")!.textContent).toContain("Rebase main onto origin/main?");
  expect(q("git-command")!.textContent).toContain("pull --no-recurse-submodules --rebase origin refs/heads/main");
  await click(q("git-pull-rebase-confirm"));
  expect(onRun.mock.calls[0]![0]).toMatchObject({
    type: "git.pull",
    ref: "refs/heads/main",
    local: INFO.local,
    strategy: "rebase",
    tracking: DIVERGED.upstreamHash,
    argv: DIVERGED.pullRebase,
  });
});

it("the merge upstream pull entry confirms the merge command and sends the merge strategy", async () => {
  const { onRun } = mount("refs/heads/main", DIVERGED);
  await settle();
  await click(q("graph-fetch-menu"));
  await vi.waitFor(() => expect(q("branch-pull-merge")).not.toBeNull());
  await click(q("branch-pull-merge"));
  await vi.waitFor(() => expect(q("git-pull-merge-dialog")).not.toBeNull());
  expect(q("git-pull-merge-dialog")!.textContent).toContain("Merge origin/main into main?");
  expect(q("git-command")!.textContent).toContain("pull --no-recurse-submodules --no-rebase --no-edit origin refs/heads/main");
  await click(q("git-pull-merge-confirm"));
  expect(onRun.mock.calls[0]![0]).toMatchObject({
    type: "git.pull",
    ref: "refs/heads/main",
    local: INFO.local,
    strategy: "merge",
    tracking: DIVERGED.upstreamHash,
    argv: DIVERGED.pullMerge,
  });
});
