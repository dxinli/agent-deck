
import { expect } from "@playwright/test";
import { When } from "./fixtures.ts";

When("I toggle the terminal from the side panel", async ({ page }) => {
  const sidePanel = page.getByTestId("side-panel");
  if (!(await sidePanel.isVisible())) {
    const toggle = page.getByTestId("panel-toggle");
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  }
  await page.getByTestId("side-terminal-toggle").click();
  await expect(page.locator('[data-testid="terminal-view"]:visible .xterm')).toBeVisible({ timeout: 30_000 });
});
