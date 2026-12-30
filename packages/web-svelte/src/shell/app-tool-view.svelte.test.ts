// @module-tag user-visible
// Whole-shell Tool view routing and lifecycle: pathname routes, workspace unmount/remount, TUI re-attach/replay,
// history source / back / forward, direct URL fallback, PWA launch and legacy storage degradation.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@agent-deck/protocol";
import { clearDrafts } from "@web/drafts.ts";
import { applyLaunch } from "@web/launch-queue.ts";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { renderApp, replies, resetFakeDaemon, sent, setStatus, settle, tabIds } from "./app-test-utils.svelte.ts";
import { resetShellMockState, shellMockState } from "./app-shell-test-mocks.ts";

vi.mock("@xterm/xterm", async () => (await import("./app-shell-test-mocks.ts")).xtermModule());
vi.mock("@xterm/addon-fit", async () => (await import("./app-shell-test-mocks.ts")).fitAddonModule());
vi.mock("@web/client.ts", async (orig) => (await import("./app-shell-test-mocks.ts")).clientModule(await orig<typeof import("@web/client.ts")>()));

// CodeMirror measures text on animation frames; jsdom has no Range geometry.
const rangeProto = Range.prototype as { getClientRects?: () => unknown; getBoundingClientRect?: () => unknown };
rangeProto.getClientRects ??= () => Object.assign([], { item: () => null });
rangeProto.getBoundingClientRect ??= () => new DOMRect();

const ID = "11111111-2222-3333-4444-555555555555";
const SNAP = Buffer.from("snapshot-line\r\n").toString("base64");
const session = (): SessionListItem => ({ ...TEST_CLI_FIELDS, id: ID, cwd: "/p/demo", state: "idle", title: "Demo", lastActivity: 0, transcript: true, terminalId: `tui:${ID}` });
const emptyDatabases = () => ({ machine: { status: "ok", platform: "linux", sources: [] }, projects: { status: "ok", sources: [] } });

let page: ReturnType<typeof renderApp>;
const q = <T extends Element = HTMLElement>(sel: string) => page.el.querySelector<T>(sel);
const doc = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const attachCount = () => sent.filter((m) => m.type === "tui.attach" && m.sessionId === ID).length;
const click = async (el: Element) => {
  (el as HTMLElement).click();
  await settle();
};

function seedReplies(extra: Record<string, unknown> = {}) {
  Object.assign(replies, {
    "session.list": { sessions: [session()], projects: ["/p/demo"] },
    "models.list": { models: [] },
    "fs.list": { entries: [] },
    "fs.search": { paths: [] },
    "git.repos": { repos: [] },
    "terminal.list": { terminals: [] },
    "tui.attach": { sessionId: ID, terminalId: `tui:${ID}`, scrollback: SNAP },
    "tui.transcript": { parts: [] },
    "databases.list": emptyDatabases(),
    "machine.info": (m: { side?: string }) => ({ side: m.side ?? "local", platform: "linux", home: "/home/u", roots: ["/home/u"], wholeMachine: true, homeUsable: true, terminalUsable: true, syntheticRoots: false }),
    "machine.list": (m: { path?: string | null }) => ({ path: m.path ?? "/home/u", entries: [] }),
    "machine.read": { content: "", mtime: 1, writable: true },
    "machine.terminal.list": { terminals: [] },
    ...extra,
  });
}

async function mountAt(url: string) {
  history.replaceState(null, "", url);
  page = renderApp();
  await settle();
}

beforeEach(() => {
  resetFakeDaemon();
  clearDrafts();
  localStorage.clear();
  sessionStorage.clear();
  resetShellMockState();
  history.replaceState(null, "", "/");
});

afterEach(() => {
  page?.unmount();
  window.dispatchEvent(new Event("pagehide"));
  localStorage.clear();
  sessionStorage.clear();
});

