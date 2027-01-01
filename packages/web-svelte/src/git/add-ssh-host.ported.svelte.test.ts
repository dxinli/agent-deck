// @module-tag user-visible
// Ported from packages/web/src/add-ssh-host.test.tsx by scripts/codemods/react-test-to-svelte.ts.
import { flushSync, mount, tick, unmount } from "svelte";
import { afterEach, describe, expect, it } from "vitest";
import AddSshHost from "./add-ssh-host.svelte";

let app: ReturnType<typeof mount> | undefined;
afterEach(() => {
  if (app) unmount(app);
  app = undefined;
  document.body.innerHTML = "";
});
const settle = async (ms = 30) => (await tick(), await new Promise((r) => setTimeout(r, ms)), flushSync());
const q = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);

describe("Add SSH host dialog", () => {
  it("offers the Add SSH host… button that opens the dialog with no inline form before it is clicked", async () => {
    const target = document.createElement("div");
    document.body.append(target);
    app = mount(AddSshHost, { target, props: { onAdd: async () => "ssh:x" } });
    flushSync();
    expect(q("add-ssh-host")).not.toBeNull();
    expect(q("add-ssh-host")!.textContent!.trim()).toBe("Add SSH host…");
    expect(q("add-ssh-host-dialog")).toBeNull();
    q("add-ssh-host")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await settle();
    expect(q("add-ssh-host-dialog")).not.toBeNull();
  });
});
