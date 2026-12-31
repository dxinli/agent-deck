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

function mount(head: string | undefined) {
  const request = vi.fn(async () => ({ branch: INFO }));
  const client = { request, onFsChanged: () => () => {} } as never;
  view = render(FetchMenu as never, {
    client,
    cwd: "/p",
    busy: false,
    notGit: false,
    onRun: vi.fn(),
    branches: ["refs/heads/main", "refs/heads/feature", "refs/remotes/origin/main"],
    ...(head && { head }),
  });
  return { request };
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
