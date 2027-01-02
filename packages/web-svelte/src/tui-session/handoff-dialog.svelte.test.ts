// @module-tag user-visible
import { act, createRoot, settle } from "@/lib/test-root.svelte.ts";
import type { HandoffTarget } from "@agent-deck/protocol";
import { afterEach, describe, expect, it } from "vitest";
import HandoffDialog from "./handoff-dialog.svelte";

window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never;

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.innerHTML = "";
});

const candidates = [
  { id: "s-b", title: "Second session", cwd: "/p", cli: "claude" as const, state: "idle" as const },
  { id: "s-c", title: "Third session", cwd: "/p", cli: "pi" as const, state: "idle" as const },
];

type Sent = { focus: string; target: HandoffTarget; filePath?: string };

async function mountDialog(o: { open: boolean; existingFiles?: { path: string; mtimeMs: number }[]; onSubmit: (focus: string, target: HandoffTarget, filePath?: string) => void }) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const props = (open: boolean) => ({
    open,
    candidates,
    existingFiles: o.existingFiles ?? [],
    sourceCli: "pi" as const,
    sourceCwd: "/p",
    onClose: () => {},
    onSubmit: o.onSubmit,
  });
  root.render(HandoffDialog, props(false));
  await settle();
  act(() => root!.render(HandoffDialog, props(o.open)));
  await settle();
}

const q = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

describe("HandoffDialog", () => {
  it("defaults to a new receiving Session with the source CLI and cwd, and submits focus + target", async () => {
    const sent: Sent[] = [];
    await mountDialog({ open: true, onSubmit: (focus, target, filePath) => sent.push({ focus, target, filePath }) });

    expect(q('[data-testid="handoff-dialog"]')).not.toBeNull();
    expect(q<HTMLInputElement>('[data-testid="handoff-cwd"]').value).toBe("/p");
    expect(q<HTMLSelectElement>('[data-testid="handoff-cli"]').value).toBe("pi");

    const focusInput = q<HTMLInputElement>('[data-testid="handoff-focus"]');
    act(() => {
      focusInput.value = "continue in prototype";
      focusInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    act(() => q<HTMLButtonElement>('[data-testid="handoff-submit"]').click());
    expect(sent).toEqual([{ focus: "continue in prototype", target: { mode: "new", cli: "pi", cwd: "/p" }, filePath: undefined }]);
  });

  it("switches to an existing receiving Session and submits its sessionId", async () => {
    const sent: Sent[] = [];
    await mountDialog({ open: true, onSubmit: (focus, target, filePath) => sent.push({ focus, target, filePath }) });

    act(() => q<HTMLInputElement>('[data-testid="handoff-mode-existing"]').click());
    await settle();
    expect(q('[data-testid="handoff-target-session"]')).not.toBeNull();
    expect(document.body.textContent).toContain("/compact");

    act(() => q<HTMLButtonElement>('[data-testid="handoff-submit"]').click());
    expect(sent).toEqual([{ focus: "", target: { mode: "existing", sessionId: "s-b" }, filePath: undefined }]);
  });

  it("offers delivering an existing handoff document without running the source skill again", async () => {
    const sent: Sent[] = [];
    await mountDialog({
      open: true,
      existingFiles: [{ path: "/p/.scratch/handoff/handoff-1.md", mtimeMs: 10 }],
      onSubmit: (focus, target, filePath) => sent.push({ focus, target, filePath }),
    });
    expect(q('[data-testid="handoff-source-existing"]')).not.toBeNull();
    act(() => q<HTMLInputElement>('[data-testid="handoff-source-existing"]').click());
    await settle();
    act(() => q<HTMLButtonElement>('[data-testid="handoff-submit"]').click());
    expect(sent).toEqual([{ focus: "", target: { mode: "new", cli: "pi", cwd: "/p" }, filePath: "/p/.scratch/handoff/handoff-1.md" }]);
  });
});
