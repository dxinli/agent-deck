// @module-tag user-visible
// Palette, quick open and prefix hint of the whole shell (reduced port of packages/web/src/app.test.tsx 134-297). Not run by the slice author.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem, SideCandidate, SideInfo } from "@agent-deck/protocol";
import { TEST_CLI_CAPABILITIES, TEST_CLI_FIELDS, TEST_GAP_CAPABILITIES } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { pickSide, sideOptions } from "@/chrome/settings-test-utils.svelte";
import { press, renderApp, replies, resetFakeDaemon, resize, sent, settle } from "./app-test-utils.svelte.ts";

vi.mock("@web/client.ts", async (orig) => ({ ...(await orig<typeof import("@web/client.ts")>()), connect: (await import("./app-fake-daemon.ts")).fakeConnect }));

const A = "11111111-2222-3333-4444-555555555555";
const item = (id: string, title: string): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd: "/p/demo", state: "idle", title, lastActivity: 0, transcript: true });

let page: ReturnType<typeof renderApp>;

beforeEach(async () => {
  resetFakeDaemon();
  clearDrafts();
  localStorage.clear();
  Object.assign(replies, {
    "session.list": { sessions: [item(A, "Alpha")], projects: ["/p/demo"] },
    "session.subscribe": (m: { sessionId: string }) => ({ logEpoch: "e1", session: item(m.sessionId, "Alpha") }),
    "models.list": { models: [] },
    "git.repos": { repos: [] },
    "terminal.list": { terminals: [] },
  });
  location.hash = `#${A}`;
  page = renderApp();
  await settle();
});
afterEach(() => {
  page.unmount();
  window.dispatchEvent(new Event("pagehide"));
  localStorage.clear();
  sessionStorage.clear();
});

