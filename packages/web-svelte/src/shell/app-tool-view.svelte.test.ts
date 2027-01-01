// @module-tag user-visible
// Whole-shell Tool view routing and lifecycle: the unified `/tools` page, legacy redirects and region triggers,
// workspace unmount/remount, TUI re-attach/replay, history source / back / forward, direct URL fallback, PWA launch and legacy storage degradation.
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

let page: ReturnType<typeof renderApp>;
const q = <T extends Element = HTMLElement>(sel: string) => page.el.querySelector<T>(sel);
const doc = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const attachCount = () => sent.filter((m) => m.type === "tui.attach" && m.sessionId === ID).length;
const click = async (el: Element) => {
  (el as HTMLElement).click();
  await settle();
};
const toolView = () => q('[data-testid="tool-view"]');
const triggerRegion = () => toolView()?.dataset.triggerRegion;
const triggerProject = () => toolView()?.dataset.triggerProject;
const dbPanelShown = () => {
  const panel = q('[data-testid="tool-view-databases-panel"]');
  return !!panel && !panel.classList.contains("hidden");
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
    "machine.info": (m: { side?: string }) => ({ side: m.side ?? "local", platform: "linux", home: "/home/u", roots: ["/home/u"], wholeMachine: true, homeUsable: true, terminalUsable: true, syntheticRoots: false }),
    "machine.list": (m: { path?: string | null }) => ({ path: m.path ?? "/home/u", entries: [] }),
    "machine.read": { content: "", mtime: 1, writable: true },
    "machine.terminal.list": { terminals: [] },
    "databases.list": { machine: { status: "ok", platform: "linux", sources: [] }, projects: { status: "ok", sources: [] } },
    "machine.terminal.create": { terminal: { id: "home-1", title: "HOME" } },
    "machine.terminal.attach": { buffer: "", cols: 80, rows: 24 },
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

describe("opening the unified Tool view from the workspace", () => {
  it("opens /tools from the Tools entry, unmounts the workspace tree, keeps the session running and Back restores the Session with a re-attach and replay", async () => {
    seedReplies();
    await mountAt(`/#${ID}`);
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });
    expect.soft(tabIds(page.el), "workspace Session tab").toEqual([ID]);
    const tabsBefore = localStorage.getItem("agent-deck.tabs") ?? "[]";

    await click(doc('[data-testid="tools-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "Tool view pathname").toBe("/tools");
    expect.soft(location.search, "Tool view Side query").toBe("?side=local");
    expect.soft(location.hash, "Tool view has no Session hash").toBe("");
    expect.soft(toolView()?.dataset.tool, "Tool view frame").toBe("tools");
    expect.soft(q('[data-testid="tool-view-title"]')?.textContent, "Tool view title").toBe("Tools");
    expect.soft(triggerRegion(), "no region trigger for a normal Tools open").toBeUndefined();
    expect.soft(q('[data-testid="tool-view-back"]'), "Back button present").not.toBeNull();
    expect.soft(q('[data-testid="tool-view-close"]'), "Close button present").not.toBeNull();
    // The workspace tree is unmounted: no titlebar, tabs, sidebar, session area or terminal components.
    expect.soft(q('[data-testid="titlebar"]'), "titlebar unmounted").toBeNull();
    expect.soft(q('[data-testid="tab-strip"]'), "tab strip unmounted").toBeNull();
    expect.soft(q('[data-testid="sidebar"]'), "sidebar unmounted").toBeNull();
    expect.soft(q('[data-testid="session-area"]'), "session area unmounted").toBeNull();
    expect.soft(q('[data-testid="terminal-view"]'), "terminal view unmounted").toBeNull();
    expect.soft(q(`[data-session-id="${ID}"]`), "session row unmounted").toBeNull();
    // The tool page works on the same connection; no second App/connection is created.
    expect.soft(shellMockState.connects, "single App/connection").toBe(1);
    // The session is only detached, never killed, and the Tool view is not persisted into workspace layout storage.
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "tui.detach", sessionId: ID })), { timeout: 3000 });
    expect.soft(sent.some((m) => /^(tui\.(kill|stop)|session\.(stop|delete))$/.test(m.type)), "session only detached, never killed").toBe(false);
    expect.soft(localStorage.getItem("agent-deck.tabs") ?? "[]", "layout storage unchanged").toBe(tabsBefore);
    expect.soft(localStorage.getItem("agent-deck.standalone-active"), "removed standalone-active key stays absent").toBeNull();

    // In-app Back returns to the source workspace URL including the Session hash and replays the terminal snapshot.
    // The local 10k xterm scrollback is NOT preserved across /tools unmount: the new xterm receives only the snapshot replay.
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
    expect.soft(shellMockState.writes, "terminal snapshot replayed").toEqual(["snapshot-line\r\n"]);
    expect.soft(shellMockState.connects, "still a single connection").toBe(1);
  });

  it("Close returns the same way as Back", async () => {
    seedReplies();
    await mountAt(`/#${ID}`);
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });
    await click(doc('[data-testid="tools-toggle"]')!);
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    await click(q('[data-testid="tool-view-close"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.hash, "source Session hash restored").toBe(`#${ID}`);
    expect.soft(q('[data-testid="tool-view"]'), "Tool view closed").toBeNull();
    expect.soft(tabIds(page.el), "Session tab kept").toEqual([ID]);
  });

  it("PWA launch of a legacy Tool view URL opens the unified page in place, redirects to /tools and keeps the source Session for Back", async () => {
    seedReplies();
    await mountAt(`/#${ID}`);
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });
    const launched = applyLaunch({ targetURL: `${location.origin}/tools/filesystem?side=local` }, location, "");
    expect.soft(launched, "launch applied in place").toBe(true);
    await settle();
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "canonicalized Tool view pathname").toBe("/tools");
    expect.soft(location.search, "Tool view query").toBe("?side=local");
    expect.soft(toolView()?.dataset.tool, "unified Tool view").toBe("tools");
    expect.soft(triggerRegion(), "Filesystem legacy trigger consumed").toBeUndefined();
    expect.soft(q('[data-testid="machine-fs"]'), "Filesystem main region shown").not.toBeNull();
    expect.soft(q('[data-testid="session-area"]'), "workspace unmounted").toBeNull();
    expect.soft(shellMockState.connects, "no second App/connection").toBe(1);

    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.hash, "source Session hash restored").toBe(`#${ID}`);
    expect.soft(tabIds(page.el), "Session tab kept").toEqual([ID]);
    expect.soft(shellMockState.connects, "still one connection").toBe(1);
  });

  it("PWA launch of the canonical /tools URL opens in the current window in place", async () => {
    seedReplies();
    await mountAt(`/#${ID}`);
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });
    expect(applyLaunch({ targetURL: `${location.origin}/tools?path=${encodeURIComponent("/home/u/a.ts")}` }, location, "")).toBe(true);
    await settle();
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "canonical Tool view pathname").toBe("/tools");
    expect.soft(new URLSearchParams(location.search).get("path"), "path query kept").toBe("/home/u/a.ts");
    expect.soft(q('[data-testid="session-area"]'), "workspace unmounted").toBeNull();
  });
});

