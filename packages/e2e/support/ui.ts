// Locators and waits shared by the step files. Structure only: never reply wording.
import { expect, type Locator, type Page } from "@playwright/test";

/** Longest a real Haiku turn (start, tool, reply) may take. */
export const TURN_MS = 120_000;
export const RECONNECT_MS = 60_000;

/** A new session's first prompt is "First prompt", every later box "Prompt". */
export const promptBox = (page: Page): Locator => page.getByRole("combobox", { name: /^(First prompt|Prompt)$/ });
export const sendButton = (page: Page): Locator => page.getByTestId("send");
export const idleSend = (page: Page): Locator => page.locator('[data-testid="send"][data-state="idle"]');
/** The tool card whose text mentions `text` (the command or file it works on), never "the last card". */
export const toolCard = (page: Page, text: string): Locator => page.getByTestId("tool-card").filter({ hasText: text });

/** What a user calls the end of a tool call, and the status the card carries for it. */
export const TOOL_STATUS: Record<string, string> = { running: "running", finished: "done", denied: "denied", stopped: "error", killed: "stopped" };

/**
 * GH-512: opens pane `id` from its tab, or from the `…` (more panes) menu when the tab row has no room for it. `scope`: the side panel,
 * the bottom panel or the page (a phone's pane switcher).
 */
export async function pickPane(page: Page, id: string, scope?: Locator): Promise<void> {
  const root = scope ?? page;
  // :visible — a phone also has the desktop side panel's tabs in the DOM (display: none).
  const tab = root.locator(`[role="tab"][data-testid="pane-${id}"]:visible`).first();
  if (await tab.count()) return void (await tab.click());
  await root.locator('[data-testid="pane-overflow"]:visible').first().click();
  await page.getByRole("menuitem").and(page.getByTestId(`pane-${id}`)).click();
}

/** Opens pane `id` on desktop (fixed Side/Bottom panel, opening a collapsed Side panel) or in the narrow Pane sheet. */
export async function openPaneOnPage(page: Page, id: string): Promise<void> {
  // Wait until the app shows either the narrow Panes button (in the Session header) or the desktop side-panel toggle.
  const narrowButton = page.locator('[data-testid="panes-button"]:visible').first();
  const panelToggle = page.locator('[data-testid="panel-toggle"]:visible').first();
  await narrowButton.or(panelToggle).first().waitFor({ timeout: 30_000 });
  if (await narrowButton.isVisible()) {
    const sheet = page.getByTestId("pane-sheet");
    if (!(await sheet.isVisible())) {
      await narrowButton.click();
      await expect(sheet).toBeVisible();
    }
    await pickPane(page, id, sheet);
    return;
  }
  if ((await panelToggle.getAttribute("aria-expanded")) !== "true") await panelToggle.click();
  const side = page.getByTestId("side-panel");
  await side.getByTestId(`pane-${id}`).or(side.getByTestId("pane-overflow")).first().waitFor({ timeout: 15_000 });
  await pickPane(page, id, side);
}

export async function waitConnected(page: Page): Promise<void> {
  // On a phone the connection badge lives in the drawer: it is attached but not always visible.
  // By state, not by its text: the badge text follows the UI language (GH-510).
  await expect(page.getByTestId("connection-status").first()).toHaveAttribute("data-status", "connected", { timeout: RECONNECT_MS });
  await expect(page.getByTestId("pairing-needed")).toHaveCount(0);
}

/** Clicks the sidebar Settings button; on a phone it sits in a drawer that slides in, so the click retries until it lands. */
export async function openSettings(page: Page): Promise<void> {
  await clickSettings(page);
  // The dialog is a lazy chunk (GH-775): it draws a moment after the click, and Esc before that closes nothing.
  await expect(page.getByTestId("settings-dialog")).toBeVisible();
}

async function clickSettings(page: Page): Promise<void> {
  const drawer = page.getByTestId("open-drawer");
  const settings = page.getByTestId("open-settings").last(); // the drawer copy on a phone
  if (!(await drawer.isVisible())) return settings.click();
  // Open the drawer only when it is shut; a click during the slide is repeated.
  await expect(async () => {
    const shut = await expect(settings).toBeInViewport({ timeout: 300 }).then(() => false, () => true);
    if (shut) await drawer.click();
    await settings.click({ timeout: 2000 });
  }).toPass({ timeout: 20_000 });
}
