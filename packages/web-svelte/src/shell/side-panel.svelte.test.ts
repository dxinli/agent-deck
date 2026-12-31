// @module-tag user-visible
// Side panel panes of a Side Session in the whole shell (ADR 0046): with two Sides / the Hub sharing the same path and the
// sidebar selector deliberately on another node, Files / Changes & Git / Work send every request with the active tab's Side.
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem, SideInfo } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { replies, renderApp, resetFakeDaemon, sent, settle } from "./app-test-utils.svelte.ts";

vi.mock("@xterm/xterm", async () => (await import("./app-shell-test-mocks.ts")).xtermModule());
vi.mock("@xterm/addon-fit", async () => (await import("./app-shell-test-mocks.ts")).fitAddonModule());
vi.mock("@web/client.ts", async (orig) => (await import("./app-shell-test-mocks.ts")).clientModule(await orig<typeof import("@web/client.ts")>()));

const LOCAL = "44444444-2222-3333-4444-555555555555";
const SIDE = "88888888-2222-3333-4444-555555555555";
const SHARED = "/p/shared";
const localSide: SideInfo = { id: "local", label: "Linux", state: "ready", hostname: "hubbox" };
const wslSide: SideInfo = { id: "wsl:Ubuntu", label: "WSL: Ubuntu", state: "ready" };
const localRow: SessionListItem = { ...TEST_CLI_FIELDS, id: LOCAL, cwd: SHARED, state: "running", terminalId: `tui:${LOCAL}`, title: "Local work", lastActivity: 1, transcript: false };
const sideRow: SessionListItem = { ...TEST_CLI_FIELDS, id: SIDE, cwd: SHARED, state: "running", terminalId: `tui:${SIDE}`, title: "Ubuntu work", lastActivity: 1, transcript: false };
const bySideList = (m: { side?: string }) =>
  m.side === "wsl:Ubuntu" ? { sessions: [sideRow], projects: [SHARED] } : { sessions: [localRow], projects: [SHARED] };

let page: ReturnType<typeof renderApp>;
type Req = { type: string; [k: string]: unknown };
const asks = () => (sent as (Req | undefined)[]).filter((m): m is Req => !!m);
const frames = async () => {
  await settle();
  flushSync();
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 60));
    flushSync();
  }
  await settle();
};
const sideSelect = () => document.querySelector<HTMLSelectElement>('[data-testid="sidebar-side-select"]')!;

beforeEach(() => {
  resetFakeDaemon();
  clearDrafts();
  localStorage.clear();
  Object.assign(replies, {
    "side.list": { sides: [localSide, wslSide] },
    "session.list": bySideList,
    "tui.attach": (m: { sessionId: string }) => ({ sessionId: m.sessionId, terminalId: `tui:${m.sessionId}`, scrollback: Buffer.from("").toString("base64"), cols: 100, rows: 40 }),
    "tui.transcript": { parts: [] },
    "terminal.list": { terminals: [] },
    "settings.get": { settings: {}, daemon: { editors: [{ id: "code", label: "VS Code" }] } },
    "fs.list": { entries: [{ name: "a.ts", path: `${SHARED}/a.ts`, isDir: false }] },
    "fs.search": { paths: ["a.ts"] },
    "fs.read": { content: "const a = 1;\n", mtime: 1 },
    "fs.watch": { watching: [] },
    "fs.openExternal": {},
    "git.repos": { repos: [{ path: SHARED, rel: "", kind: "main", branch: "main" }] },
    "git.status": { status: { branch: "main", added: 0, removed: 0 } },
    "git.operation": { operation: null },
    "git.diff": { diff: { prefix: "", base: "b".repeat(40), files: [{ status: "M", path: "a.ts", added: 1, removed: 1 }] } },
    "git.log": { log: { commits: [], branches: ["refs/heads/main"], head: "refs/heads/main", refs: "s" } },
    "git.fileAt": { content: "" },
    "work.list": { specs: [], tickets: [], artifacts: [], tracker: { kind: "local", available: true }, source: "scratch", fallback: false },
    "artifact.list": { artifacts: [] },
  });
});

afterEach(() => {
  page?.unmount();
  history.replaceState(null, "", "/");
  location.hash = "";
  document.body.innerHTML = "";
});

