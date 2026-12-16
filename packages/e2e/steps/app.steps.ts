import { openApp, openProject, prepareTuiSession } from "../support/flow.ts";
import { waitConnected } from "../support/ui.ts";
import { Given, When } from "./fixtures.ts";

Given("the viewport is {int}x{int}", async ({ page }, width: number, height: number) => {
  await page.setViewportSize({ width, height });
});

Given("the app is open", async ({ page, daemon }) => {
  await openApp(page, daemon);
});

Given("I open the scratch project", async ({ page, project }) => {
  await openProject(page, project.path);
});

Given("I start a new TUI session", async ({ page, project }) => {
  await prepareTuiSession(page, project.name);
});

Given("a TUI session", async ({ page, daemon, project }) => {
  await openApp(page, daemon);
  await openProject(page, project.path);
  await prepareTuiSession(page, project.name);
});

When("I reload the page", async ({ page }) => {
  await page.reload();
  await waitConnected(page);
});
