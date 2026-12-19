// @module-tag user-visible
// The TUI new-session tab: the launch block, the shared project and worktree pickers (ADR-0011).
import { act, createRoot, settle } from "@/lib/test-root.svelte.ts";
import type { ComponentProps } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import NewSessionTab from "@/composer/new-session-tab.svelte";
import { clearDrafts } from "@web/drafts.ts";
import { TEST_CLI_CAPABILITIES } from "@web/test-fixtures.ts";
import { openSelect, pickItem } from "@/chrome/settings-test-utils.svelte";

Element.prototype.scrollIntoView ??= () => {};
let unmount = () => {};
afterEach(() => (unmount(), clearDrafts()));

type Props = ComponentProps<typeof NewSessionTab>;

async function render(over: Partial<Props> = {}) {
  unmount();
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const props: Props = {
    projects: ["/p/a", "/p/b"],
    cwd: "/p/a",
    onCwd: () => {},
    onOpenProject: () => {},
    onNewProject: () => {},
    onCloneRepo: () => {},
    onStart: async () => {},
    active: true,
    ...over,
  };
  root.render(NewSessionTab, props);
  await settle();
  unmount = () => (root.unmount(), el.remove());
  const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  return { el, byTestId, rerender: (p: Partial<Props>) => act(async () => root.render(NewSessionTab, { ...props, ...p, active: true })) };
}

const key = (el: HTMLElement, init: KeyboardEventInit) => act(async () => void el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));

