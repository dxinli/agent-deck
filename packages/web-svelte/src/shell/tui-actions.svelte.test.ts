// @module-tag user-visible
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "svelte";
import type { SessionListItem } from "@claude-ui/protocol";
import { replies, renderApp, resetFakeDaemon, sent, sessionsChanged, settle, tabIds } from "./app-test-utils.svelte.ts";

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

  it("the SDK form (the list's default kind) keeps a Side project allowed, also after an engine switch", async () => {
    await openNew("/p/local");
    expect(document.querySelector('[data-testid="prompt-box"]')).not.toBeNull();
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
    // The engine branch did not turn the card into a TUI one, so the Side project is not disabled by a TUI gate.
    chip().click();
    flushSync();
    await settle(0);
    const side = document.querySelector<HTMLElement>('[data-testid="project-option"][data-project="/p/side"]')!;
    expect(side.dataset.disabled).toBeUndefined();
  });

  it("the sidebar list is the one TUI | SDK switch and decides the new-session form (SESSION-KINDS §8)", async () => {
    const openNewPanel = async (kind: "tui" | "sdk") => {
      page?.unmount();
      localStorage.setItem("claude-ui.sidebarView", JSON.stringify({ kind }));
      page = renderApp();
      await settle();
      document.querySelector<HTMLElement>('[data-testid="tab-new"]')!.click();
      flushSync();
      await settle(0);
    };
    const form = () => ({
      composer: !!document.querySelector('[data-testid="prompt-box"]'),
      launcher: !!document.querySelector('[data-testid="tui-launcher"]'),
    });
    await openNewPanel("sdk");
    expect(form()).toEqual({ composer: true, launcher: false });
    await openNewPanel("tui");
    expect(form()).toEqual({ composer: false, launcher: true });
    // The card carries no switch of its own: the control is above the session list.
    expect(document.querySelector('[data-testid="session-mode"]')).toBeNull();
    // Switching the list rewrites the open panel.
    document.querySelector<HTMLElement>('[data-testid="sidebar-kind-sdk"]')!.click();
    flushSync();
    await settle(0);
    expect(form()).toEqual({ composer: true, launcher: false });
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
    // The TUI form is a launch block, not the composer: the start is one click and sends no first message.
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
    // tui.rename makes it a user title: a /clear in the terminal then keeps it.
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.rename", sessionId: row.id, name: "Sprint notes" }));
  });

  it("Continue in TUI from the SDK header re-keys the open tab in place and opens the terminal (the client that asked)", async () => {
    showList("sdk");
    const sdkRow = { ...base("33333333-3333-3333-3333-333333333333", "Sdk resume"), mode: "sdk" as const, transcript: true, terminalId: undefined } as SessionListItem;
    replies["session.list"] = { sessions: [row, sdkRow], projects: ["/p/demo"] };
    replies["session.subscribe"] = { logEpoch: "e1", seq: 0, session: sdkRow };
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
    const trigger = document.querySelector<HTMLElement>('[data-testid="session-header-menu"]')!;
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await settle(0);
    await settle(0);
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

  it("Continue in TUI from the SDK header shows a readable mapped error on a daemon refusal", async () => {
    showList("sdk");
    const sdkRow = { ...base("44444444-4444-4444-4444-444444444444", "Sdk busy"), mode: "sdk" as const, transcript: true, terminalId: undefined } as SessionListItem;
    replies["session.list"] = { sessions: [row, sdkRow], projects: ["/p/demo"] };
    replies["session.subscribe"] = { logEpoch: "e1", seq: 0, session: sdkRow };
    replies["tui.create"] = () => Promise.reject(Object.assign(new Error("that conversation is running in a terminal or another CLI; exit it first"), { code: "session_running" }));
    location.hash = `#${sdkRow.id}`;
    page = renderApp();
    await settle();
    const trigger = document.querySelector<HTMLElement>('[data-testid="session-header-menu"]')!;
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await settle(0);
    await settle(0);
    document.querySelector<HTMLElement>('[data-testid="action-open-tui"]')!.click();
    flushSync();
    await settle();
    expect(page.el.textContent).toContain("That conversation is running in a terminal or another CLI; exit it first, then continue in TUI.");
    expect(location.hash).toBe(`#${sdkRow.id}`);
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
  const openTuiHeader = async () => {
    document.querySelector<HTMLElement>('[data-testid="tui-header-menu"]')!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await settle(0);
    await settle(0);
  };

  it("the owned TUI header offers Continue in SDK once exited, sends tui.handoff and shows the SDK session", async () => {
    showList("tui");
    const to = sdkRow("77777777-7777-7777-7777-777777777777", "After");
    replies["session.list"] = { sessions: [{ ...row, state: "idle", tuiState: "exited" }], projects: ["/p/demo"] };
    replies["tui.handoff"] = () => {
      replies["session.list"] = { sessions: [to], projects: ["/p/demo"] };
      sessionsChanged({ type: "sessions.changed", handoff: { from: row.id, to: to.id } });
      return { sessionId: to.id };
    };
    location.hash = `#${row.id}`;
    page = renderApp();
    await settle();
    await openTuiHeader();
    const item = document.querySelector<HTMLElement>('[data-testid="action-handoff-sdk"]')!;
    expect(item.textContent).toContain("Continue in SDK");
    expect(disabled(item)).toBe(false);
    item.click();
    flushSync();
    await settle(0);
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.handoff", sessionId: row.id }));
    expect(location.hash).toBe(`#${to.id}`);
    expect(document.querySelector(`[data-tab-id="${to.id}"]`)).toBeTruthy();
  });

  it("the owned TUI header disables Continue in SDK with a reason while the terminal runs; a click sends nothing", async () => {
    showList("tui");
    replies["session.list"] = { sessions: [{ ...row, state: "running", tuiState: "running" }], projects: ["/p/demo"] };
    location.hash = `#${row.id}`;
    page = renderApp();
    await settle();
    await openTuiHeader();
    const item = document.querySelector<HTMLElement>('[data-testid="action-handoff-sdk"]')!;
    expect(disabled(item)).toBe(true);
    expect(document.querySelector('[data-testid="handoff-sdk-reason"]')?.textContent).toContain("Close the session first");
    item.click();
    flushSync();
    await settle(0);
    expect(asks().some((m) => m.type === "tui.handoff")).toBe(false);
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

describe("Clicking an external terminal row (GH-39)", () => {
  const EXTERNAL = "44444444-4444-4444-4444-444444444444";
  const CREATED = "55555555-5555-5555-5555-555555555555";
  const externalRow = (state: "exited" | "running"): SessionListItem =>
    ({
      ...base(EXTERNAL, "Tailscale"),
      externalTui: true,
      tuiState: state,
      state: state === "exited" ? "idle" : state,
      transcript: true,
    }) as SessionListItem;
  const clickRow = (id: string) => {
    rowEl(id)!.click();
    flushSync();
  };

  it("running: opens the read-only transcript tab with the external notice, no create, and no header menu", async () => {
    showList("tui");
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

  it("lists external rows only in the TUI list", async () => {
    const ext = externalRow("running");
    replies["session.list"] = { sessions: [ext], projects: ["/p/demo"] };
    showList("sdk");
    page = renderApp();
    await settle();
    expect(rowEl(ext.id)).toBeNull();
    page.unmount();
    showList("tui");
    page = renderApp();
    await settle();
    expect(rowEl(ext.id)).toBeTruthy();
  });

  it("exited: adopts directly with Continue in TUI semantics, busy while pending, repeated clicks ignored, no read-only tab first", async () => {
    showList("tui");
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
      expect.objectContaining({ type: "tui.create", cwd: "/p/demo", name: "Tailscale", resumeSessionId: ext.id, userTitle: true }),
    ]);
    // No read-only tab opens while adoption is in flight.
    expect(location.hash).not.toBe(`#${ext.id}`);
    expect(document.querySelector(`[data-tab-id="${ext.id}"]`)).toBeFalsy();
    const row = rowEl(ext.id)!;
    expect(row.getAttribute("aria-busy")).toBe("true");
    expect(row.querySelector(".animate-spin")).not.toBeNull();
    // Repeated clicks are ignored.
    row.click();
    row.click();
    flushSync();
    await settle(0);
    expect(asks().filter((m) => m.type === "tui.create")).toHaveLength(1);
    finish();
    await settle();
    await settle();
    expect(asks().filter((m) => m.type === "tui.create")).toHaveLength(1);
    expect(location.hash).toBe(`#${created.id}`);
    expect(document.querySelector(`[data-tab-id="${created.id}"]`)).toBeTruthy();
    expect(document.querySelector(`[data-tab-id="${ext.id}"]`)).toBeFalsy();
  });

  it("exited: success opens the new TUI tab and closes the open read-only external tab", async () => {
    showList("tui");
    const ext = externalRow("exited");
    const created = base(CREATED, "Tailscale", { state: "running" });
    replies["session.list"] = { sessions: [ext], projects: ["/p/demo"] };
    replies["tui.create"] = () => {
      replies["session.list"] = { sessions: [created], projects: ["/p/demo"] };
      sessionsChanged({ type: "sessions.changed" });
      return { session: created };
    };
    location.hash = `#${ext.id}`;
    page = renderApp();
    await settle();
    expect(document.querySelector(`[data-tab-id="${ext.id}"]`)).toBeTruthy();
    clickRow(ext.id);
    await settle();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/p/demo", name: "Tailscale", resumeSessionId: ext.id, userTitle: true }));
    expect(location.hash).toBe(`#${created.id}`);
    expect(document.querySelector(`[data-tab-id="${created.id}"]`)).toBeTruthy();
    expect(document.querySelector(`[data-tab-id="${ext.id}"]`)).toBeFalsy();
  });

  it.each([
    ["session_running", "That conversation is running in a terminal or another CLI; exit it first, then continue in TUI."],
    ["no_transcript", "No transcript of that conversation in this folder."],
    ["busy", "Another action on this session is in progress; try again."],
  ])("exited: failure (%s) shows the mapped error, refreshes the list and opens no tab", async (code, message) => {
    showList("tui");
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
    expect(location.hash).toBe("");
    expect(document.querySelector(`[data-tab-id="${ext.id}"]`)).toBeFalsy();
    expect(document.querySelector(`[data-tab-id="${CREATED}"]`)).toBeFalsy();
    expect(document.querySelector('[data-testid="session-area"]')?.classList.contains("hidden")).toBe(true);
    expect(rowEl(ext.id)!.getAttribute("aria-busy")).toBeNull();
  });
});

describe("sidebar row click on a TUI Session (GH-38)", () => {
  const exited = () => ({ ...row, state: "closed", tuiState: "exited" });
  let finishRestart: ((v: unknown) => void) | undefined;
  const pendingRestart = () => {
    finishRestart = undefined;
    replies["tui.restart"] = () => new Promise((r) => (finishRestart = r));
  };

  it("clicking an exited owned TUI row resumes it directly, shows busy, ignores repeated clicks, and opens the tab only on success", async () => {
    showList("tui");
    replies["session.list"] = { sessions: [exited()], projects: ["/p/demo"] };
    pendingRestart();
    page = renderApp();
    await settle();
    const item = () => rowEl(row.id)!;
    item().click();
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.restart", sessionId: row.id }));
    // No tab before the restart answers.
    expect(document.querySelector(`[data-tab-id="${row.id}"]`)).toBeFalsy();
    expect(item().getAttribute("aria-busy")).toBe("true");
    expect(item().textContent).toContain("Resuming…");
    // A second click while pending sends nothing.
    item().click();
    flushSync();
    await settle(0);
    expect(asks().filter((m) => m.type === "tui.restart")).toHaveLength(1);
    finishRestart!({ session: { ...exited(), state: "running" }, resumed: true });
    await settle();
    await settle();
    expect(location.hash).toBe(`#${row.id}`);
    expect(document.querySelector(`[data-tab-id="${row.id}"]`)).toBeTruthy();
    expect(item().getAttribute("aria-busy")).toBeNull();
  });

  it.each([
    ["no_transcript", "No transcript of that conversation in this folder."],
    ["busy", "Another action on this session is in progress; try again."],
    ["not_exited", "This session is already running."],
    ["session_running", "That conversation is running in a terminal or another CLI; exit it first, then continue in TUI."],
  ])("a failed Resume (%s) opens no tab, shows the mapped error, refreshes the list, and clears the busy row", async (code, text) => {
    showList("tui");
    replies["session.list"] = { sessions: [exited()], projects: ["/p/demo"] };
    replies["tui.restart"] = () => Promise.reject(Object.assign(new Error("daemon detail"), { code }));
    page = renderApp();
    await settle();
    const beforeLists = asks().filter((m) => m.type === "session.list").length;
    rowEl(row.id)!.click();
    flushSync();
    await settle();
    await settle(0);
    expect(asks().filter((m) => m.type === "tui.restart")).toHaveLength(1);
    expect(document.querySelector(`[data-tab-id="${row.id}"]`)).toBeFalsy();
    expect(location.hash).not.toBe(`#${row.id}`);
    expect(page.el.textContent).toContain(text);
    expect(asks().filter((m) => m.type === "session.list").length).toBeGreaterThan(beforeLists);
    expect(rowEl(row.id)!.getAttribute("aria-busy")).toBeNull();
  });

  it.each(["running", "needs_input", "idle"] as const)("clicking a %s owned TUI row still opens its tab without restarting it", async (st) => {
    showList("tui");
    const live = { ...row, state: st, tuiState: st };
    replies["session.list"] = { sessions: [live], projects: ["/p/demo"] };
    page = renderApp();
    await settle();
    rowEl(row.id)!.click();
    flushSync();
    await settle();
    expect(asks().some((m) => m.type === "tui.restart")).toBe(false);
    expect(location.hash).toBe(`#${row.id}`);
    expect(tabIds(document)).toContain(row.id);
  });

  it("an exited row whose tab is already open resumes it and focuses that tab", async () => {
    showList("tui");
    const other = base("33333333-3333-3333-3333-333333333333", "Other tui", { state: "running", tuiState: "running" });
    replies["session.list"] = { sessions: [exited(), other], projects: ["/p/demo"] };
    replies["tui.restart"] = { session: { ...exited(), state: "running" }, resumed: true };
    location.hash = `#${row.id}`;
    page = renderApp();
    await settle();
    expect(asks().some((m) => m.type === "tui.restart")).toBe(false);
    expect(tabIds(document)).toContain(row.id);
    // Another tab is active first.
    rowEl(other.id)!.click();
    flushSync();
    await settle();
    expect(location.hash).toBe(`#${other.id}`);
    // Clicking the exited row resumes it; its existing tab is focused, not duplicated.
    rowEl(row.id)!.click();
    flushSync();
    await settle();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.restart", sessionId: row.id }));
    expect(location.hash).toBe(`#${row.id}`);
    expect(tabIds(document).filter((id) => id === row.id)).toHaveLength(1);
  });

  it("a URL/deep link to an exited TUI row opens its tab without resuming it", async () => {
    showList("tui");
    replies["session.list"] = { sessions: [exited()], projects: ["/p/demo"] };
    location.hash = `#${row.id}`;
    page = renderApp();
    await settle();
    expect(asks().some((m) => m.type === "tui.restart")).toBe(false);
    expect(tabIds(document)).toContain(row.id);
  });

  it("the command palette opens an exited TUI row's tab without resuming it", async () => {
    showList("tui");
    replies["session.list"] = { sessions: [exited()], projects: ["/p/demo"] };
    page = renderApp();
    await settle();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true }));
    flushSync();
    await settle(0);
    const option = [...document.querySelectorAll<HTMLElement>('[data-testid="palette"] [role="option"]')].find((o) => o.textContent?.includes("Demo tui"));
    expect(option).toBeTruthy();
    option!.click();
    flushSync();
    await settle();
    expect(asks().some((m) => m.type === "tui.restart")).toBe(false);
    expect(location.hash).toBe(`#${row.id}`);
    expect(tabIds(document)).toContain(row.id);
  });

  it("a notification open of an exited TUI row opens its tab without resuming it", async () => {
    showList("tui");
    replies["session.list"] = { sessions: [exited()], projects: ["/p/demo"] };
    let onMessage: ((e: MessageEvent) => void) | undefined;
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { addEventListener: (type: string, fn: (e: MessageEvent) => void) => type === "message" && (onMessage = fn), removeEventListener() {} },
    });
    try {
      page = renderApp();
      await settle();
      expect(onMessage).toBeTruthy();
      onMessage!({ data: { type: "open", sessionId: row.id } } as MessageEvent);
      flushSync();
      await settle();
      expect(asks().some((m) => m.type === "tui.restart")).toBe(false);
      expect(location.hash).toBe(`#${row.id}`);
      expect(tabIds(document)).toContain(row.id);
    } finally {
      Reflect.deleteProperty(navigator, "serviceWorker");
    }
  });

  it("reopening a closed tab of an exited TUI row does not resume it", async () => {
    showList("tui");
    replies["session.list"] = { sessions: [exited()], projects: ["/p/demo"] };
    location.hash = `#${row.id}`;
    page = renderApp();
    await settle();
    expect(tabIds(document)).toContain(row.id);
    document.querySelector<HTMLElement>(`[data-tab-id="${row.id}"] [data-testid="tab-close"]`)!.click();
    flushSync();
    await settle();
    expect(tabIds(document)).not.toContain(row.id);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "T", code: "KeyT", altKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    flushSync();
    await settle();
    expect(tabIds(document)).toContain(row.id);
    expect(asks().some((m) => m.type === "tui.restart")).toBe(false);
  });
});
