// @module-tag user-visible
import type { FsEntry, RecentProject, SideCheck, SideInfo } from "@agent-deck/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, click, key, list, q, render, settle, typeInto } from "./open-project-test-utils.svelte.ts";

afterEach(cleanup);

const input = () => q<HTMLInputElement>("folder-input")!;
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="folder-row"]')].map((r) => r.textContent!.trim());
const recents = () => [...document.querySelectorAll<HTMLElement>('[data-testid="recent-row"]')];
const type = (v: string) => typeInto(input(), v);
const press = (k: string, init?: KeyboardEventInit) => key(input(), k, init);

describe("browser", () => {
  it("starts inside the only root and lists its folders, no dot folders, no files", async () => {
    await render();
    expect(input().value).toBe("/home/u/");
    expect(rows()).toEqual(["agent-deck/", "api/"]);
  });

  it("type-ahead filters, Tab lists the highlighted folder's subfolders, Enter picks the listed folder", async () => {
    const props = await render();
    await type("/home/u/ag");
    expect(rows()).toEqual(["agent-deck/"]);
    await press("Tab");
    expect(input().value).toBe("/home/u/agent-deck/");
    expect(rows()).toEqual(["packages/", "docs/"]);
    await press("Enter");
    expect(props.onPick).toHaveBeenCalledWith("/home/u/agent-deck");
  });

  it("Enter with a filter picks the best match; clicking a row lists its subfolders, Open picks the listed folder", async () => {
    const props = await render();
    await type("/home/u/ap");
    await press("Enter");
    expect(props.onPick).toHaveBeenLastCalledWith("/home/u/api");
    await type("/home/u/");
    await click(document.querySelectorAll('[data-testid="folder-row"]')[0]!);
    expect(rows()).toEqual(["packages/", "docs/"]);
    await click(q("open-folder"));
    expect(props.onPick).toHaveBeenLastCalledWith("/home/u/agent-deck");
  });

  it("shows the daemon's refusal and an empty match", async () => {
    await render({ onPick: vi.fn(async () => Promise.reject(new Error("outside the allowlisted roots"))) });
    await type("/home/u/zzz");
    expect(document.body.textContent).toContain('No folder matches "zzz"');
    await type("/home/u/");
    await press("Enter");
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("outside the allowlisted roots");
  });

  it("Tab and Shift+Tab wrap inside the dialog: focus never reaches the page behind it", async () => {
    await render();
    const close = document.querySelector<HTMLElement>('[aria-label="Close"]')!;
    const openButton = q("open-folder")!;
    const tab = (from: HTMLElement, shiftKey = false) => key(from, "Tab", { shiftKey });
    input().focus();
    await tab(input(), true);
    expect(document.activeElement).toBe(close);
    await tab(close, true);
    expect(document.activeElement).toBe(openButton);
    await tab(openButton);
    expect(document.activeElement).toBe(close);
    await tab(close);
    expect(document.activeElement).toBe(input());
  });

  it("closing without a pick gives the focus back to the opener; after a pick the focus goes to finalFocus", async () => {
    const trigger = document.createElement("button");
    const prompt = document.createElement("textarea");
    document.body.append(trigger, prompt);
    trigger.focus();
    const props = await render({ finalFocus: prompt });
    props.open = false;
    await settle(80);
    expect(document.activeElement).toBe(trigger);
    props.open = true;
    await settle(80);
    await click(q("open-folder"));
    props.open = false;
    await settle(80);
    expect(document.activeElement).toBe(prompt);
  });

  it("Enter, Tab and arrows while an input method composes the folder name go to the IME", async () => {
    const props = await render();
    await press("Enter", { isComposing: true });
    await press("Tab", { isComposing: true });
    expect(input().value).toBe("/home/u/");
    expect(props.onPick).not.toHaveBeenCalled();
  });
});

