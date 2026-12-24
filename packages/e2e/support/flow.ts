// Multi-step flows used by more than one step (a step never calls another step's text).
import { basename } from "node:path";
import { expect, type Page } from "@playwright/test";
import type { Daemon } from "./daemon.ts";
import { waitConnected } from "./ui.ts";

/** Opens the paired app. The first-run tour is marked as offered, as it is for any returning user. */
export async function openApp(page: Page, daemon: Daemon): Promise<void> {
  await page.addInitScript(() => {
    try {
      if (!localStorage.getItem("agent-deck.guide")) localStorage.setItem("agent-deck.guide", JSON.stringify({ v: 1, origin: "existing", basics: "offered", session: "offered" }));
    } catch {}
  });
  await page.goto(`${daemon.origin}/#token=${daemon.token}`);
  await waitConnected(page);
}

/** Open project dialog: the folder path with a trailing separator opens that folder itself, not its parent. */
export async function openProject(page: Page, path: string): Promise<void> {
  const dialog = page.getByTestId("open-project-dialog");
  if (!(await dialog.isVisible())) {
    // The sidebar's "Open project" button; on a phone the sidebar is a drawer to open first.
    if (await page.getByTestId("open-drawer").isVisible()) await page.getByTestId("open-drawer").click();
    await page.getByTestId("open-project").click();
  }
  await expect(dialog).toBeVisible();
  const sep = path.includes("\\") ? "\\" : "/";
  const input = page.getByTestId("folder-input");
  // The dialog starts inside its single root once the folder list arrives and overwrites the input then: type after that.
  await expect(input).not.toHaveValue("");
  const typed = path.endsWith(sep) ? path : path + sep;
  // A late folder-list answer can overwrite the input after it was filled (the dialog then opens the parent folder): fill again until the value holds.
  await expect(async () => {
    await input.fill(typed);
    await expect(page.getByTestId("open-folder")).toHaveText(`Open ${basename(path)}`);
    await page.waitForTimeout(400);
    await expect(input).toHaveValue(typed, { timeout: 1_000 });
    await expect(page.getByTestId("open-folder")).toHaveText(`Open ${basename(path)}`, { timeout: 1_000 });
  }).toPass({ timeout: 30_000 });
  await page.getByTestId("open-folder").click();
  await expect(dialog).toBeHidden();
}

/** The TUI launch block (shown after Open project) with the scratch project chosen, then Start. */
export async function prepareTuiSession(page: Page, projectName: string): Promise<void> {
  // The app scans every listed project transcript after "Open project" and only then shows the tab: seconds on a loaded machine.
  await expect(page.getByTestId("new-session-tab")).toBeVisible({ timeout: 60_000 });
  // The tab keeps the project it had chosen before until the project list has refreshed; then ours is in the chooser: pick it, as a user would.
  const chip = page.getByTestId("project-chip");
  await expect(async () => {
    if ((await chip.textContent())?.includes(projectName)) return;
    try {
      await chip.click();
      await page.getByRole("option", { name: projectName }).click({ timeout: 2_000 });
      await expect(chip).toContainText(projectName, { timeout: 2_000 });
    } catch (e) {
      await page.keyboard.press("Escape");
      throw e;
    }
  }).toPass({ timeout: 60_000 });
  await expect(page.getByTestId("tui-launch-hint")).toContainText(projectName, { timeout: 10_000 });
  await page.getByTestId("tui-launch-start").click();
  await expect(page.getByTestId("tui-session-header")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('[data-testid="terminal-view"]:visible .xterm').first()).toBeVisible({ timeout: 30_000 });
}