describe("Side panel panes follow the active Side tab", () => {
  it("creating a worktree from a Side new-session draft names the Side on worktree.branches, worktree.create and tui.create", async () => {
    replies["session.list"] = (m: { side?: string }) =>
      m.side === "wsl:Ubuntu"
        ? { sessions: [sideRow], projects: [SHARED], worktrees: { [SHARED]: [{ path: SHARED, main: true, branch: "main" }] } }
        : { sessions: [localRow], projects: [SHARED], worktrees: { [SHARED]: [{ path: SHARED, main: true, branch: "main" }] } };
    replies["worktree.branches"] = { branches: [], defaultBase: "main" };
    replies["worktree.create"] = { path: `${SHARED}/.claude/worktrees/feat-x`, branch: "feat/x" };
    replies["tui.create"] = { session: sideRow };
    location.hash = "";
    page = renderApp();
    await settle();
    sideSelect().value = "wsl:Ubuntu";
    sideSelect().dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    page.el.querySelector<HTMLElement>(`[data-cwd="${SHARED}"] h3`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await settle();
    [...document.querySelectorAll<HTMLElement>('[data-testid="group-menu-new-session"]')].at(-1)!.click();
    flushSync();
    await settle();
    document.querySelector<HTMLElement>('[data-testid="new-worktree-toggle"]')!.click();
    flushSync();
    await settle();
    const input = document.querySelector<HTMLInputElement>('[data-testid="new-worktree-name"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "feat/x");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    await settle();
    document.querySelector<HTMLElement>('[data-testid="tui-launch-start"]')!.click();
    flushSync();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "worktree.branches", cwd: SHARED, side: "wsl:Ubuntu" }));
    expect(asks()).toContainEqual(expect.objectContaining({ type: "worktree.create", cwd: SHARED, branch: "feat/x", side: "wsl:Ubuntu" }));
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: `${SHARED}/.claude/worktrees/feat-x`, side: "wsl:Ubuntu" }));
  });

  it("Files, Git and Work requests carry the active tab's explicit Side even while the sidebar selector is on the Hub and the Hub has the same path", async () => {
    location.hash = `#${SIDE}`;
    page = renderApp();
    await frames();
    await vi.waitFor(() => expect(asks().some((m) => m.type === "tui.attach" && m.sessionId === SIDE)).toBe(true), { timeout: 3000 });
    // Keep the sidebar selector on this Hub: the panels follow the active tab's Side (ADR 0046), not the selector.
    sideSelect().value = "local";
    sideSelect().dispatchEvent(new Event("change", { bubbles: true }));
    await settle();

    document.querySelector<HTMLElement>('[data-testid="panel-toggle"]')!.click();
    await settle();
    expect(document.querySelector<HTMLElement>('[data-testid="side-panel"]')?.dataset.side).toBe("wsl:Ubuntu");

    // Files: list, search, read, media/HTML preview come from the Side store; open the file dialog over the shared path.
    await vi.waitFor(() => expect(asks().some((m) => m.type === "fs.list" && m.path === SHARED && m.side === "wsl:Ubuntu")).toBe(true), { timeout: 3000 });
    await vi.waitFor(() => expect(asks().some((m) => m.type === "git.repos" && m.cwd === SHARED && m.side === "wsl:Ubuntu")).toBe(true), { timeout: 3000 });
    const row = () => document.querySelector<HTMLElement>(`[data-testid="tree-entry"][data-path="${SHARED}/a.ts"]`);
    await vi.waitFor(() => expect(row()).not.toBeNull(), { timeout: 3000 });
    row()!.click();
    await settle();
    await vi.waitFor(() => expect(asks().some((m) => m.type === "fs.read" && m.path === `${SHARED}/a.ts` && m.side === "wsl:Ubuntu")).toBe(true), { timeout: 3000 });
    document.querySelector<HTMLElement>('[data-testid="viewer-close"]')?.click();
    await settle();

    // Open in app on the tree menu also names the Side.
    row()!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 }));
    await settle();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="ext-menu-reveal"]')).not.toBeNull(), { timeout: 3000 });
    document.querySelector<HTMLElement>('[data-testid="ext-menu-reveal"]')!.click();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "fs.openExternal", path: `${SHARED}/a.ts`, cwd: SHARED, with: "reveal", side: "wsl:Ubuntu" }));

    // Git pane: history, status/diff and operation requests all name the Side.
    document.querySelector<HTMLElement>('[data-testid="pane-git"]')!.click();
    await settle();
    await vi.waitFor(() => expect(asks().some((m) => m.type === "git.log" && m.cwd === SHARED && m.side === "wsl:Ubuntu")).toBe(true), { timeout: 3000 });
    await vi.waitFor(() => expect(asks().some((m) => m.type === "git.diff" && m.cwd === SHARED && m.side === "wsl:Ubuntu")).toBe(true), { timeout: 3000 });

    // Work pane: work.list names the Side.
    document.querySelector<HTMLElement>('[data-testid="pane-work"]')!.click();
    await settle();
    await vi.waitFor(() => expect(asks().some((m) => m.type === "work.list" && m.cwd === SHARED && m.side === "wsl:Ubuntu")).toBe(true), { timeout: 3000 });

    // Every workbench request for the shared path carries the Side; none fell back to the Hub's same path.
    const scoped = asks().filter((m) => {
      const type = String(m.type);
      if (!/^(fs|git|work|history|worktree|spec|tickets|artifact)\./.test(type)) return false;
      return m.cwd === SHARED || (typeof m.path === "string" && m.path.startsWith(SHARED));
    });
    expect(scoped.length).toBeGreaterThan(0);
    expect(scoped.every((m) => m.side === "wsl:Ubuntu")).toBe(true);
  });
});
