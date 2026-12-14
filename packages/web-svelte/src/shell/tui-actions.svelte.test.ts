// @module-tag user-visible
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "svelte";
import type { SessionListItem } from "@claude-ui/protocol";
import { replies, renderApp, resetFakeDaemon, sent, sessionsChanged, settle } from "./app-test-utils.svelte.ts";

// R15 in the whole shell: a TUI Session row's Rename, Restart and Delete reach the TUI registry operations (tui.rename /
// tui.restart / tui.delete), never the SDK transcript ones (session.rename / session.delete), and the Delete dialog says
// the transcript is kept.
vi.mock("@web/client.ts", async (orig) => {
  const real = await orig<typeof import("@web/client.ts")>();
  const { fakeConnect } = await import("./app-fake-daemon.ts");
  return { ...real, connect: (opts: Parameters<typeof real.connect>[0]) => fakeConnect(opts as never) as never };
});

const NOW = 1_000_000_000_000;
const base = (id: string, title: string, extra: Partial<SessionListItem> = {}): SessionListItem => ({
  id,
  cwd: "/p/demo",
  state: "idle",
  model: "default",
  permissionMode: "default",
  effort: "default",
  mode: "tui",
  permissionModes: [],
  title,
  lastActivity: NOW - 1000,
  archived: false,
  transcript: false,
  terminalId: `tui:${id}`,
  ...extra,
}) as SessionListItem

const row = base("11111111-1111-1111-1111-111111111111", "Demo tui");
/** An SDK row (an open tab's id can be one without mounting the TUI pane). */
const sdkRow = (id: string, title: string): SessionListItem => ({ ...base(id, title), mode: "sdk", terminalId: undefined, transcript: true });
/** A hub with one Side project: the picker for a TUI Session must refuse it, the SDK mode keep it. */
const sdk = { ...base("22222222-2222-2222-2222-222222222222", "Sdk one", { mode: "sdk", transcript: true }) };
const sideList = { sessions: [row, sdk], projects: ["/p/side", "/p/local"], sides: [{ id: "ssh:dev", label: "SSH dev", state: "ready" }], cwdSides: { "/p/side": "ssh:dev" } };

let page: ReturnType<typeof renderApp>;
type Req = { type: string; [k: string]: unknown };
const asks = () => (sent as (Req | undefined)[]).filter((m): m is Req => !!m);
const rowEl = (id: string) => document.querySelector<HTMLElement>(`[data-testid="session-item"][data-session-id="${id}"]`);
/** Which sidebar list the next render opens on (SESSION-KINDS §8): SDK by default, TUI for the terminal-row actions. */
const showList = (kind: "tui" | "sdk") => localStorage.setItem("claude-ui.sidebarView", JSON.stringify({ kind }));
const menuOpen = async (title: string) => {
  const trigger = document.querySelector<HTMLElement>(`[data-testid="session-menu"][aria-label="Actions for ${title}"]`)!;
  trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
  await settle(0);
  await settle(0);
};
/** The project row lists no actions: New session is in its right-click menu. */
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
    "session.list": { sessions: [row, sdk], projects: ["/p/demo"] },
    "models.list": { models: [] },
    "session.defaultMode": { mode: "default" },
    "tui.restart": { session: { ...row, state: "running" }, resumed: true },
    "tui.create": { session: row },
  });
});

afterEach(() => {
  page.unmount();
  location.hash = "";
});