describe("the TUI launch block", () => {
  it("shows a launch block, not the SDK composer", async () => {
    const { el, byTestId } = await render();
    expect(byTestId("tui-launcher")).not.toBeNull();
    expect(byTestId("tui-launch-hint")?.textContent).toContain("a");
    expect(el.querySelector("textarea")).toBeNull();
    expect(el.querySelector('[data-testid="prompt-toolbar"]')).toBeNull();
    expect(el.querySelector('[data-testid="engine-chip"]')).toBeNull();
  });

  it("the launch button starts the session with no first message", async () => {
    const onStart = vi.fn(async () => {});
    const { byTestId } = await render({ cwd: "/p/b", onStart });
    const button = byTestId("tui-launch-start") as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    await settle();
    expect(onStart).toHaveBeenCalledExactlyOnceWith("/p/b", { cli: "claude" });
  });

  it("the terminal icon turns the title into a name field, and Start sends the typed session name", async () => {
    const onStart = vi.fn(async () => {});
    const onDraftTitle = vi.fn();
    const { byTestId, rerender } = await render({ onStart, onDraftTitle });
    await act(async () => byTestId("tui-launch-name-toggle")!.click());
    const input = byTestId("tui-launch-name") as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);
    await act(async () => {
      input.value = "Sprint notes";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onDraftTitle).toHaveBeenLastCalledWith("Sprint notes");
    await rerender({ draftTitle: "Sprint notes" });
    await key(input, { key: "Enter" });
    expect(byTestId("tui-launch-title")?.textContent).toBe("Sprint notes");
    await act(async () => (byTestId("tui-launch-start") as HTMLButtonElement).click());
    await settle();
    expect(onStart).toHaveBeenCalledExactlyOnceWith("/p/a", { name: "Sprint notes", cli: "claude" });
  });

  it("Escape closes the name field and restores the previous draft title", async () => {
    const onDraftTitle = vi.fn();
    const { byTestId, rerender } = await render({ draftTitle: "Old name", onDraftTitle });
    await act(async () => byTestId("tui-launch-name-toggle")!.click());
    const input = byTestId("tui-launch-name") as HTMLInputElement;
    await act(async () => {
      input.value = "Draft";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await rerender({ draftTitle: "Draft" });
    await key(input, { key: "Escape" });
    expect(onDraftTitle).toHaveBeenLastCalledWith("Old name");
    expect(byTestId("tui-launch-name")).toBeNull();
    await rerender({ draftTitle: "Old name" });
    expect(byTestId("tui-launch-title")?.textContent).toBe("Old name");
  });

  it("a failed start shows the daemon's message under the block; changing project clears it", async () => {
    const { byTestId, rerender } = await render({ onStart: () => Promise.reject(new Error("claude_missing: Claude Code CLI is not installed")) });
    await act(async () => (byTestId("tui-launch-start") as HTMLButtonElement).click());
    await settle();
    expect(byTestId("tui-launch-error")?.textContent).toContain("Claude Code CLI is not installed");
    await rerender({ cwd: "/p/b" });
    await settle();
    expect(byTestId("tui-launch-error")).toBeNull();
  });

  it("with no project the button is disabled and the hint points to Open project", async () => {
    const { byTestId } = await render({ cwd: undefined });
    expect((byTestId("tui-launch-start") as HTMLButtonElement).disabled).toBe(true);
    expect(byTestId("tui-launch-hint")?.textContent?.length).toBeGreaterThan(0);
    expect(byTestId("new-open-project")).not.toBeNull();
  });

  it("a click on the block's text focuses Start, so Enter starts", async () => {
    const { byTestId } = await render();
    const start = byTestId("tui-launch-start") as HTMLButtonElement;
    await act(async () => byTestId("tui-launch-hint")!.click());
    expect(document.activeElement).toBe(start);
  });

  it("a refused (Side) project is disabled with the reason, and a current refused project is explained under the chips", async () => {
    const reason = "TUI sessions run only on this computer";
    const { byTestId } = await render({
      cwd: "/p/b",
      projects: ["/p/a", "/p/b"],
      projectAllow: (cwd: string) => (cwd === "/p/b" ? { ok: false as const, reason } : { ok: true as const }),
    });
    expect((byTestId("tui-launch-start") as HTMLButtonElement).disabled).toBe(true);
    expect(byTestId("project-not-allowed")?.textContent).toContain(reason);
  });
});

describe("CLI picker", () => {
  it("offers the CLI choice with Claude selected by default and sends it with the start", async () => {
    const onStart = vi.fn(async () => {});
    const { byTestId } = await render({ onStart });
    const trigger = byTestId("tui-launch-cli")!;
    expect(trigger.textContent).toContain("Claude Code");
    await act(async () => openSelect(trigger));
    expect(byTestId("tui-launch-cli-claude")?.textContent).toContain("Claude Code");
    expect(byTestId("tui-launch-cli-codex")?.textContent).toContain("Codex");
    await act(async () => pickItem(byTestId("tui-launch-cli-codex")!));
    expect(byTestId("tui-launch-cli")!.textContent).toContain("Codex");
    await act(async () => (byTestId("tui-launch-start") as HTMLButtonElement).click());
    await settle();
    expect(onStart).toHaveBeenCalledExactlyOnceWith("/p/a", { cli: "codex" });
  });

  it("preselects the resolved default CLI and sends it unchanged", async () => {
    const onStart = vi.fn(async () => {});
    const { byTestId } = await render({ defaultCli: "codex", onStart });
    expect(byTestId("tui-launch-cli")!.textContent).toContain("Codex");
    await act(async () => (byTestId("tui-launch-start") as HTMLButtonElement).click());
    await settle();
    expect(onStart).toHaveBeenCalledExactlyOnceWith("/p/a", { cli: "codex" });
  });

  it("resets a user pick to the resolved default when the project or the default changes", async () => {
    const { byTestId, rerender } = await render();
    await act(async () => openSelect(byTestId("tui-launch-cli")!));
    await act(async () => pickItem(byTestId("tui-launch-cli-codex")!));
    expect(byTestId("tui-launch-cli")!.textContent).toContain("Codex");
    await rerender({ cwd: "/p/b" });
    expect(byTestId("tui-launch-cli")!.textContent).toContain("Claude Code");
    await act(async () => openSelect(byTestId("tui-launch-cli")!));
    await act(async () => pickItem(byTestId("tui-launch-cli-codex")!));
    await rerender({ cwd: "/p/b", defaultCli: "claude" });
    await rerender({ cwd: "/p/b", defaultCli: "codex" });
    expect(byTestId("tui-launch-cli")!.textContent).toContain("Codex");
  });

  it("lists the chosen CLI's capability gaps with their reasons, and none for a CLI that supports everything (GH-54)", async () => {
    const { byTestId } = await render({ cliCapabilities: TEST_CLI_CAPABILITIES });
    // Claude has every capability: no gap note.
    expect(byTestId("cli-gaps")).toBeNull();
    await act(async () => openSelect(byTestId("tui-launch-cli")!));
    await act(async () => pickItem(byTestId("tui-launch-cli-codex")!));
    const gaps = byTestId("cli-gaps")!;
    expect(gaps).not.toBeNull();
    expect(gaps.textContent).toContain("Not available with Codex");
    for (const key of ["accountSwitch", "configDialogs", "commitMessage", "interactiveCommands", "imagePaste", "contextMeter"]) {
      expect(gaps.querySelector(`[data-testid="cli-gap-${key}"]`), key).not.toBeNull();
    }
    expect(gaps.querySelector('[data-testid="cli-gap-configDialogs"]')!.textContent).toContain("configDialogs is not supported by this CLI");
  });
});

describe("project and worktree pickers", () => {
  it("Run session in lists the chosen project's worktrees inside the roots; a pick sets the draft cwd", async () => {
    const onCwd = vi.fn();
    const { byTestId, el } = await render({
      worktrees: { "/p/a": [
        { path: "/p/a", main: true, branch: "main" },
        { path: "/p/a-wt", main: false, branch: "worktree-feature" },
      ] } as never,
      onCwd,
    });
    await act(async () => openSelect(byTestId("worktree-chip")!));
    const opt = [...document.querySelectorAll<HTMLElement>('[data-testid="worktree-option"]')].find((x) => x.dataset.worktree === "/p/a-wt")!;
    await act(async () => pickItem(opt));
    expect(onCwd).toHaveBeenCalledWith("/p/a-wt");
  });

  it("Create worktree opens an inline branch field; Create sends the normalized branch and derives the folder like the modal", async () => {
    const onNewWorktree = vi.fn();
    const { byTestId } = await render({
      worktrees: { "/p/a": [{ path: "/p/a", main: true, branch: "main" }] } as never,
      onNewWorktree,
    });
    await act(async () => openSelect(byTestId("worktree-chip")!));
    await act(async () => pickItem(byTestId("new-worktree-item")!));
    const input = byTestId("new-worktree-name") as HTMLInputElement;
    await act(async () => {
      input.value = "Feature / Login Form";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const preview = byTestId("new-worktree-name-preview")!.textContent;
    expect(preview).toContain("feature-login-form");
    expect(preview).toContain("feature/login-form");
    await act(async () => byTestId("new-worktree-name-create")!.click());
    await settle();
    expect(onNewWorktree).toHaveBeenCalledWith("/p/a", "feature/login-form");
  });

  it("Create starts the TUI session in the new worktree once creation succeeds, keeping the session name", async () => {
    const onStart = vi.fn(async () => {});
    const onNewWorktree = vi.fn(async () => "/p/a/.claude/worktrees/feat-x");
    const { byTestId } = await render({
      worktrees: { "/p/a": [{ path: "/p/a", main: true, branch: "main" }] } as never,
      draftTitle: "Sprint notes",
      onNewWorktree,
      onStart,
    });
    await act(async () => openSelect(byTestId("worktree-chip")!));
    await act(async () => pickItem(byTestId("new-worktree-item")!));
    const input = byTestId("new-worktree-name") as HTMLInputElement;
    await act(async () => {
      input.value = "feat/x";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => byTestId("new-worktree-name-create")!.click());
    await settle();
    expect(onNewWorktree).toHaveBeenCalledWith("/p/a", "feat/x");
    expect(onStart).toHaveBeenCalledWith("/p/a/.claude/worktrees/feat-x", { name: "Sprint notes", cli: "claude" });
  });

  it("a failed worktree create does not start a TUI session", async () => {
    const onStart = vi.fn(async () => {});
    const onNewWorktree = vi.fn(async () => undefined);
    const { byTestId } = await render({
      worktrees: { "/p/a": [{ path: "/p/a", main: true, branch: "main" }] } as never,
      onNewWorktree,
      onStart,
    });
    await act(async () => openSelect(byTestId("worktree-chip")!));
    await act(async () => pickItem(byTestId("new-worktree-item")!));
    const input = byTestId("new-worktree-name") as HTMLInputElement;
    await act(async () => {
      input.value = "feat/x";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => byTestId("new-worktree-name-create")!.click());
    await settle();
    expect(onNewWorktree).toHaveBeenCalled();
    expect(onStart).not.toHaveBeenCalled();
  });

  it("the name field pre-fills from the new-session tab title", async () => {
    const { byTestId } = await render({
      worktrees: { "/p/a": [{ path: "/p/a", main: true, branch: "main" }] } as never,
      draftTitle: "Fix Login Bug",
      onNewWorktree: () => {},
    });
    await act(async () => openSelect(byTestId("worktree-chip")!));
    await act(async () => pickItem(byTestId("new-worktree-item")!));
    expect((byTestId("new-worktree-name") as HTMLInputElement).value).toBe("fix-login-bug");
  });

  it("a taken branch shows an inline error and creates nothing", async () => {
    const onNewWorktree = vi.fn();
    const { byTestId, el } = await render({
      worktrees: { "/p/a": [{ path: "/p/a", main: true, branch: "main" }, { path: "/p/a/.claude/worktrees/fix", main: false, branch: "fix" }] } as never,
      onNewWorktree,
    });
    await act(async () => openSelect(byTestId("worktree-chip")!));
    await act(async () => pickItem(byTestId("new-worktree-item")!));
    const input = byTestId("new-worktree-name") as HTMLInputElement;
    await act(async () => {
      input.value = "fix";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => byTestId("new-worktree-name-create")!.click());
    await settle();
    expect(onNewWorktree).not.toHaveBeenCalled();
    expect(el.querySelector('[data-testid="new-worktree-name-error"]')?.textContent).toContain("checked out in worktree fix");
  });

  it("a worktree error from the daemon shows under the chips, and creating holds the Start button", async () => {
    const { byTestId } = await render({ worktreeJob: { error: "branch already exists" } });
    expect(byTestId("worktree-error")?.textContent).toContain("branch already exists");
    const { byTestId: b2 } = await render({ worktreeJob: {} });
    expect((b2("tui-launch-start") as HTMLButtonElement).disabled).toBe(true);
  });
});
