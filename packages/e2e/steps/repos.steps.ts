import { expect } from "@playwright/test";
import { Then, When } from "./fixtures.ts";

Then("the Graph shows the commit {string}", async ({ page }, subject: string) => {
  await expect(page.getByTestId("commit-row").filter({ hasText: subject }).first()).toBeVisible({ timeout: 30_000 });
});

When("I click Refresh in the Graph", async ({ page }) => {
  // The unified refresh sits in the side panel's header and acts on the active Graph tab.
  await page.getByTestId("dock-refresh-side").click();
});
