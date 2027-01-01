// SSH Side acceptance (GH-546): see features/ssh-side.feature. POSIX with docker and the ssh tools only.
import { expect } from "@playwright/test";
import { REMOTE_PROJECT } from "../support/ssh-host.ts";
import { closeSettings, ensureSshSide, openApp, openProjectOnSide } from "../support/flow.ts";
import { openPaneOnPage, openSettings, pickPane } from "../support/ui.ts";
import { Given, Then, When } from "./fixtures.ts";
import { endsWithPath } from "../support/css.ts";

Given("a throwaway SSH host", async ({ sshHost, $test }) => {
  $test.skip(process.platform === "win32", "the throwaway sshd needs a POSIX host with docker and the ssh tools");
  await sshHost.get();
});

When("I add the SSH Side {string} in Settings", async ({ page, daemon }, alias: string) => {
  await ensureSshSide(page, daemon, alias, true);
});

When("I open the SSH Side project folder", async ({ page }) => {
  // Settings › Sides is the only place to add / check / install a Side (ADR-0048); the sidebar selector picks the Side Open project uses.
  await closeSettings(page);
  await openProjectOnSide(page, "SSH: e2e-ok", REMOTE_PROJECT);
});

Then("the sidebar shows the project under the side {string}", async ({ page }, label: string) => {
  await expect(page.locator(`[data-testid="side-badge"][title="${label}"]`).first()).toBeVisible({ timeout: 60_000 });
});

Then("the Files pane lists {string}", async ({ page }, name: string) => {
  // The Side panel is collapsed by default; openPaneOnPage opens it and selects the Files tab.
  await openPaneOnPage(page, "files");
  await expect(page.locator(`[data-testid="tree-entry"]${endsWithPath("data-path", name)}`).first()).toBeVisible({ timeout: 60_000 });
});

Then("the Changes pane lists {string}", async ({ page }, name: string) => {
  await pickPane(page, "git");
  // hello.txt is an untracked file; pick Uncommitted explicitly so the step holds under any saved default.
  await page.getByTestId("diff-mode").click();
  await page.getByRole("option", { name: "Uncommitted" }).click();
  await expect(page.getByTestId("changed-file").filter({ hasText: name }).first()).toBeVisible({ timeout: 60_000 });
});

When("I open the app and Settings › Sides", async ({ page, daemon }) => {
  await openApp(page, daemon);
  await openSettings(page);
  await page.getByTestId("settings-group-sides").click();
  await expect(page.getByTestId("settings-sides")).toBeVisible();
});
