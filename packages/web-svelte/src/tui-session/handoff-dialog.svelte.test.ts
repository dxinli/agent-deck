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

async function mountDialog(o: { open: boolean; onSubmit: (focus: string, target: HandoffTarget) => void }) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const props = (open: boolean) => ({
    open,
    candidates,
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
    const sent: { focus: string; target: HandoffTarget }[] = [];
    await mountDialog({ open: true, onSubmit: (focus, target) => sent.push({ focus, target }) });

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
    expect(sent).toEqual([{ focus: "continue in prototype", target: { mode: "new", cli: "pi", cwd: "/p" } }]);
  });

  it("switches to an existing receiving Session and submits its sessionId", async () => {
    const sent: { focus: string; target: HandoffTarget }[] = [];
    await mountDialog({ open: true, onSubmit: (focus, target) => sent.push({ focus, target }) });

    act(() => q<HTMLInputElement>('[data-testid="handoff-mode-existing"]').click());
    await settle();
    expect(q('[data-testid="handoff-target-session"]')).not.toBeNull();
    expect(document.body.textContent).toContain("/compact");

    act(() => q<HTMLButtonElement>('[data-testid="handoff-submit"]').click());
    expect(sent).toEqual([{ focus: "", target: { mode: "existing", sessionId: "s-b" } }]);
  });
});