describe("session mode and the Hub-local gate (R15, review MUST-FIX 2 / SHOULD-FIX 4)", () => {
  const openNew = async (cwd?: string) => {
    replies["session.list"] = sideList;
    page = renderApp();
    await settle();
    if (cwd) await newSessionIn(cwd);
    else {
      document.querySelector<HTMLElement>('[data-testid="tab-new"]')!.click();
      flushSync();
      await settle(0);
    }
  };
  const chip = () => document.querySelector<HTMLElement>('[data-testid="project-chip"]')!;

  it("an explicit SDK pick survives an engine switch, and a Side project stays allowed", async () => {
    await openNew("/p/local");
    document.querySelector<HTMLElement>('[data-testid="session-mode-sdk"]')!.click();
    flushSync();
    await settle(0);
    const engine = document.querySelector<HTMLElement>('[data-testid="engine-chip"]')!;
    engine.focus();
    engine.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await settle(0);
    const option = document.querySelector<HTMLElement>('[data-testid="engine-opencode"]')!;
    option.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
    option.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
    option.click();
    flushSync();
    await settle(0);
    expect(engine.getAttribute("aria-label")).toBe("Engine: OpenCode");
    // The SDK pick survived the engine branch (it used to be dropped with the rest of the pick).
    expect(document.querySelector<HTMLElement>('[data-testid="session-mode-sdk"]')!.getAttribute("aria-pressed")).toBe("true");
    // ... so the Side project is not disabled by a TUI gate that should not apply.
    chip().click();
    flushSync();
    await settle(0);
    const side = document.querySelector<HTMLElement>('[data-testid="project-option"][data-project="/p/side"]')!;
    expect(side.dataset.disabled).toBeUndefined();
  });

  it("the new-session panel defaults to the active list's kind; switching the list does not rewrite an open panel's choice", async () => {
    const openNewPanel = async (kind: "tui" | "sdk") => {
      page?.unmount();
      localStorage.setItem("claude-ui.sidebarView", JSON.stringify({ kind }));
      page = renderApp();
      await settle();
      document.querySelector<HTMLElement>('[data-testid="tab-new"]')!.click();
      flushSync();
      await settle(0);
    };
    const mode = (which: "tui" | "sdk") => document.querySelector<HTMLElement>(`[data-testid="session-mode-${which}"]`)!;
    await openNewPanel("sdk");
    expect(mode("sdk").getAttribute("aria-pressed")).toBe("true");
    await openNewPanel("tui");
    expect(mode("tui").getAttribute("aria-pressed")).toBe("true");
    // The panel is open with its TUI pick: switching the sidebar list leaves that pick alone.
    mode("tui").click();
    flushSync();
    await settle(0);
    document.querySelector<HTMLElement>('[data-testid="sidebar-kind-sdk"]')!.click();
    flushSync();
    await settle(0);
    expect(mode("tui").getAttribute("aria-pressed")).toBe("true");
    expect(mode("sdk").getAttribute("aria-pressed")).toBe("false");
  });

  it("the default TUI mode moves a Side draft to the Hub project when the tab opens (before Enter can send it)", async () => {
    showList("tui");
    await openNew("/p/side");
    expect(chip().textContent).toContain("local");
    expect(document.querySelector('[data-testid="project-not-allowed"]')).toBeNull();
    // The Side row stays visibly disabled in the TUI picker, with its reason.
    chip().click();
    flushSync();
    await settle(0);
    const side = document.querySelector<HTMLElement>('[data-testid="project-option"][data-project="/p/side"]')!;
    expect(side.dataset.disabled).toBeDefined();
    expect(side.textContent).toContain("TUI sessions run on this machine only");
  });
});

describe("TUI actions in the shell (R15)", () => {
  beforeEach(() => showList("tui"));

  it("starting a new session creates a TUI session named after its folder", async () => {
    page = renderApp();
    await settle();
    await newSessionIn("/p/demo");
    const box = document.querySelector<HTMLTextAreaElement>('[data-testid="new-session-tab"] textarea')!;
    box.value = "hello";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/p/demo", name: "demo" }));
  });

  it("A3 a new-session draft image is uploaded and its path typed into the TUI (never silently dropped)", async () => {
    replies["fs.upload"] = { path: "/uploads/u-1/image-1.png" };
    page = renderApp();
    await settle();
    await newSessionIn("/p/demo");
    const box = document.querySelector<HTMLTextAreaElement>('[data-testid="new-session-tab"] textarea')!;
    const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { files: [file] } });
    box.dispatchEvent(paste);
    await new Promise((r) => setTimeout(r, 20));
    await settle();
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    flushSync();
    await new Promise((r) => setTimeout(r, 20));
    await settle();
    // The image goes to the TUI session's uploads folder (a TUI session has no SDK prompt to carry it)...
    expect(asks()).toContainEqual(expect.objectContaining({ type: "fs.upload", name: "image-1.png", sessionId: row.id }));
    // ... and its local path is typed into the TUI terminal input.
    expect(asks()).toContainEqual(expect.objectContaining({ type: "terminal.input", terminalId: expect.stringMatching(/^tui:/), data: "/uploads/u-1/image-1.png " }));
  });

