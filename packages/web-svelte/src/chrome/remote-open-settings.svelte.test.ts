// @module-tag user-visible
import { afterEach, expect, it } from "vitest";
import RemoteOpen from "./remote-open-settings.svelte";
import { q, render, settle, typeInto } from "./settings-test-utils.svelte";

let view: ReturnType<typeof render> | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
  localStorage.clear();
});

it("saves this browser's Remote-SSH host and restores it on mount", async () => {
  view = render(RemoteOpen, {});
  await settle();
  const input = q<HTMLInputElement>("settings-remote-open-host")!;
  expect(input.value).toBe("");
  typeInto(input, " devbox ");
  expect(localStorage.getItem("agent-deck.openInSshHost")).toBe("devbox");
  view.unmount();

  view = render(RemoteOpen, {});
  await settle();
  expect(q<HTMLInputElement>("settings-remote-open-host")!.value).toBe("devbox");
  expect(q("settings-remote-open")!.textContent).toContain("Open in app on this device");
});