describe("commands", () => {
  it("Ctrl+K opens the palette", async () => {
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    expect(document.querySelector('[data-testid="palette"]')).not.toBeNull();
  });

  it("the command palette has no tab grouping or pin commands, and no Open in tab for a Files file", async () => {
    replies["fs.list"] = { entries: [{ name: "a.ts", path: "/p/demo/a.ts", isDir: false }] };
    replies["fs.read"] = { content: "x", mtime: 1 };
    await import("@/files/files-panel.svelte");
    page.unmount();
    page = renderApp();
    await settle();
    await press({ key: "e", code: "KeyE", ctrlKey: true, shiftKey: true });
    await settle();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tree-entry"][data-path="/p/demo/a.ts"]')).not.toBeNull(), { timeout: 5000 });
    document.querySelector<HTMLElement>('[data-testid="tree-entry"][data-path="/p/demo/a.ts"]')!.click();
    await settle();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="file-dialog"] [data-testid="editor-tab"]')).not.toBeNull(), { timeout: 5000 });
    document.querySelector<HTMLElement>('[data-testid="viewer-close"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="file-dialog"]')).toBeNull(), { timeout: 3000 });
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    const ids = [...document.querySelectorAll<HTMLElement>("[data-id]")].map((e) => e.dataset.id);
    expect(ids.length).toBeGreaterThan(0);
    for (const gone of ["tab.pin", "tab.closeGroup", "file.openInTab"]) expect(ids).not.toContain(gone);
    const text = document.querySelector('[data-testid="palette"]')!.textContent!;
    expect(text).not.toContain("Pin tab");
    expect(text).not.toContain("Close tab group");
    expect(text).not.toContain("Open in tab");
  });

  it("the command palette has no reset-layout, flip-side or pane-move commands", async () => {
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    const ids = [...document.querySelectorAll<HTMLElement>("[data-id]")].map((e) => e.dataset.id);
    for (const gone of ["layout.reset", "panel.flip", "files.move.side", "files.move.bottom", "files.move.main", "terminal.move.side", "terminal.move.bottom", "terminal.move.main"]) expect(ids).not.toContain(gone);
    const text = document.querySelector('[data-testid="palette"]')!.textContent!;
    for (const gone of ["Reset layout", "Move side panel to", "Move files to", "Move terminal to"]) expect(text).not.toContain(gone);
  });

  it("the command palette has no sessions-dock commands", async () => {
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    const ids = [...document.querySelectorAll<HTMLElement>("[data-id]")].map((e) => e.dataset.id);
    for (const gone of ["session.dock.side", "session.dock.bottom"]) expect(ids).not.toContain(gone);
    const text = document.querySelector('[data-testid="palette"]')!.textContent!;
    for (const gone of ["Move session to side panel", "Move session to bottom panel"]) expect(text).not.toContain(gone);
  });

  it("showing a fixed panel pane from the keyboard opens its panel even when collapsed", async () => {
    const toggle = () => document.querySelector<HTMLElement>('[data-testid="panel-toggle"]')!;
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    await press({ key: "e", code: "KeyE", ctrlKey: true, shiftKey: true });
    await settle();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector('[data-testid="pane-files"]')!.getAttribute("aria-selected")).toBe("true");
  });

  it("narrow: showing a fixed panel pane from the keyboard opens the Pane sheet instead of changing the main area", async () => {
    resize(390);
    await settle();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="panes-button"]')).not.toBeNull(), { timeout: 3000 });
    await press({ key: "e", code: "KeyE", ctrlKey: true, shiftKey: true });
    await settle();
    const sheet = document.querySelector<HTMLElement>('[data-testid="pane-sheet"]');
    expect.soft(sheet, "Pane sheet opens").not.toBeNull();
    expect.soft(sheet?.querySelector('[data-testid="pane-files"]')?.getAttribute("aria-selected"), "Files selected in the sheet").toBe("true");
    expect.soft(sheet?.querySelector('[data-testid="session-area"]'), "session area is not inside the sheet").toBeNull();
    expect.soft(document.querySelector('[data-testid="session-area"]')?.classList.contains("hidden"), "session hidden behind the sheet").toBe(true);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect.soft(document.querySelector('[data-testid="pane-sheet"]'), "Escape closes the sheet").toBeNull();
    expect.soft(document.querySelector('[data-testid="session-area"]')?.classList.contains("hidden"), "session visible again").toBe(false);
  });

  it("narrow: panel.toggle opens and closes the Pane sheet on the current or remembered pane instead of forcing Files", async () => {
    resize(390);
    await settle();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="panes-button"]')).not.toBeNull(), { timeout: 3000 });
    document.querySelector<HTMLElement>('[data-testid="panes-button"]')!.click();
    await settle();
    document.querySelector<HTMLElement>('[data-testid="pane-git"]')!.click();
    await settle();
    document.querySelector<HTMLElement>('[data-testid="pane-sheet-close"]')!.click();
    await settle();
    expect(document.querySelector('[data-testid="pane-sheet"]')).toBeNull();

    await press({ key: "r", code: "KeyR", ctrlKey: true, shiftKey: true });
    await settle();
    const sheet = document.querySelector<HTMLElement>('[data-testid="pane-sheet"]');
    expect.soft(sheet, "panel.toggle opens the Pane sheet").not.toBeNull();
    expect.soft(sheet?.querySelector('[data-testid="pane-git"]')?.getAttribute("aria-selected"), "remembered Git pane selected").toBe("true");
    expect.soft(sheet?.querySelector('[data-testid="pane-files"]')?.getAttribute("aria-selected"), "Files not forced").not.toBe("true");

    await press({ key: "r", code: "KeyR", ctrlKey: true, shiftKey: true });
    await settle();
    expect.soft(document.querySelector('[data-testid="pane-sheet"]'), "panel.toggle closes the open Pane sheet").toBeNull();
    expect.soft(document.querySelector('[data-testid="session-area"]')?.classList.contains("hidden"), "session visible again").toBe(false);
  });

  it("the quick open button opens quick open", async () => {
    document.querySelector<HTMLElement>('[data-testid="quick-open-button"]')!.click();
    await settle();
    expect(document.querySelector('[data-testid="quick-open"]')).not.toBeNull();
  });

  it("the settings button opens the Settings dialog", async () => {
    document.querySelector<HTMLElement>('[data-testid="open-settings"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull(), { timeout: 5000 });
  });

  it("Side candidates from Settings › Sides discovery stay in Settings, not in the normal Side selector", async () => {
    const candidate: SideCandidate = {
      id: "ssh:glean",
      kind: "ssh",
      name: "glean",
      label: "SSH: glean",
      aliases: [{ id: "ssh:glean", kind: "ssh", name: "glean", label: "SSH: glean" }],
      fingerprint: "f".repeat(64),
      platform: "linux",
      hostname: "gleanbox",
      agentDeck: { version: "1.2.3", schema: [2, 2], compatible: true },
    };
    const local: SideInfo = { id: "local", label: "Linux", state: "ready" };
    const configured: SideInfo = { id: "ssh:box", label: "SSH: box", state: "ready" };
    replies["session.list"] = { sessions: [item(A, "Alpha")], projects: ["/p/demo"] };
    replies["side.list"] = { sides: [local, configured] };
    replies["side.discover"] = { candidates: [candidate] };
    replies["settings.get"] = { settings: {}, daemon: { host: "box" } };
    replies["fs.list"] = { entries: [] };
    page.unmount();
    location.hash = `#${A}`;
    page = renderApp();
    await settle();
    document.querySelector<HTMLElement>('[data-testid="open-settings"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="settings-dialog"]')).not.toBeNull(), { timeout: 10000 });
    document.querySelector<HTMLElement>('[data-testid="settings-group-sides"]')!.click();
    await settle();
    document.querySelector<HTMLElement>('[data-testid="add-side-toggle"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="side-candidate-ssh:glean"]')).not.toBeNull(), { timeout: 5000 });
    expect(document.querySelector('[data-testid="side-candidate-ssh:glean"]')!.textContent).toContain("Agent Deck running (1.2.3)");
    expect(sent.filter((m) => m.type === "side.discover")).toHaveLength(1);
    // Close Settings: the sidebar Side selector only has Hub and the configured Side, never the discovered candidate.
    const close = [...document.querySelectorAll<HTMLElement>('[data-testid="settings-dialog"] button')].find((b) => b.getAttribute("aria-label") === "Close dialog");
    close!.click();
    await settle();
    expect(document.querySelector('[data-testid="settings-dialog"]')).toBeNull();
    const sideTrigger = document.querySelector<HTMLButtonElement>('[data-testid="sidebar-side-select"]')!;
    expect(sideTrigger.textContent?.trim()).toBe("Hub");
    expect(await sideOptions(sideTrigger)).toEqual([
      ["local", "Hub"],
      ["ssh:box", "SSH: box"],
    ]);
    // Open project has no separate Side chooser and uses the sidebar Side.
    document.querySelector<HTMLElement>('[data-testid="open-project"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="open-project-dialog"]')).not.toBeNull(), { timeout: 10000 });
    await settle();
    const dialogText = document.querySelector('[data-testid="open-project-dialog"]')!.textContent ?? "";
    expect(dialogText).not.toContain("glean");
    expect(document.querySelector('[data-testid="side-chooser"]')).toBeNull();
    expect(document.querySelector('[data-testid="open-project-side-select"]')).toBeNull();
    expect(document.querySelector('[data-testid="manage-sides"]')).toBeNull();
  }, 20_000);

  it("a CLI without config dialogs shows them disabled in the palette with the reason, and opens none (GH-54)", async () => {
    replies["session.list"] = { sessions: [{ ...item(A, "Alpha"), cli: "codex", capabilities: TEST_GAP_CAPABILITIES }], projects: ["/p/demo"] };
    page.unmount();
    page = renderApp();
    await settle();
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    const row = (id: string) => document.querySelector<HTMLElement>(`[data-id="${id}"]`);
    // The palette lists the three Claude config dialogs, disabled with the daemon's reason.
    for (const id of ["mcp.open", "skills.open", "plugins.open"]) {
      const el = row(id);
      expect(el, id).not.toBeNull();
      expect(el!.getAttribute("aria-disabled"), id).toBe("true");
      expect(el!.textContent, id).toContain("configDialogs is not supported by this CLI");
    }
    // Choosing a disabled row opens no dialog and sends no mcp.list request.
    row("mcp.open")!.click();
    await settle();
    expect(document.querySelector('[data-testid="mcp-dialog"]')).toBeNull();
    expect(sent.some((m) => m.type === "mcp.list")).toBe(false);
  });

  it("a Codex-default new-session tab disables the config-dialog palette rows with the reason (GH-54)", async () => {
    replies["settings.get"] = { settings: { sessions: { defaultCli: "codex" } } };
    replies["session.list"] = { sessions: [item(A, "Alpha")], projects: ["/p/demo"], cliCapabilities: TEST_CLI_CAPABILITIES };
    page.unmount();
    location.hash = "#new";
    page = renderApp();
    await settle();
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    const row = (id: string) => document.querySelector<HTMLElement>(`[data-id="${id}"]`);
    for (const id of ["mcp.open", "skills.open", "plugins.open"]) {
      const el = row(id);
      expect(el, id).not.toBeNull();
      expect(el!.getAttribute("aria-disabled"), id).toBe("true");
      expect(el!.textContent, id).toContain("configDialogs is not supported by this CLI");
    }
    row("mcp.open")!.click();
    await settle();
    expect(document.querySelector('[data-testid="mcp-dialog"]')).toBeNull();
    expect(sent.some((m) => m.type === "mcp.list")).toBe(false);
  });

  it("Open project follows the sidebar Side; normal selectors show Hub and ready Configured Sides only; Settings removes a Side through side.list and side.remove", async () => {
    const local: SideInfo = { id: "local", label: "Linux", state: "ready", hostname: "hubbox" };
    const ready: SideInfo = { id: "wsl:Ubuntu", label: "WSL: Ubuntu", state: "ready" };
    const off: SideInfo = { id: "ssh:off", label: "SSH: off", state: "off" };
    const blocked: SideInfo = { id: "docker:blocked", label: "Docker: blocked", state: "off", blocked: { reason: "tmux_missing", message: "Docker: blocked has no tmux." } };
    let current = [local, ready, off, blocked];
    replies["session.list"] = { sessions: [item(A, "Alpha")], projects: ["/p/demo"] };
    replies["side.list"] = () => ({ sides: current });
    replies["side.remove"] = (m: { side?: string }) => {
      current = current.filter((s) => s.id !== m.side);
      return {};
    };
    replies["side.start"] = () => ({});
    replies["settings.get"] = { settings: {}, daemon: { host: "box" } };
    replies["fs.list"] = { entries: [] };
    page.unmount();
    location.hash = `#${A}`;
    page = renderApp();
    await settle();
    const sideTrigger = document.querySelector<HTMLButtonElement>('[data-testid="sidebar-side-select"]')!;
    expect(await sideOptions(sideTrigger)).toEqual([
      ["local", "Hub"],
      ["wsl:Ubuntu", "WSL: Ubuntu"],
    ]);
    await pickSide(sideTrigger, "wsl:Ubuntu");
    await settle();
    document.querySelector<HTMLElement>('[data-testid="open-project"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="open-project-dialog"]')).not.toBeNull(), { timeout: 10000 });
    await settle();
    expect(document.querySelector('[data-testid="side-chooser"]')).toBeNull();
    expect(document.querySelector('[data-testid="open-project-side-select"]')).toBeNull();
    expect(document.querySelector('[data-testid="manage-sides"]')).toBeNull();
    await vi.waitFor(() => expect(sent.some((m) => m.type === "fs.list" && m.side === "wsl:Ubuntu")).toBe(true), { timeout: 3000 });
    const text = document.querySelector('[data-testid="open-project-dialog"]')!.textContent ?? "";
    expect(text).not.toContain("SSH: off");
    expect(text).not.toContain("Docker: blocked");
    document.querySelector<HTMLElement>('[data-testid="open-project-dialog"] button[aria-label="Close"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="open-project-dialog"]')).toBeNull(), { timeout: 3000 });
    document.querySelector<HTMLElement>('[data-testid="open-settings"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="settings-dialog"]')).not.toBeNull(), { timeout: 10000 });
    document.querySelector<HTMLElement>('[data-testid="settings-group-sides"]')!.click();
    await settle();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="settings-side-wsl:Ubuntu"]')).not.toBeNull(), { timeout: 10000 });
    expect(document.querySelector('[data-testid="settings-side-local"]')).toBeNull();
    expect(document.querySelector('[data-testid="settings-side-docker:blocked"]')!.textContent).toContain("no tmux");
    document.querySelector<HTMLElement>('[data-testid="settings-side-remove-wsl:Ubuntu"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="settings-side-wsl:Ubuntu"]')).toBeNull(), { timeout: 10000 });
    expect(sent.some((m) => m.type === "side.remove" && m.side === "wsl:Ubuntu")).toBe(true);
  }, 30_000);
});
