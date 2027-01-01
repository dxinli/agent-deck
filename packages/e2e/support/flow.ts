// Multi-step flows used by more than one step (a step never calls another step's text).
import { expect, type Page } from "@playwright/test";
import type { Daemon } from "./daemon.ts";
import { openSettings, waitConnected } from "./ui.ts";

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
    const open = page.getByTestId("open-project");
    if (!(await open.isVisible()) && (await page.getByTestId("open-drawer").isVisible())) await page.getByTestId("open-drawer").click();
    await open.click();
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
    await expect(input).toHaveValue(typed, { timeout: 1_000 });
    await page.waitForTimeout(400);
    await expect(input).toHaveValue(typed, { timeout: 1_000 });
    await expect(page.getByTestId("open-folder")).toBeEnabled({ timeout: 1_000 });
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
  await expect(page.locator('[data-testid="tui-session-header"]:visible').first()).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('[data-testid="terminal-view"]:visible .xterm').first()).toBeVisible({ timeout: 30_000 });
}

/** Closes the Settings dialog when it is open (Escape), returning to the workspace. */
export async function closeSettings(page: Page): Promise<void> {
  const dialog = page.getByTestId("settings-dialog");
  if (!(await dialog.isVisible())) return;
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
}

/** Chooses a Side (Hub or a ready Configured Side) in the sidebar's Side selector. */
export async function chooseSidebarSide(page: Page, label: string): Promise<void> {
  const trigger = page.getByTestId("sidebar-side-select");
  if (!(await trigger.isVisible()) && (await page.getByTestId("open-drawer").isVisible())) await page.getByTestId("open-drawer").click();
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  if ((await trigger.textContent())?.trim() === label) return;
  await trigger.click();
  await page.getByRole("option", { name: label, exact: true }).click();
  await expect(trigger).toContainText(label, { timeout: 30_000 });
}

/** Selects the Side in the sidebar and opens the Open project dialog to pick `path` on it (Open project follows the sidebar Side). */
export async function openProjectOnSide(page: Page, sideLabel: string, path: string): Promise<void> {
  await chooseSidebarSide(page, sideLabel);
  await openProject(page, path);
}

/** Opens Settings › Sides and the Add Side panel, waiting for its on-demand discovery result. */
export async function openAddSidePanel(page: Page): Promise<void> {
  const panel = page.getByTestId("add-side-panel");
  if (!(await panel.isVisible())) await page.getByTestId("add-side-toggle").click();
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("add-side-candidates").or(page.getByTestId("add-side-empty")).or(page.getByTestId("add-side-error"))).toBeVisible({ timeout: 180_000 });
}

/** Chooses one alias of a discovered Side candidate and clicks Add Side (side.check -> save -> start/attach). */
export async function addSideAlias(page: Page, alias: string): Promise<void> {
  const aliasButton = page.getByTestId(`side-candidate-alias-ssh:${alias}`);
  await expect(aliasButton).toBeVisible({ timeout: 30_000 });
  await aliasButton.click();
  await expect(page.getByTestId(`side-candidate-ssh:${alias}`)).toBeVisible();
  await page.getByTestId(`side-candidate-add-ssh:${alias}`).click({ timeout: 30_000 });
}

/** Ensures one SSH Side is configured and Running through Settings › Sides (adding it via Add Side when it is not there yet). */
export async function ensureSshSide(page: Page, daemon: Daemon, alias: string, leaveSettingsOpen = false): Promise<void> {
  await openApp(page, daemon);
  await openSettings(page);
  await page.getByTestId("settings-group-sides").click();
  await expect(page.getByTestId("settings-sides")).toBeVisible();
  const row = page.getByTestId(`settings-side-ssh:${alias}`);
  if (!(await row.isVisible())) {
    await openAddSidePanel(page);
    const candidate = page.getByTestId(`side-candidate-ssh:${alias}`);
    const aliasButton = page.getByTestId(`side-candidate-alias-ssh:${alias}`);
    await expect(candidate.or(aliasButton)).toBeVisible({ timeout: 180_000 });
    await addSideAlias(page, alias);
    await expect(row).toBeVisible({ timeout: 300_000 });
  }
  await expect(row).toContainText("Running", { timeout: 300_000 });
  if (!leaveSettingsOpen) await closeSettings(page);
}