it("Continue in TUI re-keys the SDK session's open tab in place and opens the terminal (the client that asked)", async () => {
    showList("sdk");
    const sdkRow = { ...base("33333333-3333-3333-3333-333333333333", "Sdk resume"), mode: "sdk" as const, transcript: true, terminalId: undefined } as SessionListItem;
    replies["session.list"] = { sessions: [row, sdkRow], projects: ["/p/demo"] };
    // The real daemon broadcasts the reverse handoff before it replies; the requesting client runs the same move.
    replies["tui.create"] = () => {
      replies["session.list"] = { sessions: [row], projects: ["/p/demo"] };
      sessionsChanged({ type: "sessions.changed", handoff: { from: sdkRow.id, to: row.id } });
      return { session: row };
    };
    location.hash = `#${sdkRow.id}`;
    page = renderApp();
    await settle();
    expect(document.querySelector(`[data-tab-id="${sdkRow.id}"]`)).toBeTruthy();
    await menuOpen("Sdk resume");
    document.querySelector<HTMLElement>('[data-testid="action-open-tui"]')!.click();
    flushSync();
    await settle(0);
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/p/demo", resumeSessionId: sdkRow.id, userTitle: true }));
    // The open tab moved in place (one tab, the terminal id) and the hash followed it; the old id is gone.
    expect(location.hash).toBe(`#${row.id}`);
    expect(document.querySelectorAll(`[data-tab-id="${row.id}"]`)).toHaveLength(1);
    expect(document.querySelector(`[data-tab-id="${sdkRow.id}"]`)).toBeFalsy();
    // The terminal owner is not subscribed as an SDK session.
    expect(asks().some((m) => m.type === "session.subscribe" && m.sessionId === row.id)).toBe(false);
  });

  it("Continue in TUI on an external row opens the new tab and closes the read-only one", async () => {
    showList("tui");
    const ext = { ...base("44444444-4444-4444-4444-444444444444", "Tailscale"), externalTui: true, tuiState: "exited" as const, state: "idle" as const, transcript: true };
    const created = base("55555555-5555-5555-5555-555555555555", "Tailscale", { state: "running" });
    replies["session.list"] = { sessions: [ext], projects: ["/p/demo"] };
    // The daemon replaces the external row with the TUI record (one conversation, one row).
    replies["tui.create"] = () => {
      replies["session.list"] = { sessions: [created], projects: ["/p/demo"] };
      sessionsChanged({ type: "sessions.changed" });
      return { session: created };
    };
    location.hash = `#${ext.id}`;
    page = renderApp();
    await settle();
    expect(document.querySelector(`[data-tab-id="${ext.id}"]`)).toBeTruthy();
    await menuOpen("Tailscale");
    document.querySelector<HTMLElement>('[data-testid="action-open-tui"]')!.click();
    flushSync();
    await settle(0);
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/p/demo", resumeSessionId: ext.id, userTitle: true }));
    // The adopted conversation shows in its new TUI tab; the old external tab is gone.
    expect(location.hash).toBe(`#${created.id}`);
    expect(document.querySelector(`[data-tab-id="${created.id}"]`)).toBeTruthy();
    expect(document.querySelector(`[data-tab-id="${ext.id}"]`)).toBeFalsy();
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

  it("Resume (an exited row) sends tui.restart, never an SDK request, and opens the session", async () => {
    replies["session.list"] = { sessions: [{ ...row, state: "closed", tuiState: "exited" }], projects: ["/p/demo"] };
    page = renderApp();
    await settle();
    await menuOpen("Demo tui");
    document.querySelector<HTMLElement>('[data-testid="action-restart"]')!.click();
    flushSync();
    await settle(0);
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.restart", sessionId: row.id }));
    expect(asks().some((m) => m.type === "session.create" || m.type === "session.prompt")).toBe(false);
    // The action shows its result: the tab opens on the resumed Session, no second click on the row.
    expect(location.hash).toBe(`#${row.id}`);
    expect(document.querySelector(`[data-tab-id="${row.id}"]`)).toBeTruthy();
  });

  it("Resume with no transcript shows the resume error; it never starts a new conversation", async () => {
    replies["session.list"] = { sessions: [{ ...row, state: "closed", tuiState: "exited" }], projects: ["/p/demo"] };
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

  it("A1 Close session (a running row) sends tui.close, distinct from Delete", async () => {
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
    expect(document.querySelector('[data-testid="delete-dialog"]')?.textContent).toContain("Remove terminal session?");
    expect(document.querySelector('[data-testid="delete-dialog"]')?.textContent).toContain("Its Claude Code transcript is kept.");
    document.querySelector<HTMLElement>('[data-testid="delete-confirm"]')!.click();
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.delete", sessionId: row.id }));
    expect(asks().some((m) => m.type === "session.delete")).toBe(false);
  });

  it("an SDK row's Delete keeps the SDK wording", async () => {
    showList("sdk");
    const only = sdkRow("44444444-4444-4444-4444-444444444444", "Sdk delete");
    replies["session.list"] = { sessions: [only], projects: ["/p/demo"] };
    page = renderApp();
    await settle();
    await menuOpen("Sdk delete");
    document.querySelector<HTMLElement>('[data-testid="action-delete"]')!.click();
    flushSync();
    await settle(0);
    const dialog = document.querySelector('[data-testid="delete-dialog"]')?.textContent ?? "";
    expect(dialog).toContain("Delete session?");
    expect(dialog).not.toContain("Remove terminal session?");
    expect(dialog).toContain("transcript are removed");
  });
});

describe("Continue in SDK (GH-17)", () => {
  const disabled = (n: HTMLElement) => n.hasAttribute("data-disabled") || n.getAttribute("aria-disabled") === "true";
  const EXTERNAL = "33333333-3333-3333-3333-333333333333";
  const externalRow = (state: "exited" | "running"): SessionListItem =>
    ({
      ...base(EXTERNAL, "External one"),
      mode: "tui",
      externalTui: true,
      tuiState: state,
      state: state === "exited" ? "idle" : state,
      transcript: true,
    }) as SessionListItem;

  it("appears for an exited terminal row and sends tui.handoff", async () => {
    showList("tui");
    replies["session.list"] = { sessions: [{ ...row, state: "idle", tuiState: "exited" }], projects: ["/p/demo"] };
    page = renderApp();
    await settle();
    await menuOpen("Demo tui");
    const item = document.querySelector<HTMLElement>('[data-testid="action-handoff-sdk"]')!;
    expect(item.textContent).toContain("Continue in SDK");
    expect(disabled(item)).toBe(false);
    item.click();
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.handoff", sessionId: row.id }));
  });

  it("the asking client opens the session it handed off to when the source tab was closed", async () => {
    showList("tui");
    const to = sdkRow("77777777-7777-7777-7777-777777777777", "After");
    replies["session.list"] = { sessions: [{ ...row, state: "idle", tuiState: "exited" }], projects: ["/p/demo"] };
    // The daemon broadcasts the handoff and lists the SDK row; the reply names the new owner.
    replies["tui.handoff"] = () => {
      replies["session.list"] = { sessions: [to], projects: ["/p/demo"] };
      sessionsChanged({ type: "sessions.changed", handoff: { from: row.id, to: to.id } });
      return { sessionId: to.id };
    };
    page = renderApp();
    await settle();
    await menuOpen("Demo tui");
    document.querySelector<HTMLElement>('[data-testid="action-handoff-sdk"]')!.click();
    flushSync();
    await settle(0);
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.handoff", sessionId: row.id }));
    // The SDK session the handoff created is shown, not just listed.
    expect(location.hash).toBe(`#${to.id}`);
    expect(document.querySelector(`[data-tab-id="${to.id}"]`)).toBeTruthy();
  });

  it("is disabled with a reason while the terminal runs; a click sends nothing", async () => {
    showList("tui");
    replies["session.list"] = { sessions: [{ ...row, state: "running", tuiState: "running" }], projects: ["/p/demo"] };
    page = renderApp();
    await settle();
    await menuOpen("Demo tui");
    const item = document.querySelector<HTMLElement>('[data-testid="action-handoff-sdk"]')!;
    expect(disabled(item)).toBe(true);
    expect(document.querySelector('[data-testid="handoff-sdk-reason"]')?.textContent).toContain("Close the session first");
    item.click();
    flushSync();
    await settle(0);
    expect(asks().some((m) => m.type === "tui.handoff")).toBe(false);
  });

  it("an external row offers Continue in SDK once its terminal exited; the row stays read-only otherwise", async () => {
    showList("tui");
    const external = externalRow("exited");
    replies["session.list"] = { sessions: [external], projects: ["/p/demo"] };
    page = renderApp();
    await settle();
    await menuOpen("External one");
    const item = document.querySelector<HTMLElement>('[data-testid="action-handoff-sdk"]')!;
    expect(item.textContent).toContain("Continue in SDK");
    expect(disabled(item)).toBe(false);
    // No Resume / Close session / Delete: the terminal owns the conversation.
    expect(document.querySelector('[data-testid="action-restart"]')).toBeFalsy();
    expect(document.querySelector('[data-testid="action-close-session"]')).toBeFalsy();
    expect(document.querySelector('[data-testid="action-delete"]')).toBeFalsy();
    item.click();
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.handoff", sessionId: EXTERNAL }));
  });

  it("an external row with a live terminal disables Continue in SDK and sends nothing", async () => {
    showList("tui");
    replies["session.list"] = { sessions: [externalRow("running")], projects: ["/p/demo"] };
    page = renderApp();
    await settle();
    await menuOpen("External one");
    const item = document.querySelector<HTMLElement>('[data-testid="action-handoff-sdk"]')!;
    expect(disabled(item)).toBe(true);
    expect(document.querySelector('[data-testid="handoff-sdk-reason"]')?.textContent).toContain("Exit the terminal first");
    item.click();
    flushSync();
    await settle(0);
    expect(asks().some((m) => m.type === "tui.handoff")).toBe(false);
  });

  it("an external handoff refusal shows readable copy naming the live terminal", async () => {
    showList("tui");
    replies["session.list"] = { sessions: [externalRow("exited")], projects: ["/p/demo"] };
    replies["tui.handoff"] = () => Promise.reject(Object.assign(new Error("running in a terminal"), { code: "terminal_running" }));
    page = renderApp();
    await settle();
    await menuOpen("External one");
    document.querySelector<HTMLElement>('[data-testid="action-handoff-sdk"]')!.click();
    flushSync();
    await settle();
    expect(page.el.textContent).toContain("That conversation is running in a terminal or another CLI; exit it first.");
  });

  it("a client that did not ask follows the broadcast: the open tab and the URL hash re-key in place", async () => {
    const from = sdkRow("55555555-5555-5555-5555-555555555555", "Before");
    const to = sdkRow("66666666-6666-6666-6666-666666666666", "After");
    replies["session.list"] = { sessions: [from], projects: ["/p/demo"] };
    location.hash = `#${from.id}`;
    page = renderApp();
    await settle();
    expect(document.querySelector(`[data-tab-id="${from.id}"]`)).toBeTruthy();
    // The daemon removed the old row and lists the new one; the handoff frame names both ids.
    replies["session.list"] = { sessions: [to], projects: ["/p/demo"] };
    sessionsChanged({ type: "sessions.changed", handoff: { from: from.id, to: to.id } });
    await settle();
    await settle();
    expect(location.hash).toBe(`#${to.id}`);
    expect(document.querySelector(`[data-tab-id="${to.id}"]`)).toBeTruthy();
    expect(document.querySelector(`[data-tab-id="${from.id}"]`)).toBeFalsy();
    expect(document.querySelector(`[data-testid="session-item"][data-session-id="${to.id}"]`)).toBeTruthy();
  });
});

describe("Continue in TUI follows the reverse handoff broadcast (GH-20)", () => {
  it("moves an open SDK tab and the hash to the new terminal Session ID; it never subscribes it as SDK", async () => {
    const from = sdkRow("55555555-5555-5555-5555-555555555555", "Sdk before");
    const to = base("66666666-6666-6666-6666-666666666666", "Terminal after", { tuiState: "running" });
    replies["session.list"] = { sessions: [from], projects: ["/p/demo"] };
    location.hash = `#${from.id}`;
    page = renderApp();
    await settle();
    expect(document.querySelector(`[data-tab-id="${from.id}"]`)).toBeTruthy();
    // The daemon flipped the conversation to a terminal: its catalogue row is gone and the TUI row is listed.
    replies["session.list"] = { sessions: [to], projects: ["/p/demo"] };
    sessionsChanged({ type: "sessions.changed", handoff: { from: from.id, to: to.id } });
    await settle();
    await settle();
    expect(location.hash).toBe(`#${to.id}`);
    expect(document.querySelector(`[data-tab-id="${to.id}"]`)).toBeTruthy();
    expect(document.querySelector(`[data-tab-id="${from.id}"]`)).toBeFalsy();
    // The reverse direction must not fall back to the SDK path (that would restore a terminal-owned history).
    expect(asks().some((m) => m.type === "session.subscribe" && m.sessionId === to.id)).toBe(false);
  });
});
