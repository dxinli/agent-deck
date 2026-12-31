// ADR-0046 Side key journey steps (features/side-key-journey.feature): Settings › Sides add / reject and per-Side isolated lists + sessions.
// Shared flows live in support/flow.ts; the shared Settings row / project side steps live in ssh-side.steps.ts.
import { expect } from "@playwright/test";
import { REMOTE_PROJECT } from "../support/ssh-host.ts";
import { ensureSshSide, openAddSidePanel, openProjectOnKind, prepareTuiSession } from "../support/flow.ts";
import { cssStr } from "../support/css.ts";
import { Given, Then, When } from "./fixtures.ts";

const group = (page: import("@playwright/test").Page, cwd: string) => page.locator(`[data-testid="session-group"][data-cwd="${cssStr(cwd)}"]`);

Given("the SSH Side {string} is added and running", async ({ page, daemon }, alias: string) => {
  await ensureSshSide(page, daemon, alias, false);
});

When("I open Add Side", async ({ page }) => {
  await openAddSidePanel(page);
});

Then("the Add Side panel offers {string} and {string} and hides {string}, {string} and {string}", async ({ page }, one: string, two: string, hidden1: string, hidden2: string, hidden3: string) => {
  await expect(page.getByTestId("add-side-candidates")).toBeVisible();
  for (const alias of [one, two]) {
    await expect(page.getByTestId(`side-candidate-alias-ssh:${alias}`).or(page.getByTestId(`side-candidate-ssh:${alias}`)).first()).toBeVisible();
  }
  for (const alias of [hidden1, hidden2, hidden3]) {
    await expect(page.getByTestId(`side-candidate-alias-ssh:${alias}`)).toHaveCount(0);
    await expect(page.getByTestId(`side-candidate-ssh:${alias}`)).toHaveCount(0);
  }
});

When("I choose the Add Side alias {string}", async ({ page }, alias: string) => {
  const aliasButton = page.getByTestId(`side-candidate-alias-ssh:${alias}`);
  await expect(aliasButton).toBeVisible({ timeout: 30_000 });
  await aliasButton.click();
  await expect(page.getByTestId(`side-candidate-ssh:${alias}`)).toBeVisible();
});

When("I choose the Add Side alias {string} and add it", async ({ page }, alias: string) => {
  await page.getByTestId(`side-candidate-alias-ssh:${alias}`).click({ timeout: 30_000 });
  await expect(page.getByTestId(`side-candidate-ssh:${alias}`)).toBeVisible();
  await page.getByTestId(`side-candidate-add-ssh:${alias}`).click({ timeout: 60_000 });
});

Then("the Add Side panel shows the blocked reason for {string}", async ({ page }, alias: string) => {
  const row = page.getByTestId(`side-candidate-ssh:${alias}`);
  const blocked = row.getByTestId("side-candidate-blocked");
  await expect(blocked).toBeVisible({ timeout: 60_000 });
  await expect(blocked).toContainText(/tmux|supported CLI/);
  await expect(row.getByTestId("side-candidate-facts")).toBeVisible();
  await expect(page.getByTestId(`side-candidate-add-ssh:${alias}`)).toBeDisabled();
  await expect(page.getByTestId(`settings-side-ssh:${alias}`)).toHaveCount(0);
});

Then("the sidebar Side selector offers {string} and {string}", async ({ page }, one: string, two: string) => {
  const select = page.getByTestId("sidebar-side-select");
  await expect(select).toBeVisible({ timeout: 60_000 });
  await expect(select.locator("option")).toHaveText([one, two]);
});

Then("the sidebar Side selector is set to {string}", async ({ page }, label: string) => {
  const select = page.getByTestId("sidebar-side-select");
  await expect.poll(async () => (await select.locator("option:checked").textContent())?.trim(), { timeout: 30_000 }).toBe(label);
});

When("I switch the sidebar Side selector to {string}", async ({ page }, label: string) => {
  await page.getByTestId("sidebar-side-select").selectOption({ label });
});

Then("the sidebar shows the SSH project {string}", async ({ page }, cwd: string) => {
  await expect(group(page, cwd)).toBeVisible({ timeout: 60_000 });
});

Then("the sidebar does not show the SSH project {string}", async ({ page }, cwd: string) => {
  await expect(group(page, cwd)).toHaveCount(0, { timeout: 60_000 });
});

Then("the sidebar shows the scratch project", async ({ page, project }) => {
  await expect(group(page, project.path)).toBeVisible({ timeout: 60_000 });
});

Then("the sidebar does not show the scratch project", async ({ page, project }) => {
  await expect(group(page, project.path)).toHaveCount(0, { timeout: 60_000 });
});

Then("the sidebar lists a session under {string}", async ({ page }, cwd: string) => {
  await expect(group(page, cwd).getByTestId("session-item").first()).toBeVisible({ timeout: 60_000 });
});

When("I start a new TUI session in the Side project", async ({ page }) => {
  await prepareTuiSession(page, "e2e-proj");
});

When("I start a new TUI session on this machine", async ({ page, project }) => {
  await prepareTuiSession(page, project.name);
});

When("I open the scratch project on this machine", async ({ page, project }) => {
  await openProjectOnKind(page, "This machine (Hub)", project.path);
});

When("I open the Side session from the sidebar", async ({ page }) => {
  const row = group(page, REMOTE_PROJECT).getByTestId("session-item").first();
  await expect(row).toBeVisible({ timeout: 60_000 });
  await row.click();
});
