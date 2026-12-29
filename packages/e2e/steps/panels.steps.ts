
import { When } from "./fixtures.ts";

When("I toggle the terminal from the side panel", async ({ page }) => {
  const entry = page.getByTestId("terminal-tab");
  if (!(await entry.isVisible())) await page.getByTestId("panel-toggle").click();
  await entry.click();
});