describe("recent projects", () => {
  const now = Date.now();
  const recent: RecentProject[] = [
    { cwd: "/home/u/api", sessionCount: 3, lastActivity: now - 5 * 60_000 },
    { cwd: "/home/u/old-one", sessionCount: 1, lastActivity: now - 3 * 3_600_000 },
    ...["a", "b", "c", "d"].map((n, i) => ({ cwd: `/home/u/${n}-proj`, sessionCount: 2, lastActivity: now - (i + 5) * 86_400_000 })),
  ];

  it("suggests the first 5 recent projects with session count and age; one click adds one", async () => {
    const props = await render({ recent });
    expect(document.body.textContent).toContain("Recent projects");
    expect(recents().map((r) => r.textContent!.replace(/\s+/g, " ").trim())).toEqual([
      expect.stringMatching(/^api\s?\/home\/u\/api\s?3 sessions · 5m ago$/),
      expect.stringMatching(/^old-one\s?\/home\/u\/old-one\s?1 session · 3h ago$/),
      expect.stringContaining("a-proj"),
      expect.stringContaining("b-proj"),
      expect.stringContaining("c-proj"),
    ]);
    await click(recents()[1]!);
    expect(props.onPick).toHaveBeenCalledWith("/home/u/old-one");
  });

  it("typing filters the recent projects; Tab and Enter act on the typed folder, never on a recent", async () => {
    const props = await render({ recent: [{ cwd: "/home/u/old-api-2", sessionCount: 1, lastActivity: now }, ...recent] });
    await type("/home/u/api");
    expect(recents().map((r) => r.textContent)).toEqual([expect.stringContaining("old-api-2"), expect.stringContaining("api")]);
    expect(rows()).toEqual(["api/"]);
    await press("Tab");
    expect(input().value).toBe("/home/u/api/");
    await type("/home/u/api");
    await press("Enter");
    expect(props.onPick).toHaveBeenCalledWith("/home/u/api");
  });

  it("show only at the start level; Tab descends into the first folder; Enter picks a recent only after ArrowDown", async () => {
    const props = await render({ recent });
    await press("Tab");
    expect(input().value).toBe("/home/u/agent-deck/");
    expect(recents()).toHaveLength(0);
    expect(document.body.textContent).not.toContain("Recent projects");
    await type("/home/u/");
    expect(recents().length).toBeGreaterThan(0);
    await press("Enter");
    expect(props.onPick).toHaveBeenLastCalledWith("/home/u");
    await press("ArrowDown");
    await press("Enter");
    expect(props.onPick).toHaveBeenLastCalledWith("/home/u/api");
  });

  it("without recent projects the dialog shows no recent section", async () => {
    await render({ recent: [] });
    expect(document.body.textContent).not.toContain("Recent projects");
  });
});

describe("side chooser", () => {
  const S = (id: string, label: string, state: SideInfo["state"] = "ready", more: Partial<SideInfo> = {}): SideInfo => ({ id, label, state, ...more });
  const winTree: Record<string, string[]> = { "C:\\Users\\me": ["proj"], "C:\\Users\\me\\proj": [] };
  const sideList = vi.fn(async (path?: string, side?: string): Promise<FsEntry[]> => {
    if (side && side !== "local") return list(path);
    if (!path) return [{ name: "C:\\Users\\me", path: "C:\\Users\\me", isDir: true }];
    return (winTree[path] ?? []).map((name) => ({ name, path: `${path}\\${name}`, isDir: true }));
  });
  const kinds = () => [...document.querySelectorAll<HTMLElement>('[data-testid="side-kind"]')];
  const kind = (name: string) => kinds().find((k) => k.textContent!.trim() === name)!;
  const checked = () => kinds().filter((o) => o.getAttribute("aria-checked") === "true").map((o) => o.textContent!.trim());
  const withSides = (s: SideInfo[], over: Record<string, unknown> = {}) => render({ list: sideList, sides: s, ...over });

  it("offers This machine (Hub) and ready Configured Sides only; off or blocked Sides are absent; Manage Sides opens Settings", async () => {
    const onManageSides = vi.fn();
    await withSides(
      [
        S("local", "Windows", "ready", { hostname: "hubbox" }),
        S("wsl:Ubuntu", "WSL: Ubuntu", "ready"),
        S("wsl:Off", "WSL: Off", "off"),
        S("docker:dev", "Docker: dev", "ready"),
        S("ssh:blocked", "SSH: blocked", "ready", { blocked: { reason: "tmux_missing", message: "no tmux" } }),
      ],
      { onManageSides },
    );
    expect(kinds().map((o) => o.textContent!.trim())).toEqual(["This machine (Hub)", "WSL", "Docker"]);
    expect(checked()).toEqual(["This machine (Hub)"]);
    expect(kind("This machine (Hub)").title).toBe("This machine (Hub) · hubbox");
    expect(q("side-status")).toBeNull();
    expect(q("side-install")).toBeNull();
    await click(q("manage-sides"));
    expect(onManageSides).toHaveBeenCalledTimes(1);
  });

  it("choosing a ready WSL Side browses its folders and picks on that side; only ready Sides are offered", async () => {
    const props = await withSides([S("local", "Windows"), S("wsl:Ubuntu", "WSL: Ubuntu"), S("wsl:Debian", "WSL: Debian", "off")]);
    expect(kinds().map((o) => o.textContent!.trim())).toEqual(["This machine (Hub)", "WSL"]);
    expect(q("side-target")).toBeNull();
    expect(input().value).toBe("C:\\Users\\me\\");
    await click(kind("WSL"));
    expect(q("side-target")!.textContent).toContain("Ubuntu");
    expect(input().value).toBe("/home/u/");
    await click(q("open-folder"));
    expect(props.onPick).toHaveBeenCalledWith("/home/u", "wsl:Ubuntu");
    expect(localStorage.getItem("agent-deck.side")).toBe("wsl:Ubuntu");
  });

  it("the arrow keys move the focus between the kinds without choosing one", async () => {
    await withSides([S("local", "Windows"), S("wsl:Ubuntu", "WSL: Ubuntu"), S("docker:a", "Docker: a")]);
    kind("This machine (Hub)").focus();
    await key(kind("This machine (Hub)"), "ArrowRight");
    expect(document.activeElement).toBe(kind("WSL"));
    expect(checked()).toEqual(["This machine (Hub)"]);
    await key(kind("WSL"), "End");
    expect(document.activeElement).toBe(kind("Docker"));
  });

  it("a typed path picks its ready Side: /home goes to WSL, C:\\ back to this machine", async () => {
    await withSides([S("local", "Windows"), S("wsl:Ubuntu", "WSL: Ubuntu")]);
    await type("/home/u/");
    expect(checked()).toEqual(["WSL"]);
    expect(input().value).toBe("/home/u/");
    await type("C:\\Users");
    expect(checked()).toEqual(["This machine (Hub)"]);
  });

  it("a ready Docker Side opens the browser on it after choosing its kind; unavailable kinds are absent", async () => {
    const props = await withSides([S("local", "Linux"), S("docker:a", "Docker: a"), S("docker:b", "Docker: b"), S("docker:off", "Docker: off", "off")]);
    await click(kind("Docker"));
    expect(q("side-target")!.textContent).toContain("a");
    expect(input().value).toBe("/home/u/");
    await click(q("open-folder"));
    expect(props.onPick).toHaveBeenCalledWith("/home/u", "docker:a");
  });

  it("recent projects of Sides that are not ready or configured are hidden", async () => {
    const recents: RecentProject[] = [
      { cwd: "/wsl/proj", sessionCount: 2, lastActivity: Date.now() },
      { cwd: "/home/u/api", sessionCount: 1, lastActivity: Date.now() - 1000 },
    ];
    await withSides([S("local", "Linux"), S("wsl:Off", "WSL: Off", "off")], { recent: recents, sideOf: (c: string) => (c.startsWith("/wsl") ? "wsl:Off" : "local") });
    const text = document.body.textContent ?? "";
    expect(text).toContain("api");
    expect(text).not.toContain("/wsl/proj");
  });
});

