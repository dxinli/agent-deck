// @module-tag user-visible
import type { GitBranchInfo } from "@agent-deck/protocol";
import { askPanel } from "@web/panel-ask.ts";
import { afterEach, expect, it, vi } from "vitest";
import { click, q, render, settle, typeInto } from "./dialogs-test-utils.svelte";
import BranchPopup from "./git-branch-popup.svelte";

let view: ReturnType<typeof render> | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
});

const BRANCHES = ["refs/heads/main", "refs/heads/feature", "refs/remotes/origin/main", "refs/remotes/origin/feature"];
const REMOTE: GitBranchInfo = {
  ref: "refs/remotes/origin/feature",
  local: "a".repeat(40),
  headRef: "refs/heads/main",
  headHash: "b".repeat(40),
  merge: ["-c", "core.fsmonitor=false", "merge", "--no-edit", "origin/feature"],
  rebase: ["-c", "core.fsmonitor=false", "rebase", "refs/remotes/origin/feature"],
};

function mount(side?: string) {
  const sent: { type: string; ref?: string }[] = [];
  const request = vi.fn(async (m: { type: string; ref?: string }) => {
    sent.push(m);
    if (m.type === "git.branch") return { branch: m.ref === REMOTE.ref ? REMOTE : null };
    return {};
  });
  const client = { request, onFsChanged: () => () => {} } as never;
  const onChange = vi.fn();
  view = render(BranchPopup as never, {
    client,
    cwd: "/p",
    ...(side && { side }),
    busy: false,
    onRun: vi.fn(),
    branches: BRANCHES,
    head: "refs/heads/main",
    value: "all",
    label: "All branches",
    headLabel: "HEAD (main)",
    allLabel: "All branches",
    onChange,
  });
  return { sent, request, onChange };
}

const rows = () => [...document.querySelectorAll<HTMLElement>("[data-testid=branch-popup-row]")];
const kinds = (kind: string) => rows().filter((r) => r.dataset.kind === kind);
const labels = (kind: string) => kinds(kind).map((r) => r.textContent?.trim());
const group = (kind: string) => rows().find((r) => r.dataset.kind === kind);

it("normal branch list: Local and Remote both collapse and expand, and search opens both", async () => {
  mount();
  await settle();
  await click(q("graph-filter-branch"));
  expect(q("branch-popup")).not.toBeNull();
  // Local starts expanded; Remote starts collapsed. Both have a toggle header.
  expect(group("localGroup")).toBeTruthy();
  expect(group("remoteGroup")).toBeTruthy();
  expect(labels("local")).toEqual(["main", "feature"]);
  expect(kinds("remote")).toEqual([]);

  await click(group("localGroup"));
  expect(kinds("local")).toEqual([]);
  expect(group("localGroup")).toBeTruthy();
  await click(group("localGroup"));
  expect(labels("local")).toEqual(["main", "feature"]);

  await click(group("remoteGroup"));
  expect(labels("remote")).toEqual(["origin/main", "origin/feature"]);
  await click(group("remoteGroup"));
  expect(kinds("remote")).toEqual([]);

  // A search shows the matching branches of both groups, like the Remote group always did.
  await typeInto(q<HTMLInputElement>("branch-popup-search"), "feat");
  expect(group("localGroup")).toBeUndefined();
  expect(group("remoteGroup")).toBeUndefined();
  expect(labels("local")).toEqual(["feature"]);
  expect(labels("remote")).toEqual(["origin/feature"]);
});

it("merge picker lists Local and Remote groups, both collapsible, and merges a picked remote branch", async () => {
  const { sent } = mount();
  await settle();
  askPanel({ kind: "branch", action: "merge" });
  await new Promise((r) => setTimeout(r, 10));
  await settle();
  expect(q("branch-popup-pick")!.textContent).toContain("Merge into the current branch");
  // The current branch is not offered; Local starts expanded, Remote collapsed, and both toggle.
  expect(kinds("local").map((r) => r.textContent?.trim())).toEqual(["feature"]);
  expect(kinds("remote")).toEqual([]);
  expect(group("localGroup")).toBeTruthy();
  expect(group("remoteGroup")).toBeTruthy();

  await click(group("localGroup"));
  expect(kinds("local")).toEqual([]);
  await click(group("localGroup"));
  expect(kinds("local")).not.toEqual([]);

  await click(group("remoteGroup"));
  expect(labels("remote")).toEqual(["origin/main", "origin/feature"]);
  const remoteFeature = kinds("remote").find((r) => r.textContent?.trim() === "origin/feature")!;
  await click(remoteFeature);
  await vi.waitFor(() => expect(q("git-merge-dialog")).not.toBeNull());
  expect(sent.some((m) => m.type === "git.branch" && m.ref === REMOTE.ref)).toBe(true);
  expect(q("git-command")!.textContent).toContain("merge --no-edit origin/feature");
});

it("a Side branch popup sends git.branch with its explicit Side", async () => {
  const { sent } = mount("wsl:Ubuntu");
  await settle();
  askPanel({ kind: "branch", action: "merge" });
  await new Promise((r) => setTimeout(r, 10));
  await settle();
  await click(group("remoteGroup"));
  const remoteFeature = kinds("remote").find((r) => r.textContent?.trim() === "origin/feature")!;
  await click(remoteFeature);
  await vi.waitFor(() => expect(q("git-merge-dialog")).not.toBeNull());
  expect(sent.find((m) => m.type === "git.branch")).toMatchObject({ side: "wsl:Ubuntu", ref: REMOTE.ref });
});
