// @module-tag user-visible
import { afterEach, expect, it, vi } from "vitest";
import DirectoryPickerDialog from "./directory-picker-dialog.svelte";
import { q, render, settle, typeInto } from "./settings-test-utils.svelte";

const P = "/home/u/web";
const WT = "/home/u/web/.claude/worktrees/feat";
const GONE = "/home/u/web/.claude/worktrees/gone";
const options = [
  { path: P, label: "web", kind: "project" as const },
  { path: WT, label: "feat/x", kind: "worktree" as const },
];

let view: ReturnType<typeof render> | undefined;
afterEach(() => view?.unmount());

async function setup(o: { initial?: string } = {}) {
  const onConfirm = vi.fn();
  const onClose = vi.fn();
  view?.unmount();
  view = render(DirectoryPickerDialog, {
    open: true,
    title: "Resume in folder",
    description: "The original folder no longer exists.",
    initial: o.initial,
    options,
    onConfirm,
    onClose,
  });
  await settle();
  const input = () => q<HTMLInputElement>("directory-picker-input")!;
  const confirm = () => q<HTMLButtonElement>("directory-picker-confirm")!;
  const option = (path: string) => document.querySelector<HTMLElement>(`[data-testid="directory-picker-option"][data-path="${path}"]`)!;
  return { input, confirm, option, onConfirm, onClose };
}

it("prefills the initial directory and confirms the selected candidate", async () => {
  const { input, confirm, option, onConfirm, onClose } = await setup({ initial: P });
  expect(input().value).toBe(P);
  expect(confirm().disabled).toBe(false);
  expect(document.querySelectorAll('[data-testid="directory-picker-option"]')).toHaveLength(2);
  option(WT).click();
  await settle();
  expect(input().value).toBe(WT);
  confirm().click();
  await settle();
  expect(onConfirm).toHaveBeenCalledWith(WT);
  expect(onClose).toHaveBeenCalled();
});

it("matches a candidate after normalizing trailing separators", async () => {
  const { input, confirm, option } = await setup({ initial: P });
  typeInto(input(), `${WT}/`);
  await settle();
  expect(confirm().disabled).toBe(false);
  option(WT).click();
  await settle();
  expect(input().value).toBe(WT);
});

it("only accepts an opened Project or its worktree: another directory keeps confirm disabled", async () => {
  const { input, confirm, option, onConfirm } = await setup({ initial: P });
  typeInto(input(), GONE);
  await settle();
  expect(confirm().disabled).toBe(true);
  expect(onConfirm).not.toHaveBeenCalled();
  option(P).click();
  await settle();
  expect(input().value).toBe(P);
  expect(confirm().disabled).toBe(false);
  confirm().click();
  await settle();
  expect(onConfirm).toHaveBeenCalledWith(P);
});

it("Cancel closes without confirming", async () => {
  const { onConfirm, onClose } = await setup({ initial: P });
  q("directory-picker-cancel")!.click();
  await settle();
  expect(onConfirm).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalled();
});