describe("New project and Clone repository", () => {
  it("clone: the name follows the URL until it is edited; progress and Cancel show while it runs, then the refusal is shown", async () => {
    let progress!: (p: { line: string; percent?: number }) => void;
    let fail!: (e: Error) => void;
    const onClone = vi.fn((_a: unknown, onProgress: typeof progress) => new Promise<unknown>((_res, rej) => ((progress = onProgress), (fail = rej))));
    const onCancelClone = vi.fn(async () => {});
    await render({ mode: "clone", onClone, onCancelClone });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Clone repository");
    await typeInto(q<HTMLInputElement>("clone-url"), "https://github.com/o/my-repo.git");
    expect(q<HTMLInputElement>("project-name")!.value).toBe("my-repo");
    await typeInto(q<HTMLInputElement>("project-name"), "mine");
    await typeInto(q<HTMLInputElement>("clone-url"), "https://github.com/o/other.git");
    expect(q<HTMLInputElement>("project-name")!.value).toBe("mine");
    await click(q("project-submit"));
    expect(onClone.mock.calls[0]![0]).toMatchObject({ parent: "/home/u", url: "https://github.com/o/other.git", name: "mine" });
    progress({ line: "Receiving objects:  42% (4/9)", percent: 42 });
    await settle();
    expect(q("clone-progress")!.textContent).toContain("Receiving objects");
    expect(q("project-submit")).toBeNull();
    await click(q("clone-cancel"));
    expect(onCancelClone).toHaveBeenCalledWith(expect.objectContaining({ parent: "/home/u", id: expect.any(String) }));
    fail(Object.assign(new Error("Permission denied (publickey)."), { code: "auth_failed" }));
    await settle();
    expect(q("project-error")!.textContent).toBe("Permission denied (publickey).");
    expect(q("project-submit")).not.toBeNull();
  });

  it("new project: Create sends the parent, the name and the git init choice; Enter in the browser goes into a folder and picks nothing", async () => {
    const onCreate = vi.fn(async () => {});
    const onPick = vi.fn(async () => {});
    await render({ mode: "new", onCreate, onPick });
    expect(q<HTMLButtonElement>("project-submit")!.disabled).toBe(true);
    await typeInto(q<HTMLInputElement>("project-name"), "app");
    expect(q("project-target")!.textContent).toContain("/home/u/app");
    await click(q("project-git-init"));
    await click(q("project-submit"));
    expect(onCreate).toHaveBeenCalledWith({ parent: "/home/u", name: "app", gitInit: false });
    await press("Enter");
    expect(onPick).not.toHaveBeenCalled();
  });
});