describe("direct Tool view access", () => {
  it("opens /tools directly, survives a refresh, and falls back to the empty workspace without stored history", async () => {
    seedReplies();
    await mountAt("/tools");
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[data-testid="tool-view-title"]')?.textContent, "Tool view title").toBe("Tools");
    expect.soft(q('[data-testid="titlebar"]'), "no workspace titlebar").toBeNull();

    // Refresh: a fresh App on the same URL still renders the Tool view.
    page.unmount();
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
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

  it("a refresh on /tools restores the remembered Terminal dock open state", async () => {
    seedReplies({ "machine.terminal.list": { terminals: [{ id: "home-1", title: "HOME shell" }] } });
    await mountAt("/tools?side=local");
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[data-testid="tool-view-terminal-toggle"]')?.getAttribute("aria-expanded"), "Terminal dock collapsed by default").toBe("false");
    await click(q('[data-testid="tool-view-terminal-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="home-terminal"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(localStorage.getItem("agent-deck.toolTerminalOpen"), "open state stored").toBe("1");

    page.unmount();
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(q('[data-testid="home-terminal"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[data-testid="tool-view-terminal-toggle"]')?.getAttribute("aria-expanded"), "dock restored open after refresh").toBe("true");
    expect.soft(q('[data-testid="tool-view-terminal-dock"]')?.classList.contains("hidden"), "dock visible after refresh").toBe(false);
    expect.soft(triggerRegion(), "no region trigger on a refresh").toBeUndefined();
  });

  it("falls back to the stored most recent workspace URL and restores its Session", async () => {
    seedReplies();
    await mountAt(`/#${ID}`);
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });
    await click(doc('[data-testid="tools-toggle"]')!);
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    // Simulate a later direct visit without a source history entry.
    page.unmount();
    history.replaceState(null, "", "/tools");
    sent.length = 0;
    shellMockState.writes.length = 0;
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });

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

  it("unauthorized direct Tool view shows the pairing form and returns to the Tool view once connected", async () => {
    seedReplies();
    await mountAt("/tools?side=local");
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(toolView(), "Tool view rendered while connected").not.toBeNull();

    setStatus("unauthorized");
    await settle(100);
    await vi.waitFor(() => expect(doc('[data-testid="pairing-form"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(doc('[data-testid="pairing-needed"]'), "pairing UI visible").not.toBeNull();
    expect.soft(q('[data-testid="tool-view"]'), "Tool view hidden while unpaired").toBeNull();
    expect.soft(q('[data-testid="session-area"]'), "no session area while unpaired").toBeNull();

    setStatus("connected");
    await settle(100);
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(toolView()?.dataset.tool, "Tool view returned").toBe("tools");
    expect.soft(location.pathname, "Tool view URL kept").toBe("/tools");
  });
});

describe("legacy Tool view paths redirect to /tools with region triggers", () => {
  it("redirects the legacy /tools/filesystem path to /tools (replace) and consumes the Filesystem trigger", async () => {
    seedReplies();
    await mountAt("/tools/filesystem?side=local&path=%2Fhome%2Fu%2Fa.ts");
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "canonical pathname").toBe("/tools");
    expect.soft(location.search, "query preserved").toBe("?side=local&path=%2Fhome%2Fu%2Fa.ts");
    expect.soft(toolView()?.dataset.tool, "unified Tool view").toBe("tools");
    expect.soft(triggerRegion(), "Filesystem trigger consumed").toBeUndefined();
    expect.soft(triggerProject(), "project target").toBeUndefined();
    expect.soft(q('[data-testid="machine-fs"]'), "Filesystem main region always shown").not.toBeNull();
    expect.soft(q('[data-testid="tool-view-title"]')?.textContent, "page title").toBe("Tools");
  });

  it("legacy /tools/home-terminal redirects to /tools, expands the Terminal dock and consumes the terminal trigger", async () => {
    seedReplies({ "machine.terminal.list": { terminals: [{ id: "home-1", title: "HOME shell" }] } });
    await mountAt("/tools/home-terminal?side=local");
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="home-terminal"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "canonical pathname").toBe("/tools");
    expect.soft(location.search, "Side preserved").toBe("?side=local");
    expect.soft(toolView()?.dataset.tool, "unified Tool view").toBe("tools");
    expect.soft(q('[data-testid="tool-view-terminal-toggle"]')?.getAttribute("aria-expanded"), "Terminal dock expanded").toBe("true");
    expect.soft(q('[data-testid="tool-view-terminal-dock"]')?.classList.contains("hidden"), "Terminal dock visible").toBe(false);
    expect.soft(triggerRegion(), "terminal trigger consumed").toBeUndefined();
    expect.soft(triggerProject(), "no project target").toBeUndefined();
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "machine.terminal.list", side: "local" })), { timeout: 3000 });
    expect.soft(q('[data-testid="home-terminal-title"]')?.textContent, "dock title").toBe("Terminal");
    expect.soft(q('[data-testid="machine-fs"]'), "Filesystem main region always shown").not.toBeNull();
  });

  it("legacy /tools/databases without a project redirects to /tools and expands the Databases panel", async () => {
    seedReplies();
    await mountAt("/tools/databases?side=local");
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "canonical pathname").toBe("/tools");
    expect.soft(location.search, "Side preserved").toBe("?side=local");
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(dbPanelShown(), "Databases panel expanded").toBe(true);
    expect.soft(triggerRegion(), "trigger consumed by the Databases region").toBeUndefined();
    expect.soft(sent.some((m) => m.type === "databases.list"), "expanded panel scans").toBe(true);
  });

  it("legacy /tools/databases?project= redirects, scans and expands the Databases panel without a Projects section", async () => {
    seedReplies({
      "databases.list": {
        machine: { status: "ok", platform: "linux", sources: [{ key: "host:postgres:5432", kind: "postgres", status: "reachable", host: "127.0.0.1", port: 5432, address: "127.0.0.1:5432" }] },
        projects: {
          status: "ok",
          sources: [
            {
              key: "project:/p/shop:compose.yaml:db",
              kind: "postgres",
              status: "reachable",
              host: "127.0.0.1",
              port: 5432,
              address: "127.0.0.1:5432",
              projectCwd: "/p/shop",
              composeRel: "compose.yaml",
              service: "db",
            },
          ],
        },
      },
    });
    await mountAt("/tools/databases?project=%2Fp%2Fshop");
    await vi.waitFor(() => expect(q('[data-testid="databases-source"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "canonical pathname").toBe("/tools");
    expect.soft(location.search, "project query preserved").toBe("?project=%2Fp%2Fshop");
    expect.soft(dbPanelShown(), "Databases panel expanded").toBe(true);
    expect.soft(triggerRegion(), "trigger consumed by the Databases region").toBeUndefined();
    expect.soft(triggerProject(), "project trigger consumed").toBeUndefined();
    expect.soft(q('[data-testid="databases-projects"]'), "no Projects section").toBeNull();
    expect.soft(q('[data-source-key^="project:"]'), "project config hidden").toBeNull();
  });

  it("legacy /tools/filesystem redirects to /tools and locates the path in the Filesystem region", async () => {
    const file = "/home/u/proj/a.ts";
    seedReplies({
      "machine.list": (m: { path?: string | null }) => {
        const path = m.path ?? "/home/u";
        return {
          path,
          entries:
            path === "/home/u/proj"
              ? [{ name: "a.ts", path: file, kind: "file", expandable: false }]
              : path === "/home/u"
                ? [{ name: "proj", path: "/home/u/proj", kind: "dir", expandable: true }]
                : [],
        };
      },
      "machine.read": { content: "legacy file\n", mtime: 1, writable: true },
    });
    await mountAt(`/tools/filesystem?side=local&path=${encodeURIComponent(file)}`);
    await vi.waitFor(() => expect(q('[data-testid="machine-fs-tab"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "canonical pathname").toBe("/tools");
    expect.soft(location.search, "query preserved").toBe(`?side=local&path=${encodeURIComponent(file)}`);
    expect.soft(triggerRegion(), "Filesystem trigger consumed after locating").toBeUndefined();
    expect.soft(sent, "canonical path read").toContainEqual(expect.objectContaining({ type: "machine.read", side: "local", path: file }));
    expect.soft(q('[data-testid="machine-fs"] .cm-content')?.textContent, "file content located").toContain("legacy file");
  });

  it("a redirected legacy URL still returns to the launching Session with Back", async () => {
    seedReplies();
    await mountAt(`/#${ID}`);
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });
    applyLaunch({ targetURL: `${location.origin}/tools/home-terminal?side=local` }, location, "");
    await settle();
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "canonical pathname").toBe("/tools");
    expect.soft(location.search, "Side preserved").toBe("?side=local");
    await vi.waitFor(() => expect(q('[data-testid="home-terminal"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[data-testid="tool-view-terminal-toggle"]')?.getAttribute("aria-expanded"), "Terminal dock expanded from the legacy link").toBe("true");
    expect.soft(triggerRegion(), "Terminal trigger consumed").toBeUndefined();
    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(location.hash).toBe(`#${ID}`), { timeout: 3000 });
    expect.soft(toolView(), "Tool view closed").toBeNull();
    expect.soft(tabIds(page.el), "Session tab kept").toEqual([ID]);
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

describe("returning from Tool view", () => {
  const B = "22222222-3333-4444-5555-666666666666";
  const C = "33333333-4444-5555-6666-777777777777";
  const rowFor = (id: string, title: string, cwd = `/p/${title.toLowerCase()}`): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd, state: "idle", title, lastActivity: 0, transcript: true, terminalId: `tui:${id}` });
  const seedRows = (rows: SessionListItem[], extra: Record<string, unknown> = {}) =>
    seedReplies({
      "session.list": { sessions: rows, projects: rows.map((r) => r.cwd) },
      "tui.attach": (m: { sessionId: string }) => ({ sessionId: m.sessionId, terminalId: `tui:${m.sessionId}`, scrollback: SNAP }),
      ...extra,
    });
  const attachOf = (id: string) => sent.filter((m) => m.type === "tui.attach" && m.sessionId === id).length;
  const detachOf = (id: string) => sent.filter((m) => m.type === "tui.detach" && m.sessionId === id).length;

  it("attaches only the visible tab on return; a hidden tab attaches on first visibility and stays attached on later switches", async () => {
    seedRows([rowFor(ID, "Demo", "/p/demo"), rowFor(B, "Second")]);
    localStorage.setItem("agent-deck.tabs", JSON.stringify([ID, B]));
    localStorage.setItem("agent-deck.sidebarView", JSON.stringify({ kind: "tui" }));
    await mountAt(`/#${ID}`);
    await vi.waitFor(() => expect(tabIds(page.el)).toEqual([ID, B]), { timeout: 3000 });
    await vi.waitFor(() => expect(attachOf(ID) + attachOf(B)).toBe(2), { timeout: 3000 });
    expect.soft([attachOf(ID), attachOf(B)], "initial residency attaches both open tabs").toEqual([1, 1]);

    await click(doc('[data-testid="tools-toggle"]')!);
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(detachOf(ID) + detachOf(B)).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    const beforeBack = { a: attachOf(ID), b: attachOf(B) };

    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(attachOf(ID)).toBe(beforeBack.a + 1), { timeout: 3000 });
    await settle(80);
    expect.soft(attachOf(B), "hidden tab does not attach on return").toBe(beforeBack.b);

    // The hidden tab attaches the first time it becomes visible...
    q(`[data-testid="sidebar"] [data-session-id="${B}"]`)!.click();
    await vi.waitFor(() => expect(attachOf(B)).toBe(beforeBack.b + 1), { timeout: 3000 });
    const firstVisible = { a: attachOf(ID), b: attachOf(B) };
    await settle(80);
    expect.soft([attachOf(ID), attachOf(B)], "no duplicate attach after first visibility").toEqual([firstVisible.a, firstVisible.b]);

    // ...and stays attached through later tab switches (no detach and no re-attach).
    q(`[data-testid="sidebar"] [data-session-id="${ID}"]`)!.click();
    await settle(80);
    expect.soft([attachOf(ID), attachOf(B)], "switching away keeps the hidden tab attached").toEqual([firstVisible.a, firstVisible.b]);
    q(`[data-testid="sidebar"] [data-session-id="${B}"]`)!.click();
    await settle(80);
    expect.soft([attachOf(ID), attachOf(B)], "switching back does not re-attach").toEqual([firstVisible.a, firstVisible.b]);
    expect.soft(sent.filter((m) => m.type === "tui.detach" && (m.sessionId === ID || m.sessionId === B)).length, "no detach from tab switches").toBe(2);
  });

  it("in Split view attaches both visible panes immediately on return, and not a third hidden tab", async () => {
    seedRows([rowFor(ID, "Demo", "/p/demo"), rowFor(B, "Second"), rowFor(C, "Third")]);
    localStorage.setItem("agent-deck.tabs", JSON.stringify([ID, B, C]));
    localStorage.setItem("agent-deck.split", JSON.stringify({ dir: "row", ids: [ID, B], at: 0, ratio: 0.5 }));
    await mountAt(`/#${ID}`);
    await vi.waitFor(() => expect(attachOf(ID) + attachOf(B) + attachOf(C)).toBe(3), { timeout: 3000 });
    await click(doc('[data-testid="tools-toggle"]')!);
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(detachOf(ID) + detachOf(B)).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    const beforeBack = { a: attachOf(ID), b: attachOf(B), c: attachOf(C) };

    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(attachOf(ID)).toBe(beforeBack.a + 1), { timeout: 3000 });
    await vi.waitFor(() => expect(attachOf(B)).toBe(beforeBack.b + 1), { timeout: 3000 });
    await settle(80);
    expect.soft(attachOf(C), "hidden third tab stays lazy").toBe(beforeBack.c);
  });

  it("restores the per-session mode, Transcript reading position and Files tree expanded folders after /tools", async () => {
    const parts = Array.from({ length: 30 }, (_, i) => ({ type: "user_text" as const, id: `p${i + 1}`, text: `part ${i + 1}`, images: [] }));
    seedRows([rowFor(ID, "Demo", "/p/demo")], {
      "fs.list": (m: { path?: string }) => ({
        entries:
          m.path === "/p/demo"
            ? [{ name: "src", path: "/p/demo/src", isDir: true }]
            : m.path === "/p/demo/src"
              ? [{ name: "a.ts", path: "/p/demo/src/a.ts", isDir: false }]
              : [],
      }),
      "tui.transcript": (m: { anchor?: string; before?: string; after?: string }) => {
        if (m.anchor === "p10") return { parts: parts.slice(9), older: "p10", transcriptId: "T" };
        return { parts, older: "p1", transcriptId: "T" };
      },
      "tui.transcriptPrompts": { epoch: "e1", reset: true, prompts: [] },
    });
    await mountAt(`/#${ID}`);
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });

    // Switch the Session to Transcript mode and scroll away from the bottom (top visible part p10).
    await vi.waitFor(() => expect(q('[data-testid="tui-transcript-toggle"]')).not.toBeNull(), { timeout: 3000 });
    await click(q('[data-testid="tui-transcript-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="tui-transcript-panel"] [role="log"]')).not.toBeNull(), { timeout: 3000 });
    await settle(80);
    const log = q<HTMLElement>('[data-testid="tui-transcript-panel"] [role="log"]')!;
    Object.defineProperty(log, "clientHeight", { configurable: true, value: 200 });
    Object.defineProperty(log, "scrollHeight", { configurable: true, value: 2400 });
    log.scrollTop = 2200;
    log.dispatchEvent(new Event("scroll"));
    await settle(40);
    log.scrollTop = 800;
    log.dispatchEvent(new Event("scroll"));
    await settle(80);

    // Expand a folder in the Files tree of the Side panel.
    await click(q('[data-testid="panel-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="file-tree"]')).not.toBeNull(), { timeout: 3000 });
    const srcRow = () => q('[data-testid="tree-entry"][data-path="/p/demo/src"]');
    await vi.waitFor(() => expect(srcRow()).not.toBeNull(), { timeout: 3000 });
    await click(srcRow()!);
    await vi.waitFor(() => expect(srcRow()!.getAttribute("aria-expanded")).toBe("true"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="tree-entry"][data-path="/p/demo/src/a.ts"]')).not.toBeNull(), { timeout: 3000 });

    await click(doc('[data-testid="tools-toggle"]')!);
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(detachOf(ID)).toBeGreaterThan(0), { timeout: 3000 });
    const beforeBack = sent.length;

    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });

    // Mode restored to Transcript: the terminal view stays mounted hidden (keepalive) and transcript requests its anchored page.
    await vi.waitFor(() => expect(q('[data-testid="tui-transcript-mode"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[data-testid="tui-transcript-toggle"]')?.getAttribute("aria-pressed"), "Transcript mode restored").toBe("true");
    expect.soft(q('[data-testid="terminal-view"]')?.classList.contains("hidden"), "keepalive terminal hidden").toBe(true);
    await vi.waitFor(() => expect(sent.slice(beforeBack).some((m) => m.type === "tui.transcript" && m.anchor === "p10")).toBe(true), { timeout: 3000 });

    // Files tree expanded folders restored for the Session.
    const toggle = q('[data-testid="panel-toggle"]')!;
    if (toggle.getAttribute("aria-expanded") !== "true") await click(toggle);
    await vi.waitFor(() => expect(q('[data-testid="file-tree"]')).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="tree-entry"][data-path="/p/demo/src"]')?.getAttribute("aria-expanded")).toBe("true"), { timeout: 3000 });
    expect.soft(sent.slice(beforeBack).some((m) => m.type === "fs.list" && m.path === "/p/demo/src"), "expanded folder listed again").toBe(true);
  });
});

describe("browser Back and Forward", () => {
  it("traverses workspace → Tool view → workspace → Tool view with popstate and remounts each side", async () => {
    seedReplies();
    await mountAt(`/#${ID}`);
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });
    await click(doc('[data-testid="tools-toggle"]')!);
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });

    history.back();
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.hash, "source Session hash restored").toBe(`#${ID}`);
    expect.soft(q('[data-testid="tool-view"]'), "Tool view closed").toBeNull();
    await vi.waitFor(() => expect(attachCount()).toBeGreaterThan(1), { timeout: 3000 });
    expect.soft(attachCount(), "Session re-attached after Back").toBeGreaterThan(1);

    history.forward();
    await vi.waitFor(() => expect(location.pathname).toBe("/tools"), { timeout: 3000 });
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[data-testid="titlebar"]'), "workspace unmounted on Forward").toBeNull();
    expect.soft(q('[data-testid="session-area"]'), "no session area on Forward").toBeNull();
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[data-testid="machine-fs"]'), "Filesystem main region remounted").not.toBeNull();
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
    expect.soft(q('[data-testid="empty-main"]'), "empty workspace fallback").not.toBeNull();
  });
});