describe("opening a Tool view from the workspace", () => {
  it("renders Databases at /tools/databases, unmounts the workspace tree, keeps the session running and Back restores the Session with a re-attach and replay", async () => {
    seedReplies();
    await mountAt(`/#${ID}`);
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });
    expect.soft(tabIds(page.el), "workspace Session tab").toEqual([ID]);
    const tabsBefore = localStorage.getItem("agent-deck.tabs") ?? "[]";

    await click(doc('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "Tool view pathname").toBe("/tools/databases");
    expect.soft(location.hash, "Tool view has no Session hash").toBe("");
    expect.soft(q('[data-testid="tool-view"]')?.dataset.tool, "Tool view frame").toBe("databases");
    expect.soft(q('[data-testid="tool-view-title"]')?.textContent, "Tool view title").toBe("Databases");
    expect.soft(q('[data-testid="tool-view-back"]'), "Back button present").not.toBeNull();
    // The workspace tree is unmounted: no titlebar, tabs, sidebar, session area or terminal components.
    expect.soft(q('[data-testid="titlebar"]'), "titlebar unmounted").toBeNull();
    expect.soft(q('[data-testid="tab-strip"]'), "tab strip unmounted").toBeNull();
    expect.soft(q('[data-testid="sidebar"]'), "sidebar unmounted").toBeNull();
    expect.soft(q('[data-testid="session-area"]'), "session area unmounted").toBeNull();
    expect.soft(q('[data-testid="terminal-view"]'), "terminal view unmounted").toBeNull();
    expect.soft(q(`[data-session-id="${ID}"]`), "session row unmounted").toBeNull();
    // The tool page works on the same connection; no second App/connection is created.
    expect.soft(shellMockState.connects, "single App/connection").toBe(1);
    expect.soft(sent, "databases.list requested on the same client").toContainEqual(expect.objectContaining({ type: "databases.list" }));
    // The session is only detached, never killed, and the Tool view is not persisted into workspace layout storage.
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "tui.detach", sessionId: ID })), { timeout: 3000 });
    expect.soft(sent.some((m) => /^(tui\.(kill|stop)|session\.(stop|delete))$/.test(m.type)), "session only detached, never killed").toBe(false);
    expect.soft(localStorage.getItem("agent-deck.tabs") ?? "[]", "layout storage unchanged").toBe(tabsBefore);
    expect.soft(localStorage.getItem("agent-deck.tabs") ?? "[]", "no databases tab persisted").not.toContain("databases");
    expect.soft(localStorage.getItem("agent-deck.standalone-active"), "removed standalone-active key stays absent").toBeNull();

    // In-app Back returns to the source workspace URL including the Session hash and replays the terminal snapshot.
    shellMockState.writes.length = 0;
    const before = attachCount();
    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(location.hash).toBe(`#${ID}`), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="titlebar"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[data-testid="tool-view"]'), "Tool view closed").toBeNull();
    expect.soft(tabIds(page.el), "Session tab restored").toEqual([ID]);
    expect.soft(q(`[data-session-id="${ID}"]`), "Session row restored").not.toBeNull();
    await vi.waitFor(() => expect(attachCount()).toBeGreaterThan(before), { timeout: 3000 });
    expect.soft(attachCount(), "Session re-attached").toBeGreaterThan(before);
    await vi.waitFor(() => expect(shellMockState.writes).toContain("snapshot-line\r\n"), { timeout: 3000 });
    expect.soft(shellMockState.writes, "terminal snapshot replayed").toContain("snapshot-line\r\n");
    expect.soft(shellMockState.connects, "still a single connection").toBe(1);
  });

  it("Close returns the same way as Back", async () => {
    seedReplies();
    await mountAt(`/#${ID}`);
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });
    await click(doc('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="tool-view"]')).not.toBeNull(), { timeout: 3000 });
    await click(q('[data-testid="tool-view-close"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.hash, "source Session hash restored").toBe(`#${ID}`);
    expect.soft(q('[data-testid="tool-view"]'), "Tool view closed").toBeNull();
    expect.soft(tabIds(page.el), "Session tab kept").toEqual([ID]);
  });

  it("PWA launch of a Tool view URL opens in the current window in place and Back returns to the launching Session", async () => {
    seedReplies();
    await mountAt(`/#${ID}`);
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });
    const launched = applyLaunch({ targetURL: `${location.origin}/tools/filesystem?side=local` }, location, "");
    expect.soft(launched, "launch applied in place").toBe(true);
    await settle();
    await vi.waitFor(() => expect(q('[data-testid="tool-view"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "Tool view pathname").toBe("/tools/filesystem");
    expect.soft(location.search, "Tool view query").toBe("?side=local");
    expect.soft(q('[data-testid="tool-view"]')?.dataset.tool, "Filesystem Tool view").toBe("filesystem");
    expect.soft(q('[data-testid="session-area"]'), "workspace unmounted").toBeNull();
    expect.soft(shellMockState.connects, "no second App/connection").toBe(1);

    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.hash, "source Session hash restored").toBe(`#${ID}`);
    expect.soft(tabIds(page.el), "Session tab kept").toEqual([ID]);
    expect.soft(shellMockState.connects, "still one connection").toBe(1);
  });
});

