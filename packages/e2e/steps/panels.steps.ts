
import { When } from "./fixtures.ts";

When("I toggle the terminal from the side panel", async ({ page }) => {
  await page.getByTestId("terminal-toggle").click();
});
