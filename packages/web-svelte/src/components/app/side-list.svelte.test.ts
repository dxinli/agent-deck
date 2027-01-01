// @module-tag user-visible
import type { SideInfo } from "@agent-deck/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSelect, pickItem, render, settle } from "@/chrome/settings-test-utils.svelte";
import SideList from "./side-list.svelte";

type View = ReturnType<typeof render>;
let view: View | undefined;

afterEach(() => {
  view?.unmount();
  view = undefined;
});

const S = (id: string, label: string, state: SideInfo["state"] = "ready", more: Partial<SideInfo> = {}): SideInfo => ({ id, label, state, ...more });

describe("SideList", () => {
  it("renders one flat styled list with Hub as a normal option and hostname title", async () => {
    const onChange = vi.fn();
    view = render(SideList, {
      sides: [
        S("local", "Windows", "ready", { hostname: "hubbox" }),
        S("wsl:Ubuntu", "WSL: Ubuntu"),
        S("wsl:Off", "WSL: Off", "off"),
        S("docker:blocked", "Docker: blocked", "ready", { blocked: { reason: "tmux_missing", message: "no tmux" } }),
      ],
      value: "local",
      onChange,
      testId: "side-list",
    });
    const trigger = document.querySelector<HTMLButtonElement>('[data-testid="side-list"]')!;
    expect(trigger.textContent?.trim()).toBe("Hub");
    expect(trigger.getAttribute("title")).toBe("Hub · hubbox");

    await openSelect(trigger);
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"][data-side]')];
    expect(options.map((o) => [o.dataset.side, o.textContent?.trim()])).toEqual([
      ["local", "Hub"],
      ["wsl:Ubuntu", "WSL: Ubuntu"],
    ]);
    expect(document.querySelector('[role="group"]')).toBeNull();

    await pickItem(options.find((o) => o.dataset.side === "wsl:Ubuntu")!);
    expect(onChange).toHaveBeenCalledWith("wsl:Ubuntu");
  });

  it("shows nothing when no side is usable", async () => {
    view = render(SideList, { sides: [S("wsl:Off", "WSL: Off", "off")], value: "local", onChange: vi.fn(), testId: "side-list" });
    await settle();
    expect(document.querySelector('[data-testid="side-list"]')).toBeNull();
  });
});
