// @module-tag user-visible
import { afterEach, expect, it, vi } from "vitest";
import type { SessionListItem, Worktree, WorktreeStatusResult } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import type { CleanupScope } from "@web/cleanup.ts";
import CleanupDialog from "./cleanup-dialog.svelte";
import { click, q, render, settle } from "./dialogs-test-utils.svelte";

const NOW = Date.now();
const item = (id: string, cwd: string, o: Partial<SessionListItem> = {}): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd, title: id, lastActivity: NOW, transcript: true, state: "idle", ...o });
const st = (o: Partial<WorktreeStatusResult> = {}): WorktreeStatusResult => ({ checkedAt: 0, uncommitted: 0, untracked: 0, commits: 0, ahead: 0, ignored: 0, branch: "b", branchMerged: false, running: 0, safety: "safe", ...o });
const M = "/r";
const P = (n: string) => `/r/.claude/worktrees/${n}`;
const worktrees: Record<string, Worktree[]> = {
  [M]: [
    { path: M, branch: "main", main: true },
    { path: P("safe"), branch: "worktree-safe", main: false },
    { path: P("work"), branch: "worktree-work", main: false },
    { path: P("busy"), branch: "worktree-busy", main: false },
    { path: "/x/ext", branch: "feat", main: false },
  ],
};
const STATUS: Record<string, WorktreeStatusResult> = {
  [P("safe")]: st(),
  [P("work")]: st({ safety: "has_work", uncommitted: 2, ahead: 1 }),
  [P("busy")]: st({ safety: "blocked", blocked: "sessions_running", running: 1 }),
  "/x/ext": st({ branchMerged: true, ignored: 3 }),
};
const list = [item("s-safe", P("safe")), item("s-work", P("work"))];

let view: ReturnType<typeof render> | undefined;
afterEach(() => view?.unmount());

async function open(o: { scope?: CleanupScope; remove?: (m: { type: string; path?: string }) => Promise<object>; list?: SessionListItem[]; worktrees?: Record<string, Worktree[]>; side?: string } = {}) {
  const sent: Record<string, unknown>[] = [];
  const request = vi.fn(async (m: Record<string, unknown>) => {
    sent.push(m);
    if (m.type === "worktree.cached") return { statuses: {} };
    if (m.type === "worktree.status") return STATUS[m.path as string]!;
    return (o.remove ?? (async () => ({})))(m as never);
  });
  const onClose = vi.fn();
  const onDone = vi.fn();
  const onRemoving = vi.fn();
  view?.unmount();
  view = render(CleanupDialog, { scope: o.scope ?? { kind: "all" }, ...(o.side && { side: o.side }), list: o.list ?? list, worktrees: o.worktrees ?? worktrees, state: (s: SessionListItem) => s.state, request, onClose, onDone, onRemoving });
  await settle();
  return { sent, onClose, onDone, onRemoving };
}
const qa = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];
const row = (key: string) => document.querySelector<HTMLElement>(`[data-key="${key}"]`)!;
const check = (key: string) => row(key).querySelector<HTMLInputElement>('[data-testid="cleanup-check"]')!;
const confirm = () => q<HTMLButtonElement>("cleanup-confirm")!;

it("lists worktrees with External tag and safety badges once statuses arrive; a Blocked checkbox is disabled and described by its reason", async () => {
  await open();
  const text = (key: string) => row(key).textContent;
  expect(text(`wt:${P("safe")}`)).toContain("Safe");
  expect(text(`wt:${P("work")}`)).toContain("Has work: 2 files, 1 commit");
  expect(text(`wt:${P("busy")}`)).toContain("Blocked: A session there is running or needs input");
  expect(text("wt:/x/ext")).toContain("External");
  expect(text(`wt:${P("safe")}`)).not.toContain("External");
  const c = check(`wt:${P("busy")}`);
  expect(c.disabled).toBe(true);
  expect(document.getElementById(c.getAttribute("aria-describedby")!)!.textContent).toContain("Blocked: A session there is running or needs input");
  expect(text("wt:/x/ext")).toContain("3 ignored files will be deleted");
});

it("leaves Missing worktrees out of the Clean up candidates", async () => {
  const gone = P("gone");
  await open({
    scope: { kind: "project", cwd: M },
    worktrees: { [M]: [{ path: M, branch: "main", main: true }, { path: gone, main: false, missing: true }] },
    list: [item("s-gone", gone)],
  });
  expect(document.querySelector('[data-testid="cleanup-row"]')).toBeNull();
  expect(q("cleanup-dialog")!.textContent).toContain("Nothing to clean up");
});

it("pre-selects Safe managed worktrees; button reads 'Remove 1'", async () => {
  await open();
  const on = qa('[data-testid="cleanup-row"]').filter((r) => r.querySelector<HTMLInputElement>('[data-testid="cleanup-check"]')!.checked).map((r) => r.dataset.key);
  expect(on).toEqual([`wt:${P("safe")}`]);
  expect(confirm().textContent?.trim()).toBe("Remove 1");
  expect(q("cleanup-ack")).toBeNull();
});

