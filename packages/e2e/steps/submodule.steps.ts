import { expect } from "@playwright/test";
import { openPaneOnPage } from "../support/ui.ts";
import { When } from "./fixtures.ts";

When("I open the Changes tab of the side panel", async ({ page }) => {
  await openPaneOnPage(page, "changes");
  await expect(page.getByTestId("changes-panel")).toBeVisible();
});

When("I choose the {string} diff mode", async ({ page }, mode: string) => {
  await page.getByTestId("diff-mode").click();
  await page.getByRole("option", { name: mode }).click();
  await expect(page.getByTestId("diff-mode")).toContainText(mode);
});

When("I open the Graph tab of the side panel", async ({ page }) => {
  await openPaneOnPage(page, "graph");
  await expect(page.getByTestId("graph-panel")).toBeVisible();
});
