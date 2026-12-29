// @module-tag user-visible
// TUI Session actions in the whole shell: create, rename, resume, close, delete, external rows and sidebar row clicks (ADR-0011).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "svelte";
import type { SessionListItem } from "@agent-deck/protocol";
import { TEST_CAPABILITIES, TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { replies, renderApp, resetFakeDaemon, sent, sessionsChanged, settle, tabIds } from "./app-test-utils.svelte.ts";

vi.mock("@web/client.ts", async (orig) => {
  const real = await orig<typeof import("@web/client.ts")>();
  const { fakeConnect } = await import("./app-fake-daemon.ts");
  return { ...real, connect: (opts: Parameters<typeof real.connect>[0]) => fakeConnect(opts as never) as never };
});

const NOW = 1_000_000_000_000;
const base = (id: string, title: string, extra: Partial<SessionListItem> = {}): SessionListItem => ({
  ...TEST_CLI_FIELDS,
  id,
  cwd: "/p/demo",
  state: "idle",
  title,
  lastActivity: NOW - 1000,
  transcript: false,
  terminalId: `tui:${id}`,
  ...extra,
});

const row = base("11111111-1111-1111-1111-111111111111", "Demo tui");

let page: ReturnType<typeof renderApp>;
type Req = { type: string; [k: string]: unknown };
const asks = () => (sent as (Req | undefined)[]).filter((m): m is Req => !!m);
const rowEl = (id: string) => document.querySelector<HTMLElement>(`[data-testid="session-item"][data-session-id="${id}"]`);
const showMissing = async () => {
  document.querySelector<HTMLElement>('[data-testid="sidebar-search-toggle"]')!.click();
  await settle(0);
  const input = document.querySelector<HTMLInputElement>('[data-testid="session-search"]')!;
  input.value = "@status=missing ";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  await settle(0);
};
const picker = () => document.querySelector<HTMLElement>('[data-testid="directory-picker"]');
const pickerInput = () => document.querySelector<HTMLInputElement>('[data-testid="directory-picker-input"]')!;
const pickerOption = (path: string) => document.querySelector<HTMLElement>(`[data-testid="directory-picker-option"][data-path="${path}"]`);
const menuOpen = async (title: string) => {
  const trigger = document.querySelector<HTMLElement>(`[data-testid="session-menu"][aria-label="Actions for ${title}"]`)!;
  trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
  await settle(0);
  await settle(0);
};
const newSessionIn = async (cwd: string) => {
  page.el.querySelector<HTMLElement>(`[data-cwd="${cwd}"] h3`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await settle(0);
  [...document.querySelectorAll<HTMLElement>('[data-testid="group-menu-new-session"]')].at(-1)!.click();
  flushSync();
  await settle(0);
};

beforeEach(() => {
  resetFakeDaemon();
  localStorage.clear();
  Object.assign(replies, {
    "session.list": { sessions: [row], projects: ["/p/demo"] },
    "terminal.list": { terminals: [] },
    "git.repos": { repos: [] },
    "tui.restart": { session: { ...row, state: "running" }, resumed: true },
    "tui.create": { session: row },
  });
});
afterEach(() => {
  page?.unmount();
  location.hash = "";
  document.body.innerHTML = "";
});

describe("TUI actions in the shell", () => {
  it("the new-session draft and picker exclude a display-only fallback Missing-cwd project", async () => {
    const MISSING = "/p/fallback";
    const fresh = base("22222222-2222-2222-2222-222222222222", "Fallback", { cwd: MISSING, missing: true, state: "exited", terminalId: undefined });
    replies["session.list"] = {
      sessions: [row, fresh],
      projects: [MISSING, "/p/demo"],
      worktrees: { "/p/demo": [{ path: "/p/demo", main: true, branch: "main" }, { path: "/p/demo/.claude/worktrees/gone", main: false, missing: true }] },
    };
    page = renderApp();
    await settle();
    document.querySelector<HTMLElement>('[data-testid="tab-new"]')!.click();
    flushSync();
    await settle();
    const chip = () => document.querySelector<HTMLElement>('[data-testid="project-chip"]')!;
    expect(chip().textContent).toContain("demo");
    expect(chip().textContent).not.toContain("fallback");
    chip().click();
    flushSync();
    await settle(0);
    const options = () => [...document.querySelectorAll<HTMLElement>('[data-testid="project-option"]')].map((x) => x.dataset.project);
    expect(options()).toEqual(["/p/demo"]);
    document.querySelector<HTMLElement>('[data-testid="project-option"][data-project="/p/demo"]')!.click();
    flushSync();
    await settle(0);
    document.querySelector<HTMLElement>('[data-testid="tui-launch-start"]')!.click();
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/p/demo" }));
  });

  it("starting a new session creates a TUI session named after its folder", async () => {
    page = renderApp();
    await settle();
    await newSessionIn("/p/demo");
    expect(document.querySelector('[data-testid="new-session-tab"] textarea')).toBeNull();
    document.querySelector<HTMLElement>('[data-testid="tui-launch-start"]')!.click();
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/p/demo", name: "demo" }));
  });

  it("a name typed in the new-session tab names the TUI session", async () => {
    page = renderApp();
    await settle();
    await newSessionIn("/p/demo");
    document.querySelector<HTMLElement>('[data-tab-id="new"] [data-testid="tab-new-name"]')!.click();
    flushSync();
    await settle(0);
    const input = document.querySelector<HTMLInputElement>('[data-testid="rename-input"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Sprint notes");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
    await settle(0);
    expect(document.querySelector('[data-tab-id="new"]')?.textContent).toContain("Sprint notes");
    document.querySelector<HTMLElement>('[data-testid="tui-launch-start"]')!.click();
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/p/demo", name: "Sprint notes" }));
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.rename", sessionId: row.id, name: "Sprint notes" }));
  });

  it("a name typed in the launch block names the TUI session", async () => {
    page = renderApp();
    await settle();
    await newSessionIn("/p/demo");
    document.querySelector<HTMLElement>('[data-testid="tui-launch-name-toggle"]')!.click();
    flushSync();
    await settle(0);
    const input = document.querySelector<HTMLInputElement>('[data-testid="tui-launch-name"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Launch notes");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
    await settle(0);
    expect(document.querySelector('[data-testid="tui-launch-title"]')?.textContent).toBe("Launch notes");
    document.querySelector<HTMLElement>('[data-testid="tui-launch-start"]')!.click();
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/p/demo", name: "Launch notes" }));
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.rename", sessionId: row.id, name: "Launch notes" }));
  });

  it("starting with a new worktree creates the worktree first and starts the session in it", async () => {
    replies["session.list"] = { sessions: [row], projects: ["/p/demo"], worktrees: { "/p/demo": [{ path: "/p/demo", main: true, branch: "main" }] } };
    replies["worktree.branches"] = { branches: [], defaultBase: "main" };
    replies["worktree.create"] = { path: "/p/demo/.claude/worktrees/feat-x", branch: "feat/x" };
    page = renderApp();
    await settle();
    await newSessionIn("/p/demo");
    document.querySelector<HTMLElement>('[data-testid="new-worktree-toggle"]')!.click();
    flushSync();
    await settle(0);
    const input = document.querySelector<HTMLInputElement>('[data-testid="new-worktree-name"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "feat/x");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    await settle(0);
    expect(asks().some((m) => m.type === "worktree.create")).toBe(false);
    document.querySelector<HTMLElement>('[data-testid="tui-launch-start"]')!.click();
    flushSync();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "worktree.branches", cwd: "/p/demo" }));
    expect(asks()).toContainEqual(expect.objectContaining({ type: "worktree.create", cwd: "/p/demo", branch: "feat/x" }));
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/p/demo/.claude/worktrees/feat-x", name: "feat-x" }));
  });

  it("Rename sends tui.rename with the title as `name`", async () => {
    page = renderApp();
    await settle();
    await menuOpen("Demo tui");
    document.querySelector<HTMLElement>('[data-testid="action-rename"]')!.click();
    flushSync();
    await settle(0);
    const field = document.querySelector<HTMLInputElement>('[data-testid="rename-input"]')!;
    field.value = "Renamed";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.rename", sessionId: row.id, name: "Renamed" }));
    expect(asks().some((m) => m.type === "session.rename")).toBe(false);
  });

  it("Resume (an exited row) sends tui.restart and opens the session", async () => {
    replies["session.list"] = { sessions: [{ ...row, state: "exited" }], projects: ["/p/demo"] };
    page = renderApp();
    await settle();
    await menuOpen("Demo tui");
    document.querySelector<HTMLElement>('[data-testid="action-restart"]')!.click();
    flushSync();
    await settle(0);
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.restart", sessionId: row.id }));
    expect(asks().find((m) => m.type === "tui.restart")).not.toHaveProperty("cwd");
    expect(document.querySelector('[data-testid="directory-picker"]')).toBeNull();
    expect(location.hash).toBe(`#${row.id}`);
    expect(document.querySelector(`[data-tab-id="${row.id}"]`)).toBeTruthy();
  });

  it("Resume with no transcript shows the resume error; it never starts a new conversation", async () => {
    replies["session.list"] = { sessions: [{ ...row, state: "exited" }], projects: ["/p/demo"] };
    replies["tui.restart"] = () => Promise.reject(Object.assign(new Error("no transcript of this session's conversation in /p/demo"), { code: "no_transcript" }));
    page = renderApp();
    await settle();
    await menuOpen("Demo tui");
    document.querySelector<HTMLElement>('[data-testid="action-restart"]')!.click();
    flushSync();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.restart", sessionId: row.id }));
    expect(page.el.textContent).toContain("No transcript of that conversation in this folder.");
  });

  it("Close session (a running row) sends tui.close, distinct from Delete", async () => {
    page = renderApp();
    await settle();
    await menuOpen("Demo tui");
    document.querySelector<HTMLElement>('[data-testid="action-close-session"]')!.click();
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.close", sessionId: row.id }));
    expect(asks().some((m) => m.type === "tui.delete")).toBe(false);
  });

  it("Delete asks with the transcript-kept text and sends tui.delete", async () => {
    page = renderApp();
    await settle();
    expect(rowEl(row.id)).toBeTruthy();
    await menuOpen("Demo tui");
    document.querySelector<HTMLElement>('[data-testid="action-delete"]')!.click();
    flushSync();
    await settle(0);
    expect(document.querySelector('[data-testid="delete-dialog"]')?.textContent).toContain("Delete session?");
    expect(document.querySelector('[data-testid="delete-dialog"]')?.textContent).toContain("hidden from the session list for good");
    expect(document.querySelector('[data-testid="delete-dialog"]')?.textContent).toContain("transcript is kept");
    document.querySelector<HTMLElement>('[data-testid="delete-confirm"]')!.click();
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.delete", sessionId: row.id }));
    expect(asks().some((m) => m.type === "session.delete")).toBe(false);
  });
});

describe("Resume a Missing-cwd TUI Session into a chosen directory", () => {
  const P = "/p/demo";
  const WT = "/p/demo/.claude/worktrees/feat";
  const GONE = "/p/demo/.claude/worktrees/gone";
  const missingRow = () => ({ ...row, cwd: GONE, state: "exited" as const });
  const setupMissing = () => {
    Object.assign(replies, {
      "session.list": {
        sessions: [missingRow()],
        projects: [P],
        worktrees: { [P]: [{ path: P, main: true, branch: "main" }, { path: WT, main: false, branch: "feat/x" }, { path: GONE, main: false, missing: true }] },
      },
    });
  };

  it("clicking Resume opens the picker prefilled with the original Project root, offers open Projects/worktrees and sends tui.restart with the chosen cwd", async () => {
    setupMissing();
    replies["tui.restart"] = { session: { ...missingRow(), cwd: WT, state: "running" }, resumed: true };
    page = renderApp();
    await settle();
    await showMissing();
    rowEl(row.id)!.click();
    flushSync();
    await settle(0);
    expect(picker()).toBeTruthy();
    expect(pickerInput().value).toBe(P);
    expect(pickerOption(P)).toBeTruthy();
    expect(pickerOption(WT)).toBeTruthy();
    expect(pickerOption(GONE)).toBeNull();
    expect(asks().some((m) => m.type === "tui.restart")).toBe(false);
    pickerOption(WT)!.click();
    flushSync();
    expect(pickerInput().value).toBe(WT);
    document.querySelector<HTMLElement>('[data-testid="directory-picker-confirm"]')!.click();
    flushSync();
    await settle();
    await settle();
    expect(asks().filter((m) => m.type === "tui.restart")).toEqual([expect.objectContaining({ type: "tui.restart", sessionId: row.id, cwd: WT })]);
    expect(picker()).toBeNull();
    expect(location.hash).toBe(`#${row.id}`);
  });

  it("the menu Resume opens the same picker; confirming its prefilled Project root sends cwd", async () => {
    setupMissing();
    page = renderApp();
    await settle();
    await showMissing();
    await menuOpen("Demo tui");
    document.querySelector<HTMLElement>('[data-testid="action-restart"]')!.click();
    flushSync();
    await settle(0);
    expect(picker()).toBeTruthy();
    expect(pickerInput().value).toBe(P);
    document.querySelector<HTMLElement>('[data-testid="directory-picker-confirm"]')!.click();
    flushSync();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.restart", sessionId: row.id, cwd: P }));
  });

  it("an invalid target directory error is shown and the picker closes", async () => {
    setupMissing();
    replies["tui.restart"] = () => Promise.reject(Object.assign(new Error("raw cwd detail"), { code: "cwd_not_allowed" }));
    page = renderApp();
    await settle();
    await showMissing();
    rowEl(row.id)!.click();
    flushSync();
    await settle(0);
    document.querySelector<HTMLElement>('[data-testid="directory-picker-confirm"]')!.click();
    flushSync();
    await settle();
    expect(picker()).toBeNull();
    expect(page.el.textContent).toContain("The chosen folder no longer exists or is outside the allowed roots.");
  });

  it("a fallback Missing-cwd Session (no Missing worktree row) opens the picker with only the opened Project as candidate", async () => {
    Object.assign(replies, {
      "session.list": {
        sessions: [{ ...missingRow(), missing: true as const }],
        projects: [P, GONE],
        worktrees: { [P]: [{ path: P, main: true, branch: "main" }] },
      },
    });
    page = renderApp();
    await settle();
    await showMissing();
    expect(rowEl(row.id)).toBeTruthy();
    rowEl(row.id)!.click();
    flushSync();
    await settle(0);
    expect(picker()).toBeTruthy();
    expect(pickerOption(P)).toBeTruthy();
    expect(pickerOption(GONE)).toBeNull();
    pickerOption(P)!.click();
    flushSync();
    document.querySelector<HTMLElement>('[data-testid="directory-picker-confirm"]')!.click();
    flushSync();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.restart", sessionId: row.id, cwd: P }));
  });

  it("Cancel closes the picker without sending a restart", async () => {
    setupMissing();
    page = renderApp();
    await settle();
    await showMissing();
    rowEl(row.id)!.click();
    flushSync();
    await settle(0);
    expect(picker()).toBeTruthy();
    document.querySelector<HTMLElement>('[data-testid="directory-picker-cancel"]')!.click();
    flushSync();
    await settle(0);
    expect(picker()).toBeNull();
    expect(asks().some((m) => m.type === "tui.restart")).toBe(false);
  });
});

describe("Resume a Missing-cwd External terminal conversation into a chosen directory", () => {
  const P = "/p/demo";
  const WT = "/p/demo/.claude/worktrees/feat";
  const GONE = "/p/demo/.claude/worktrees/gone-ext";
  const EXTERNAL = "66666666-6666-4666-8666-666666666666";
  const CREATED = "77777777-7777-4777-8777-777777777777";
  const externalMissing = (state: "exited" | "idle" = "exited") =>
    base(EXTERNAL, "Gone external", { cwd: GONE, external: true, cli: "codex", cliSessionId: EXTERNAL, state, transcript: true, terminalId: undefined, missing: true });
  const setupMissingExternal = (state: "exited" | "idle" = "exited") => {
    Object.assign(replies, {
      "session.list": {
        sessions: [externalMissing(state)],
        projects: [P],
        worktrees: { [P]: [{ path: P, main: true, branch: "main" }, { path: WT, main: false, branch: "feat/x" }, { path: GONE, main: false, missing: true }] },
      },
      "tui.create": { session: base(CREATED, "Gone external", { cli: "codex", state: "running" }) },
    });
  };

  it("clicking Resume opens the picker prefilled with the original Project root and adopts the conversation with tui.create into the chosen worktree", async () => {
    setupMissingExternal();
    page = renderApp();
    await settle();
    await showMissing();
    rowEl(EXTERNAL)!.click();
    flushSync();
    await settle(0);
    expect(picker()).toBeTruthy();
    expect(pickerInput().value).toBe(P);
    expect(pickerOption(P)).toBeTruthy();
    expect(pickerOption(WT)).toBeTruthy();
    expect(pickerOption(GONE)).toBeNull();
    expect(asks().some((m) => m.type === "tui.create")).toBe(false);
    expect(asks().some((m) => m.type === "tui.restart")).toBe(false);
    pickerOption(WT)!.click();
    flushSync();
    expect(pickerInput().value).toBe(WT);
    document.querySelector<HTMLElement>('[data-testid="directory-picker-confirm"]')!.click();
    flushSync();
    await settle();
    await settle();
    expect(asks().filter((m) => m.type === "tui.create")).toEqual([
      expect.objectContaining({ type: "tui.create", cwd: WT, name: "Gone external", cli: "codex", resumeSessionId: EXTERNAL }),
    ]);
    expect(asks().some((m) => m.type === "tui.restart")).toBe(false);
    expect(picker()).toBeNull();
    expect(location.hash).toBe(`#${CREATED}`);
    expect(tabIds(document)).toContain(CREATED);
  });

  it("the menu Resume opens the same picker; confirming its prefilled Project root sends tui.create with cwd", async () => {
    setupMissingExternal();
    page = renderApp();
    await settle();
    await showMissing();
    await menuOpen("Gone external");
    document.querySelector<HTMLElement>('[data-testid="action-restart"]')!.click();
    flushSync();
    await settle(0);
    expect(picker()).toBeTruthy();
    expect(pickerInput().value).toBe(P);
    document.querySelector<HTMLElement>('[data-testid="directory-picker-confirm"]')!.click();
    flushSync();
    await settle();
    await settle();
    expect(asks().filter((m) => m.type === "tui.create")).toEqual([
      expect.objectContaining({ type: "tui.create", cwd: P, name: "Gone external", cli: "codex", resumeSessionId: EXTERNAL }),
    ]);
  });

  it("Cancel closes the picker without adopting", async () => {
    setupMissingExternal();
    page = renderApp();
    await settle();
    await showMissing();
    rowEl(EXTERNAL)!.click();
    flushSync();
    await settle(0);
    expect(picker()).toBeTruthy();
    document.querySelector<HTMLElement>('[data-testid="directory-picker-cancel"]')!.click();
    flushSync();
    await settle(0);
    expect(picker()).toBeNull();
    expect(asks().some((m) => m.type === "tui.create")).toBe(false);
  });

  it("a held (live) external Missing-cwd row stays read-only: clicking opens the transcript, no picker and no tui.create", async () => {
    setupMissingExternal("idle");
    page = renderApp();
    await settle();
    await showMissing();
    rowEl(EXTERNAL)!.click();
    flushSync();
    await settle();
    await settle();
    expect(picker()).toBeNull();
    expect(asks().some((m) => m.type === "tui.create")).toBe(false);
    expect(location.hash).toBe(`#${EXTERNAL}`);
    expect(tabIds(document)).toContain(EXTERNAL);
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tui-external-notice"]')).toBeTruthy(), { timeout: 3000 });
  });

  it("the transcript Resume bar of an exited external Missing-cwd row opens the same picker", async () => {
    setupMissingExternal();
    location.hash = `#${EXTERNAL}`;
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tui-continue"]')).toBeTruthy(), { timeout: 3000 });
    expect(picker()).toBeNull();
    expect(asks().some((m) => m.type === "tui.create")).toBe(false);
    document.querySelector<HTMLElement>('[data-testid="tui-continue"]')!.click();
    flushSync();
    await settle(0);
    expect(picker()).toBeTruthy();
    expect(pickerInput().value).toBe(P);
    document.querySelector<HTMLElement>('[data-testid="directory-picker-confirm"]')!.click();
    flushSync();
    await settle();
    await settle();
    expect(asks().filter((m) => m.type === "tui.create")).toEqual([
      expect.objectContaining({ type: "tui.create", cwd: P, name: "Gone external", cli: "codex", resumeSessionId: EXTERNAL }),
    ]);
  });
});

describe("External terminal conversation rows", () => {
  const EXTERNAL = "44444444-4444-4444-4444-444444444444";
  const CREATED = "55555555-5555-5555-5555-555555555555";
  const externalRow = (state: "exited" | "running"): SessionListItem => base(EXTERNAL, "Tailscale", { external: true, cliSessionId: EXTERNAL, state, transcript: true, terminalId: undefined });
  const clickRow = (id: string) => {
    rowEl(id)!.click();
    flushSync();
  };

  it("running: opens the read-only transcript tab with the external notice, no create, and no header menu", async () => {
    const ext = externalRow("running");
    replies["session.list"] = { sessions: [ext], projects: ["/p/demo"] };
    page = renderApp();
    await settle();
    clickRow(ext.id);
    await settle();
    expect(location.hash).toBe(`#${ext.id}`);
    expect(document.querySelector(`[data-tab-id="${ext.id}"]`)).toBeTruthy();
    expect(asks().some((m) => m.type === "tui.create")).toBe(false);
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tui-external-notice"]')).toBeTruthy(), { timeout: 3000 });
    expect(document.querySelector('[data-testid="tui-header-menu"]')).toBeFalsy();
  });

  it("Codex external row: Resume adopts with the row's own CLI (codex), not the global default", async () => {
    const codexExt = base(EXTERNAL, "Codex external", { external: true, cli: "codex", cliSessionId: EXTERNAL, state: "exited", transcript: true, terminalId: undefined });
    const created = base(CREATED, "Codex external", { cli: "codex", state: "running" });
    replies["session.list"] = { sessions: [codexExt], projects: ["/p/demo"] };
    replies["tui.create"] = { session: created };
    page = renderApp();
    await settle();
    clickRow(codexExt.id);
    await settle();
    await settle();
    expect(asks().filter((m) => m.type === "tui.create")).toEqual([expect.objectContaining({ type: "tui.create", cwd: "/p/demo", name: "Codex external", cli: "codex", resumeSessionId: EXTERNAL })]);
  });

  it("Pi external row: adopts with cli pi when its holder probe is available and no pi process holds it", async () => {
    const piExt = base(EXTERNAL, "Pi external", {
      external: true,
      cli: "pi",
      cliSessionId: EXTERNAL,
      state: "exited",
      transcript: true,
      terminalId: undefined,
      capabilities: { ...TEST_CAPABILITIES, continueInTui: { supported: true } },
    });
    const created = base(CREATED, "Pi external", { cli: "pi", state: "running" });
    replies["session.list"] = { sessions: [piExt], projects: ["/p/demo"] };
    replies["tui.create"] = { session: created };
    page = renderApp();
    await settle();
    clickRow(piExt.id);
    await settle();
    await settle();
    expect(asks().filter((m) => m.type === "tui.create")).toEqual([expect.objectContaining({ type: "tui.create", cwd: "/p/demo", name: "Pi external", cli: "pi", resumeSessionId: EXTERNAL })]);
  });

  it("Resume in an exited external row's menu adopts it like clicking the row", async () => {
    const ext = externalRow("exited");
    const created = base(CREATED, "Tailscale", { state: "running" });
    replies["session.list"] = { sessions: [ext], projects: ["/p/demo"] };
    replies["tui.create"] = { session: created };
    page = renderApp();
    await settle();
    await menuOpen("Tailscale");
    document.querySelector<HTMLElement>('[data-testid="action-restart"]')!.click();
    flushSync();
    await settle();
    await settle();
    expect(asks().filter((m) => m.type === "tui.create")).toEqual([
      expect.objectContaining({ type: "tui.create", cwd: "/p/demo", name: "Tailscale", cli: "claude", resumeSessionId: EXTERNAL }),
    ]);
  });

  it("Delete on an exited external row asks and sends tui.delete", async () => {
    const ext = externalRow("exited");
    replies["session.list"] = { sessions: [ext], projects: ["/p/demo"] };
    page = renderApp();
    await settle();
    await menuOpen("Tailscale");
    document.querySelector<HTMLElement>('[data-testid="action-delete"]')!.click();
    flushSync();
    await settle(0);
    expect(document.querySelector('[data-testid="delete-dialog"]')?.textContent).toContain("hidden from the session list for good");
    document.querySelector<HTMLElement>('[data-testid="delete-confirm"]')!.click();
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.delete", sessionId: ext.id }));
  });

  it("Pi external row without a holder probe stays read-only: clicking opens the transcript and never adopts", async () => {
    const piExt = base(EXTERNAL, "Pi external", {
      external: true,
      cli: "pi",
      cliSessionId: EXTERNAL,
      state: "exited",
      transcript: true,
      terminalId: undefined,
      capabilities: { ...TEST_CAPABILITIES, continueInTui: { supported: false, reason: "Live Pi holder detection requires Linux /proc" } },
    });
    replies["session.list"] = { sessions: [piExt], projects: ["/p/demo"] };
    page = renderApp();
    await settle();
    clickRow(piExt.id);
    await settle();
    await settle();
    expect(asks().some((m) => m.type === "tui.create")).toBe(false);
    expect(document.querySelector(`[data-tab-id="${piExt.id}"]`)).toBeTruthy();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tui-external-readonly-notice"]')).toBeTruthy(), { timeout: 3000 });
    expect(document.querySelector('[data-testid="tui-continue"]')).toBeFalsy();
  });

  it("exited: adopts directly with Resume semantics, busy while pending, repeated clicks ignored, no read-only tab first", async () => {
    const ext = externalRow("exited");
    const created = base(CREATED, "Tailscale", { state: "running" });
    replies["session.list"] = { sessions: [ext], projects: ["/p/demo"] };
    let finish!: () => void;
    replies["tui.create"] = () =>
      new Promise((resolve) => {
        finish = () => {
          replies["session.list"] = { sessions: [created], projects: ["/p/demo"] };
          sessionsChanged({ type: "sessions.changed" });
          resolve({ session: created });
        };
      });
    page = renderApp();
    await settle();
    clickRow(ext.id);
    await settle(0);
    expect(asks().filter((m) => m.type === "tui.create")).toEqual([
      expect.objectContaining({ type: "tui.create", cwd: "/p/demo", name: "Tailscale", cli: "claude", resumeSessionId: EXTERNAL }),
    ]);
    expect(location.hash).not.toBe(`#${ext.id}`);
    expect(document.querySelector(`[data-tab-id="${ext.id}"]`)).toBeFalsy();
    const r = rowEl(ext.id)!;
    expect(r.getAttribute("aria-busy")).toBe("true");
    expect(r.querySelector(".animate-spin")).not.toBeNull();
    r.click();
    r.click();
    flushSync();
    await settle(0);
    expect(asks().filter((m) => m.type === "tui.create")).toHaveLength(1);
    finish();
    await settle();
    await settle();
    expect(location.hash).toBe(`#${created.id}`);
    expect(document.querySelector(`[data-tab-id="${created.id}"]`)).toBeTruthy();
    expect(document.querySelector(`[data-tab-id="${ext.id}"]`)).toBeFalsy();
  });

  it.each([
    ["session_running", "That conversation is running in a terminal or another CLI; exit it first, then resume it in a TUI session."],
    ["no_transcript", "No transcript of that conversation in this folder."],
    ["cwd_not_allowed", "The chosen folder no longer exists or is outside the allowed roots."],
    ["busy", "Another action on this session is in progress; try again."],
  ])("exited: failure (%s) shows the mapped error, refreshes the list and opens no tab", async (code, message) => {
    const ext = externalRow("exited");
    replies["session.list"] = { sessions: [ext], projects: ["/p/demo"] };
    replies["tui.create"] = () => Promise.reject(Object.assign(new Error("raw daemon detail"), { code }));
    page = renderApp();
    await settle();
    const listsBefore = asks().filter((m) => m.type === "session.list").length;
    clickRow(ext.id);
    await settle();
    await settle();
    expect(page.el.textContent).toContain(message);
    expect(asks().filter((m) => m.type === "session.list").length).toBeGreaterThan(listsBefore);
    expect(document.querySelector(`[data-tab-id="${ext.id}"]`)).toBeFalsy();
    expect(rowEl(ext.id)!.getAttribute("aria-busy")).toBeNull();
  });
});

describe("sidebar row click on a TUI Session", () => {
  const exited = () => ({ ...row, state: "exited" as const });
  it("clicking an exited owned TUI row resumes it directly and opens the tab", async () => {
    replies["session.list"] = { sessions: [exited()], projects: ["/p/demo"] };
    page = renderApp();
    await settle();
    rowEl(row.id)!.click();
    flushSync();
    await settle();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.restart", sessionId: row.id }));
    expect(location.hash).toBe(`#${row.id}`);
    expect(tabIds(document)).toContain(row.id);
  });

  it.each(["running", "needs_input", "idle"] as const)("clicking a %s owned TUI row opens its tab without restarting it", async (st) => {
    replies["session.list"] = { sessions: [{ ...row, state: st }], projects: ["/p/demo"] };
    page = renderApp();
    await settle();
    rowEl(row.id)!.click();
    flushSync();
    await settle();
    expect(asks().some((m) => m.type === "tui.restart")).toBe(false);
    expect(location.hash).toBe(`#${row.id}`);
  });

  it("a URL hash to an exited row opens its tab without resuming it", async () => {
    replies["session.list"] = { sessions: [exited()], projects: ["/p/demo"] };
    location.hash = `#${row.id}`;
    page = renderApp();
    await settle();
    expect(asks().some((m) => m.type === "tui.restart")).toBe(false);
    expect(tabIds(document)).toContain(row.id);
  });
});