it("ticking a Has work row reads 'Remove 2 (1 with unsaved work)' and stays disabled until the acknowledge box is ticked", async () => {
  await open();
  await click(check(`wt:${P("work")}`));
  expect(confirm().textContent?.trim()).toBe("Remove 2 (1 with unsaved work)");
  expect(confirm().disabled).toBe(true);
  expect(q("cleanup-ack")!.closest("label")!.textContent?.trim()).toBe("Discard uncommitted files and unpushed commits in 1 worktree");
  await click(q("cleanup-ack"));
  expect(confirm().disabled).toBe(false);
  await click(check(`wt:${P("work")}`));
  expect(confirm().textContent?.trim()).toBe("Remove 1");
  expect(confirm().disabled).toBe(false);
});

it("Also delete branch shows only for a merged kept branch and sends deleteBranch", async () => {
  const { sent } = await open({ list: [] });
  expect(q("cleanup-delete-branch")).toBeNull();
  await click(check("wt:/x/ext"));
  const box = q<HTMLInputElement>("cleanup-delete-branch")!;
  expect(box.closest("label")!.textContent?.trim()).toBe("Also delete branch feat");
  await click(box);
  await click(confirm());
  await settle();
  expect(sent.filter((m) => m.type === "worktree.remove")).toEqual([
    { type: "worktree.remove", cwd: M, path: P("safe"), expectSafe: true, expect: { uncommitted: 0, ahead: 0, ignored: 0 }, deleteBranch: false },
    { type: "worktree.remove", cwd: M, path: "/x/ext", expectSafe: true, expect: { uncommitted: 0, ahead: 0, ignored: 3 }, deleteBranch: true },
  ]);
});

it("Only safe hides the rows with work or blocked", async () => {
  await open();
  await click(q("cleanup-only-safe"));
  const keys = qa('[data-testid="cleanup-row"]').map((r) => r.dataset.key);
  expect(keys).not.toContain(`wt:${P("work")}`);
  expect(keys).not.toContain(`wt:${P("busy")}`);
});

it("run sends one request at a time, then shows 'Removed 2, skipped 1' with the skipped reason; Close gets focus; onDone called", async () => {
  let active = 0;
  let max = 0;
  const { onDone, onClose, sent } = await open({
    remove: async (m) => {
      active++;
      max = Math.max(max, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      if (m.type === "worktree.remove" && m.path === P("safe")) throw new Error("Changed since it was checked: 1 files, 0 commits");
      return {};
    },
  });
  // `remove` answers git.fetch too, after 5 ms; the statuses come after it, and a row's box is disabled while its status is checking.
  await vi.waitFor(() => expect(check("wt:/x/ext").disabled).toBe(false), { timeout: 3000 });
  await click(check("wt:/x/ext"));
  await click(confirm());
  await vi.waitFor(() => expect(q("cleanup-summary")).not.toBeNull(), { timeout: 3000 });
  await settle();
  expect(max).toBe(1);
  expect(sent.filter((m) => !["worktree.status", "worktree.cached", "git.fetch", "worktree.cancel"].includes(m.type as string)).map((m) => m.type)).toEqual(["worktree.remove", "worktree.remove"]);
  expect(q("cleanup-summary")!.textContent).toContain("Removed 1, skipped 1");
  expect(q("cleanup-summary")!.textContent).toContain("Changed since it was checked");
  expect(document.activeElement).toBe(q("cleanup-close"));
  expect(onDone).toHaveBeenCalledTimes(1);
  await click(q("cleanup-close"));
  expect(onClose).toHaveBeenCalled();
});

it("shows 'Nothing to clean up' for an empty scope", async () => {
  await open({ scope: { kind: "project", cwd: "/none" }, list: [] });
  expect(q("cleanup-dialog")!.textContent).toContain("Nothing to clean up");
  expect(confirm().disabled).toBe(true);
});

it("a Side cleanup sends worktree.status, cached, fetch and remove with its explicit Side", async () => {
  const { sent } = await open({ side: "wsl:Ubuntu" });
  await vi.waitFor(() => expect(check(`wt:${P("safe")}`).disabled).toBe(false), { timeout: 3000 });
  for (const type of ["worktree.status", "worktree.cached", "git.fetch"]) {
    const calls = sent.filter((m) => m.type === type);
    expect(calls.length, type).toBeGreaterThan(0);
    expect(calls.every((m) => m.side === "wsl:Ubuntu"), type).toBe(true);
  }
  await click(confirm());
  await vi.waitFor(() => expect(sent.some((m) => m.type === "worktree.remove")).toBe(true), { timeout: 3000 });
  expect(sent.filter((m) => m.type === "worktree.remove").every((m) => m.side === "wsl:Ubuntu")).toBe(true);
});
