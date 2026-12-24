// @module-tag user-visible
import { flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SkillRow } from "@agent-deck/protocol";
import type { Request } from "@web/client.ts";
import SkillsDialog from "./skills-dialog.svelte";

let app: ReturnType<typeof mount> | undefined;
afterEach(() => {
  if (app) unmount(app);
  app = undefined;
  document.body.innerHTML = "";
});

const rows: SkillRow[] = [
  { name: "ship", displayName: "ship", description: "Ship a change", source: "user", state: "on", advertised: true, lockedBy: "cli", kind: "prompt" },
  { name: "review", displayName: "review", description: "Review code", source: "project", state: "on", advertised: true, lockedBy: "cli", kind: "skill" },
  { name: "helper", displayName: "helper", description: "Plugin helper", source: "plugin", state: "on", advertised: true, lockedBy: "cli", kind: "skill" },
  { name: "pkg-review", displayName: "pkg-review", description: "Package review skill", source: "project", state: "on", advertised: true, lockedBy: "cli", kind: "skill" },
  { name: "pkg-ship", displayName: "pkg-ship", description: "Package ship prompt", source: "user", state: "on", advertised: true, lockedBy: "cli", kind: "prompt" },
  { name: "claude-skill", displayName: "claude-skill", description: "Claude desc", source: "user", tokens: 100, state: "on", advertised: true, handles: {} },
  { name: "claude-plugin", displayName: "claude-plugin", description: "Claude plugin skill", source: "plugin", state: "on", advertised: true, lockedBy: "plugin" },
];

async function render() {
  const calls: Request[] = [];
  const request = vi.fn(async (msg: Request) => {
    calls.push(msg);
    return { skills: rows };
  });
  app = mount(SkillsDialog, { target: document.body, props: { open: true, cwd: "/p", request: request as never, onClose: () => {} } });
  await vi.waitFor(() => expect(calls.some((c) => c.type === "skills.list")).toBe(true));
  await new Promise((r) => setTimeout(r, 0));
  flushSync();
  return { calls };
}

const rowFor = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[data-testid="skills-row"]')].find((el) => el.textContent?.includes(label))!;

describe("Skills dialog", () => {
  it("lists Codex prompts and skills with description and source as read-only rows with the CLI lock marker", async () => {
    await render();
    const ship = rowFor("/ship");
    expect(ship.textContent).toContain("user · Ship a change");
    expect(ship.querySelector('[data-testid="skills-state"]')).toBeNull();
    expect(ship.querySelector('[data-testid="skills-lock"]')!.textContent?.trim()).toBe("On · locked");
    expect(ship.querySelector('[data-testid="skills-lock"]')!.getAttribute("title")).toBe("Managed by the CLI");

    const review = rowFor("/review");
    expect(review.textContent).toContain("project · Review code");
    expect(review.querySelector('[data-testid="skills-state"]')).toBeNull();

    const helper = rowFor("/helper");
    expect(helper.textContent).toContain("plugin · Plugin helper");
    expect(helper.querySelector('[data-testid="skills-state"]')).toBeNull();
    expect(helper.querySelector('[data-testid="skills-lock"]')!.getAttribute("title")).toBe("Managed by the CLI");
  });

  it("renders package-bundled skills and prompts with source, description and CLI lock, without a state toggle", async () => {
    await render();
    const skill = rowFor("/pkg-review");
    expect(skill.textContent).toContain("project · Package review skill");
    expect(skill.querySelector('[data-testid="skills-state"]')).toBeNull();
    expect(skill.querySelector('[data-testid="skills-lock"]')!.textContent?.trim()).toBe("On · locked");
    expect(skill.querySelector('[data-testid="skills-lock"]')!.getAttribute("title")).toBe("Managed by the CLI");
    const prompt = rowFor("/pkg-ship");
    expect(prompt.textContent).toContain("user · Package ship prompt");
    expect(prompt.querySelector('[data-testid="skills-state"]')).toBeNull();
    expect(prompt.querySelector('[data-testid="skills-lock"]')!.getAttribute("title")).toBe("Managed by the CLI");
  });

  it("keeps Claude rows unchanged: source and tokens instead of the description, and a state toggle unless locked", async () => {
    await render();
    const claude = rowFor("/claude-skill");
    expect(claude.textContent).toContain("user · ~100 tokens");
    expect(claude.textContent).not.toContain("Claude desc");
    expect(claude.querySelector('[data-testid="skills-lock"]')).toBeNull();
    expect(claude.querySelector('[data-testid="skills-state"]')!.textContent?.trim()).toBe("On");

    const locked = rowFor("/claude-plugin");
    expect(locked.textContent).toContain("plugin");
    expect(locked.querySelector('[data-testid="skills-state"]')).toBeNull();
    expect(locked.querySelector('[data-testid="skills-lock"]')!.getAttribute("title")).toBe("Controlled by its plugin");
  });
});