describe("direct Tool view access", () => {
  it("opens /tools/databases directly, survives a refresh, and falls back to the empty workspace without stored history", async () => {
    seedReplies();
    await mountAt("/tools/databases");
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[data-testid="titlebar"]'), "no workspace titlebar").toBeNull();
    expect.soft(sent, "databases.list requested").toContainEqual(expect.objectContaining({ type: "databases.list" }));

    // Refresh: a fresh App on the same URL still renders the Tool view.
    page.unmount();
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[data-testid="titlebar"]'), "refresh keeps Tool view only").toBeNull();
    expect.soft(q('[data-testid="session-area"]'), "no session area").toBeNull();

    // Direct open: no source history, so Close/Back replaces the entry with the empty workspace, not a blank page.
    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await settle();
    expect.soft(q('[data-testid="tool-view"]'), "Tool view closed").toBeNull();
    expect.soft(q('[data-testid="titlebar"]'), "workspace titlebar").not.toBeNull();
    expect.soft(q('[data-testid="sidebar"]'), "workspace sidebar").not.toBeNull();
    expect.soft(q('[data-testid="empty-main"]'), "empty workspace fallback").not.toBeNull();
    expect.soft(location.hash, "no hash fallback").toBe("");
  });

  it("falls back to the stored most recent workspace URL and restores its Session", async () => {
    seedReplies();
    await mountAt(`/#${ID}`);
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });
    await click(doc('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="tool-view"]')).not.toBeNull(), { timeout: 3000 });
    // Simulate a later direct visit without a source history entry.
    page.unmount();
    history.replaceState(null, "", "/tools/databases");
    sent.length = 0;
    shellMockState.writes.length = 0;
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });

    await click(q('[data-testid="tool-view-close"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(location.hash).toBe(`#${ID}`), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[data-testid="tool-view"]'), "Tool view closed").toBeNull();
    expect.soft(tabIds(page.el), "Session tab restored").toEqual([ID]);
    await vi.waitFor(() => expect(attachCount()).toBeGreaterThan(0), { timeout: 3000 });
    expect.soft(attachCount(), "Session re-attached").toBeGreaterThan(0);
    await vi.waitFor(() => expect(shellMockState.writes).toContain("snapshot-line\r\n"), { timeout: 3000 });
    expect.soft(shellMockState.writes, "terminal snapshot replayed").toContain("snapshot-line\r\n");
  });

  it.each([
    ["databases", "/tools/databases", '[data-testid="databases"]'],
    ["filesystem", "/tools/filesystem?side=local", '[data-testid="machine-fs"]'],
  ] as const)("unauthorized direct %s Tool view shows the pairing form and returns to the Tool view once connected", async (_, url, panel) => {
    seedReplies();
    await mountAt(url);
    await vi.waitFor(() => expect(q(panel)).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[data-testid="tool-view"]'), "Tool view rendered while connected").not.toBeNull();

    setStatus("unauthorized");
    await settle(100);
    await vi.waitFor(() => expect(doc('[data-testid="pairing-form"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(doc('[data-testid="pairing-needed"]'), "pairing UI visible").not.toBeNull();
    expect.soft(q('[data-testid="tool-view"]'), "Tool view hidden while unpaired").toBeNull();
    expect.soft(q('[data-testid="session-area"]'), "no session area while unpaired").toBeNull();

    setStatus("connected");
    await settle(100);
    await vi.waitFor(() => expect(q('[data-testid="tool-view"]')).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(q(panel)).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[data-testid="tool-view"]')?.dataset.tool, "Tool view returned").not.toBeNull();
    expect.soft(location.pathname, "Tool view URL kept").toBe(url.split("?")[0]);
  });
});

describe("unknown /tools/* routes", () => {
  it("falls back safely to the workspace and normalizes the pathname", async () => {
    seedReplies();
    await mountAt("/tools/unknown");
    expect.soft(location.pathname, "normalized pathname").toBe("/");
    expect.soft(q('[data-testid="tool-view"]'), "no Tool view").toBeNull();
    expect.soft(q('[data-testid="titlebar"]'), "workspace titlebar").not.toBeNull();
    expect.soft(q('[data-testid="sidebar"]'), "workspace sidebar").not.toBeNull();
    expect.soft(q('[data-testid="empty-main"]'), "empty workspace fallback").not.toBeNull();
  });

  it("keeps a linked Session hash when an unknown /tools/* link falls back", async () => {
    seedReplies();
    await mountAt(`/tools/unknown#${ID}`);
    await vi.waitFor(() => expect(tabIds(page.el)).toEqual([ID]), { timeout: 3000 });
    expect.soft(location.pathname, "normalized pathname").toBe("/");
    expect.soft(location.hash, "linked Session hash kept").toBe(`#${ID}`);
    expect.soft(q('[data-testid="tool-view"]'), "no Tool view").toBeNull();
    expect.soft(q('[data-testid="session-area"]'), "Session rendered").not.toBeNull();
  });
});

describe("browser Back and Forward", () => {
  it("traverses workspace → Tool view → workspace → Tool view with popstate and remounts each side", async () => {
    seedReplies();
    await mountAt(`/#${ID}`);
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });
    await click(doc('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="tool-view"]')).not.toBeNull(), { timeout: 3000 });

    history.back();
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.hash, "source Session hash restored").toBe(`#${ID}`);
    expect.soft(q('[data-testid="tool-view"]'), "Tool view closed").toBeNull();
    await vi.waitFor(() => expect(attachCount()).toBeGreaterThan(1), { timeout: 3000 });
    expect.soft(attachCount(), "Session re-attached after Back").toBeGreaterThan(1);

    history.forward();
    await vi.waitFor(() => expect(location.pathname).toBe("/tools/databases"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="tool-view"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[data-testid="titlebar"]'), "workspace unmounted on Forward").toBeNull();
    expect.soft(q('[data-testid="session-area"]'), "no session area on Forward").toBeNull();
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[data-testid="databases"]'), "Databases page remounted").not.toBeNull();
  });
});

describe("legacy Tool view storage and hashes", () => {
  it("drops old Databases / standalone machine tabs, hashes and standalone-active without showing a blank page or Tool view", async () => {
    seedReplies();
    localStorage.setItem("agent-deck.tabs", JSON.stringify([ID, "databases", "filesystem:@local", "home-terminal:@local", "file:@local:/x/a.ts"]));
    localStorage.setItem("agent-deck.standalone-active", "databases");
    await mountAt("/#databases");
    expect.soft(q('[data-testid="tool-view"]'), "no Tool view").toBeNull();
    expect.soft(q('[data-testid="titlebar"]'), "workspace rendered").not.toBeNull();
    expect.soft(q('[data-testid="sidebar"]'), "sidebar rendered").not.toBeNull();
    expect.soft(location.pathname, "fallback pathname").toBe("/");
    expect.soft(location.hash, "legacy hash cleared").toBe("");
    expect.soft(tabIds(page.el), "only Session tab kept").toEqual([ID]);
    expect.soft(localStorage.getItem("agent-deck.standalone-active"), "removed storage key cleared").toBeNull();
    expect.soft(JSON.parse(localStorage.getItem("agent-deck.tabs") ?? "[]"), "old tabs filtered").toEqual([ID]);
    expect.soft(q('[data-testid="empty-main"]'), "empty main shown (no blank page)").not.toBeNull();
  });

  it.each([
    ["Filesystem page", "#filesystem%3A%40local"],
    ["HOME Terminal page", "#home-terminal%3A%40local"],
    ["machine file", "#" + encodeURIComponent("file:@local:/home/u/a.ts")],
  ])("drops the old %s hash safely into the workspace", async (_, hash) => {
    seedReplies();
    await mountAt(`/${hash}`);
    expect.soft(q('[data-testid="tool-view"]'), "no Tool view").toBeNull();
    expect.soft(location.pathname, "fallback pathname").toBe("/");
    expect.soft(location.hash, "legacy hash cleared").toBe("");
    expect.soft(q('[data-testid="titlebar"]'), "workspace rendered").not.toBeNull();
    expect.soft(q('[data-testid="empty-main"]'), "empty main shown").not.toBeNull();
  });
});
