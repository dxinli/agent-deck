// @module-tag user-visible
import { flushSync, mount, tick, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import AddSshHost from "./add-ssh-host.svelte";

let app: ReturnType<typeof mount> | undefined;
afterEach(() => {
  if (app) unmount(app);
  app = undefined;
  document.body.innerHTML = "";
});
const settle = async (ms = 30) => (await tick(), await new Promise((r) => setTimeout(r, ms)), flushSync());
const q = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const click = async (el: Element | null) => (el!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })), await settle());
const key = async (el: Element | null, k: string) => (el!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })), await settle());
const typeInto = async (el: HTMLInputElement | null, v: string) => {
  el!.value = v;
  el!.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
};
const submit = async () => (q("add-ssh-host-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })), await settle());

async function render(o: { onAdd?: (c: string) => Promise<string>; onAdded?: (side: string) => void; focusAfterAdd?: () => HTMLElement | null } = {}) {
  const target = document.createElement("div");
  document.body.append(target);
  app = mount(AddSshHost, { target, props: { onAdd: o.onAdd ?? (async () => "ssh:x"), ...(o.onAdded && { onAdded: o.onAdded }), ...(o.focusAfterAdd && { focusAfterAdd: o.focusAfterAdd }) } });
  flushSync();
  const openDialog = async () => (await click(q("add-ssh-host")), await settle());
  return { openDialog, submit };
}

describe("Add SSH host dialog", () => {
  it("the button opens its own dialog: one input, nothing to add before a valid command, a preview of what was parsed", async () => {
    const { openDialog } = await render();
    await openDialog();
    expect(q("add-ssh-host-dialog")!.getAttribute("aria-modal")).toBe("true");
    expect(document.querySelectorAll('[data-testid="add-ssh-host-dialog"] input')).toHaveLength(1);
    expect(q<HTMLButtonElement>("add-ssh-host-submit")!.disabled).toBe(true);
    expect(q("add-ssh-host-preview")).toBeNull();
    await typeInto(q<HTMLInputElement>("add-ssh-host-command"), "ssh dev@build.example.com -p 2222 -i ~/.ssh/key -J jump");
    const text = (k: string) => q(`add-ssh-host-preview-${k}`)?.textContent;
    expect([text("alias"), text("host"), text("user"), text("port"), text("key"), text("jump")]).toEqual(["build.example.com", "build.example.com", "dev", "2222", "~/.ssh/key", "jump"]);
    expect(q<HTMLButtonElement>("add-ssh-host-submit")!.disabled).toBe(false);
    await typeInto(q<HTMLInputElement>("add-ssh-host-command"), "ssh -X host");
    expect(q("add-ssh-host-invalid")!.textContent).toContain("-X is not supported");
    expect(q("add-ssh-host-preview")).toBeNull();
    expect(q<HTMLButtonElement>("add-ssh-host-submit")!.disabled).toBe(true);
  });

  it("targets are 44 px below md and the dialog is a full-height sheet below sm", async () => {
    const { openDialog } = await render();
    await openDialog();
    expect(q("add-ssh-host-dialog")!.className).toContain("max-sm:h-dvh");
    for (const id of ["add-ssh-host-submit", "add-ssh-host-cancel", "add-ssh-host-command"]) expect(q(id)!.className).toContain("max-md:h-11");
  });

  it("Add sends the trimmed command, closes the dialog, calls onAdded and returns the focus to its button", async () => {
    const onAdd = vi.fn(async (_c: string) => "ssh:build.example.com");
    const onAdded = vi.fn();
    const { openDialog, submit: doSubmit } = await render({ onAdd, onAdded });
    await openDialog();
    await typeInto(q<HTMLInputElement>("add-ssh-host-command"), "  ssh dev@build.example.com -p 2222  ");
    await doSubmit();
    expect(onAdd.mock.calls).toEqual([["ssh dev@build.example.com -p 2222"]]);
    expect(onAdded).toHaveBeenCalledWith("ssh:build.example.com");
    expect(q("add-ssh-host-dialog")).toBeNull();
    await settle(80);
    expect(document.activeElement).toBe(q("add-ssh-host"));
  });

  it("focusAfterAdd names where the focus goes after a successful Add", async () => {
    const input = document.createElement("input");
    document.body.append(input);
    const onAdded = vi.fn();
    const { openDialog, submit: doSubmit } = await render({ onAdded, focusAfterAdd: () => input });
    await openDialog();
    await typeInto(q<HTMLInputElement>("add-ssh-host-command"), "ssh box");
    await doSubmit();
    await settle(80);
    expect(document.activeElement).toBe(input);
  });

  it("a refusal shows its reason inside the dialog and keeps the command for a retry; Cancel closes it", async () => {
    const onAdd = vi.fn(async (_c: string): Promise<string> => {
      throw new Error('The host "box" already exists in the ssh config. Pick another alias.');
    });
    const { openDialog, submit: doSubmit } = await render({ onAdd });
    await openDialog();
    await typeInto(q<HTMLInputElement>("add-ssh-host-command"), "ssh box");
    await doSubmit();
    expect(document.querySelector('[data-testid="add-ssh-host-dialog"] [role="alert"]')!.textContent).toContain("already exists");
    expect(q<HTMLInputElement>("add-ssh-host-command")!.value).toBe("ssh box");
    await typeInto(q<HTMLInputElement>("add-ssh-host-command"), "ssh box2");
    expect(document.querySelector('[data-testid="add-ssh-host-dialog"] [role="alert"]')).toBeNull();
    await click(q("add-ssh-host-cancel"));
    await settle(80);
    expect(q("add-ssh-host-dialog")).toBeNull();
    expect(q("add-ssh-host")).not.toBeNull();
  });

  it("Esc closes only the Add SSH host dialog and returns the focus to its button", async () => {
    const { openDialog } = await render();
    await openDialog();
    await key(q("add-ssh-host-command"), "Escape");
    await settle(100);
    expect(q("add-ssh-host-dialog")).toBeNull();
    expect(document.activeElement).toBe(q("add-ssh-host"));
  });
});
