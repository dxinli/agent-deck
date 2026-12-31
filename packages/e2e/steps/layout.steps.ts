import { expect } from "@playwright/test";
import { pickPane } from "../support/ui.ts";
import { Then, When } from "./fixtures.ts";

Then("the tab switcher is inside the titlebar and above the session", async ({ page }) => {
  const box = async (id: string) => {
    const b = await page.getByTestId(id).first().boundingBox();
    expect(b, `${id} has a box`).not.toBeNull();
    return b!;
  };
  const [switcher, titlebar, session] = [await box("tab-switcher"), await box("titlebar"), await box("session-area")];
  expect(switcher.y).toBeGreaterThanOrEqual(titlebar.y - 0.5);
  expect(switcher.y + switcher.height).toBeLessThanOrEqual(titlebar.y + titlebar.height + 0.5);
  expect(switcher.y + switcher.height).toBeLessThanOrEqual(session.y + 0.5);
});

When("I open the Pane sheet from the session header", async ({ page }) => {
  await page.locator('[data-testid="panes-button"]:visible').first().click();
  await expect(page.getByTestId("pane-sheet")).toBeVisible();
});

Then("the Pane sheet shows the fixed pane tabs", async ({ page }) => {
  const sheet = page.getByTestId("pane-sheet");
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("tablist", { name: "Panes" })).toBeVisible();
  await expect(sheet.locator('[role="tab"][aria-selected="true"]:visible').first()).toBeVisible();
  await expect(sheet.getByTestId("pane-session")).toHaveCount(0);
});

When("I open the {string} pane in the Pane sheet", async ({ page }, pane: string) => {
  await pickPane(page, pane, page.getByTestId("pane-sheet"));
});

Then("the Files pane shows inside the Pane sheet", async ({ page }) => {
  await expect(page.getByTestId("pane-sheet").getByTestId("files-panel")).toBeVisible();
});

When("I close the Pane sheet with its Back button", async ({ page }) => {
  await page.getByTestId("pane-sheet-back").click();
});

When("I close the Pane sheet with Escape", async ({ page }) => {
  await page.keyboard.press("Escape");
});

Then("the session is shown and the Pane sheet is closed", async ({ page }) => {
  await expect(page.getByTestId("pane-sheet")).toHaveCount(0);
  await expect(page.getByTestId("session-area")).toBeVisible();
  await expect(page.locator('[data-testid="tui-session-header"]:visible').first()).toBeVisible();
});

Then("the page has no horizontal scroll", async ({ page }) => {
  const m = await page.evaluate(() => ({ inner: window.innerWidth, root: document.documentElement.scrollWidth, body: document.body.scrollWidth }));
  expect(m.root).toBe(m.inner);
  expect(m.body).toBeLessThanOrEqual(m.inner);
});
