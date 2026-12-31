// @module-tag user-visible
// Ported from packages/web/src/open-project.test.tsx by scripts/codemods/react-test-to-svelte.ts.
import { act, collapse, squash, createRoot, settle } from "@/lib/test-root.svelte.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DockerState, FsEntry, RecentProject, SideCheck, SideInfo } from "@agent-deck/protocol";
import OpenProjectDialog from "./open-project.svelte";
import { setLabels } from "@web/labels.ts";

const tree: Record<string, string[]> = { "/home/u": ["agent-deck", "api", ".git", "notes.txt"], "/home/u/agent-deck": ["packages", "docs"] };
const list = vi.fn(async (path?: string): Promise<FsEntry[]> => {
  if (!path) return [{ name: "/home/u", path: "/home/u", isDir: true }];
  const names = tree[path];
  if (!names) throw new Error("ENOENT");
  return names.map((name) => ({ name, path: `${path}/${name}`, isDir: !name.includes(".txt") }));
});

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => root?.unmount());

async function render(onPick = vi.fn(async () => {}), recent?: RecentProject[]) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  root!.render(OpenProjectDialog, { open: true, onOpenChange: () => {}, list: list, onPick: onPick, recent: recent }); await settle();
  const input = () => document.querySelector<HTMLInputElement>('[data-testid="folder-input"]')!;
  const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="folder-row"]')].map((r) => collapse(r.textContent));
  const type = async (v: string) => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      set.call(input(), v);
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const key = (k: string) => act(async () => void input().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })));
  const recents = () => [...document.querySelectorAll<HTMLElement>('[data-testid="recent-row"]')];
  return { input, rows, type, key, onPick, recents };
}

// The first dialog render loads Base UI cold (~2 s alone); under the full parallel suite it took over the 5 s default.

const now = Date.now();
const recent: RecentProject[] = [
  { cwd: "/home/u/api", sessionCount: 3, lastActivity: now - 5 * 60_000 },
  { cwd: "/home/u/old-one", sessionCount: 1, lastActivity: now - 3 * 3_600_000 },
  ...["a", "b", "c", "d"].map((n, i) => ({ cwd: `/home/u/${n}-proj`, sessionCount: 2, lastActivity: now - (i + 5) * 86_400_000 })),
];

it("typing filters the recent projects by name; Tab and Enter still act on the typed folder, never on a recent", async () => {
  const withMatch = [{ cwd: "/home/u/old-api-2", sessionCount: 1, lastActivity: now }, ...recent];
  const { recents, rows, type, key, input, onPick } = await render(undefined, withMatch);
  await type("/home/u/api");
  expect(recents().map((r) => squash(r.textContent))).toEqual([expect.stringContaining("old-api-2"), expect.stringContaining("api/home/u/api")]);
  expect(rows()).toEqual(["api/"]);
  await key("Tab");
  expect(input().value).toBe("/home/u/api/");
  await type("/home/u/api");
  await key("Enter");
  expect(onPick).toHaveBeenCalledWith("/home/u/api");
  await type("/home/u/old");
  expect(recents().map((r) => squash(r.textContent))).toEqual([expect.stringContaining("old-api-2"), expect.stringContaining("old-one")]);
  await key("Enter");
  expect(onPick).toHaveBeenLastCalledWith("/home/u");
  await type("/home/u/zzz");
  expect(recents()).toHaveLength(0);
});

it("recent projects show only at the start level, not in a browsed directory", async () => {
  const { recents, type, rows } = await render(undefined, recent);
  expect(recents().length).toBeGreaterThan(0);
  await type("/home/u/agent-deck/");
  expect(rows()).toEqual(["packages/", "docs/"]);
  expect(recents()).toHaveLength(0);
  expect(document.body.textContent).not.toContain("Recent projects");
  await type("/home/u/");
  expect(recents().length).toBeGreaterThan(0);
});

it("in the start state Tab descends into the first folder, not a recent project", async () => {
  const { input, key } = await render(undefined, recent);
  await key("Tab");
  expect(input().value).toBe("/home/u/agent-deck/");
});

it("a recent project is picked with Enter only after ArrowDown selects it", async () => {
  const { key, onPick } = await render(undefined, recent);
  await key("Enter");
  expect(onPick).toHaveBeenLastCalledWith("/home/u");
  await key("ArrowDown");
  await key("Enter");
  expect(onPick).toHaveBeenLastCalledWith("/home/u/api");
});

it("recent-row path and meta text use the muted token (4.5:1), not the icon-only faint one", async () => {
  const { recents } = await render(undefined, recent);
  const text = [...recents()[0]!.querySelectorAll("span")].slice(1);
  expect(text).toHaveLength(2);
  for (const s of text) expect(s.className).toContain("text-muted-foreground");
});

describe("side chooser", () => {
  const S = (id: string, label: string, state: SideInfo["state"] = "ready", more: Partial<SideInfo> = {}): SideInfo => ({ id, label, state, ...more });
  const winTree: Record<string, string[]> = { "C:\\Users\\me": ["proj"], "C:\\Users\\me\\proj": [] };
  const sideList = vi.fn(async (path?: string, side?: string): Promise<FsEntry[]> => {
    if (side && side !== "local") return list(path);
    if (!path) return [{ name: "C:\\Users\\me", path: "C:\\Users\\me", isDir: true }];
    return (winTree[path] ?? []).map((name) => ({ name, path: `${path}\\${name}`, isDir: true }));
  });
  const sideOf = (c: string) => (c.startsWith("/") ? "wsl:Ubuntu" : "local");
  async function renderSides(s: SideInfo[], over: Record<string, unknown> = {}) {
    localStorage.clear();
    const onPick = vi.fn(async (_cwd: string, _side?: string) => {});
    const onManageSides = vi.fn();
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () =>
      root!.render(OpenProjectDialog, { open: true, onOpenChange: () => {}, list: sideList, onPick, sides: s, onManageSides, recent: [], sideOf, ...over }),
    );
    const input = () => document.querySelector<HTMLInputElement>('[data-testid="folder-input"]');
    const kinds = () => [...document.querySelectorAll<HTMLElement>('[data-testid="side-kind"]')];
    const checked = () => kinds().filter((o) => o.getAttribute("aria-checked") === "true").map((o) => collapse(o.textContent));
    const kind = (name: string) => kinds().find((k) => collapse(k.textContent) === name)!;
    const target = () => document.querySelector<HTMLElement>('[data-testid="side-target"] > span');
    const type = (v: string) =>
      act(async () => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        set.call(input(), v);
        input()!.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const click = (el: HTMLElement) => act(async () => el.click());
    return { input, kinds, checked, kind, target, type, click, onPick, onManageSides };
  }

  it("offers This machine (Hub) and ready Configured Sides only; off, missing or blocked Sides are absent; Manage Sides opens Settings", async () => {
    const { kinds, checked, kind, click, onManageSides } = await renderSides([
      S("local", "Windows", "ready", { hostname: "hubbox" }),
      S("wsl:Ubuntu", "WSL: Ubuntu"),
      S("wsl:Off", "WSL: Off", "off"),
      { ...S("docker:dev", "Docker: dev", "off"), missing: true },
      S("ssh:blocked", "SSH: blocked", "ready", { blocked: { reason: "cli_missing", message: "no CLI" } }),
    ]);
    expect(kinds().map((k) => collapse(k.textContent))).toEqual(["This machine (Hub)", "WSL"]);
    expect(checked()).toEqual(["This machine (Hub)"]);
    expect(kind("This machine (Hub)").title).toBe("This machine (Hub) · hubbox");
    expect(document.querySelector('[data-testid="side-status"]')).toBeNull();
    await click(document.querySelector<HTMLElement>('[data-testid="manage-sides"]')!);
    expect(onManageSides).toHaveBeenCalledTimes(1);
  });

  it("choosing a ready WSL Side browses its folders and picks on that side; a remembered Side that is gone falls back to this machine", async () => {
    const first = await renderSides([S("local", "Windows"), S("wsl:Ubuntu", "WSL: Ubuntu"), S("wsl:Debian", "WSL: Debian", "off")]);
    expect(first.kinds().map((k) => collapse(k.textContent))).toEqual(["This machine (Hub)", "WSL"]);
    expect(first.input()!.value).toBe("C:\\Users\\me\\");
    await first.click(first.kind("WSL"));
    expect(first.target()!.textContent).toContain("Ubuntu");
    expect(first.input()!.value).toBe("/home/u/");
    await first.click(document.querySelector<HTMLElement>('[data-testid="open-folder"]')!);
    expect(first.onPick).toHaveBeenCalledWith("/home/u", "wsl:Ubuntu");
    expect(localStorage.getItem("agent-deck.side")).toBe("wsl:Ubuntu");
    root?.unmount();
    localStorage.setItem("agent-deck.side", "wsl:Gone");
    const second = await renderSides([S("local", "Linux"), S("wsl:Off", "WSL: Off", "off")]);
    expect(second.checked()).toEqual(["This machine (Hub)"]);
    expect(second.kinds().map((k) => collapse(k.textContent))).toEqual(["This machine (Hub)"]);
  });

  it("typed paths switch between ready Sides and this machine; a ready Docker Side opens the browser on it", async () => {
    const { input, checked, type } = await renderSides([S("local", "Windows"), S("wsl:Ubuntu", "WSL: Ubuntu")]);
    await type("/home/u/");
    expect(checked()).toEqual(["WSL"]);
    expect(input()!.value).toBe("/home/u/");
    await type("C:\\Users");
    expect(checked()).toEqual(["This machine (Hub)"]);
    root?.unmount();
    const d = await renderSides([S("local", "Linux"), S("docker:a", "Docker: a"), S("docker:b", "Docker: b")]);
    await d.click(d.kind("Docker"));
    expect(d.target()!.textContent).toContain("a");
    expect(d.input()!.value).toBe("/home/u/");
    await d.click(document.querySelector<HTMLElement>('[data-testid="open-folder"]')!);
    expect(d.onPick).toHaveBeenCalledWith("/home/u", "docker:a");
  });

  it("recent projects of Sides that are not available are hidden", async () => {
    const recent: RecentProject[] = [
      { cwd: "/wsl/proj", sessionCount: 2, lastActivity: Date.now() },
      { cwd: "/home/u/api", sessionCount: 1, lastActivity: Date.now() - 1000 },
    ];
    const { input } = await renderSides([S("local", "Linux"), S("wsl:Off", "WSL: Off", "off")], { recent, sideOf: (c: string) => (c.startsWith("/wsl") ? "wsl:Off" : "local") });
    const text = document.body.textContent ?? "";
    expect(text).toContain("api");
    expect(text).not.toContain("/wsl/proj");
    expect(input()).not.toBeNull();
  });
});

describe("New project and Clone repository", () => {
  const set = (el: HTMLInputElement, v: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const q = <T extends HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
  const mount = async (props: Record<string, unknown>) => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    root!.render(OpenProjectDialog, { open: true, onOpenChange: () => {}, list: list, onPick: async () => {}, ...props }); await settle();
  };

  it("clone: the name follows the URL until it is edited; progress and Cancel show while it runs, then the refusal is shown and the form is usable again", async () => {
    let progress!: (p: { line: string; percent?: number }) => void;
    let fail!: (e: Error) => void;
    const onClone = vi.fn((_a: unknown, onProgress: typeof progress) => new Promise<unknown>((_res, rej) => ((progress = onProgress), (fail = rej))));
    const onCancelClone = vi.fn(async () => {});
    await mount({ mode: "clone", onClone, onCancelClone });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Clone repository");
    await set(q<HTMLInputElement>("clone-url")!, "https://github.com/o/my-repo.git");
    expect(q<HTMLInputElement>("project-name")!.value).toBe("my-repo");
    await set(q<HTMLInputElement>("project-name")!, "mine");
    await set(q<HTMLInputElement>("clone-url")!, "https://github.com/o/other.git");
    expect(q<HTMLInputElement>("project-name")!.value).toBe("mine");
    q("project-submit")!.click(); await settle();
    expect(onClone.mock.calls[0]![0]).toMatchObject({ parent: "/home/u", url: "https://github.com/o/other.git", name: "mine" });
    await progress({ line: "Receiving objects:  42% (4/9)", percent: 42 }); await settle();
    expect(q("clone-progress")!.textContent).toContain("Receiving objects");
    expect(q("project-submit")).toBeNull();
    q("clone-cancel")!.click(); await settle();
    expect(onCancelClone).toHaveBeenCalledWith(expect.objectContaining({ parent: "/home/u", id: expect.any(String) }));
    await fail(Object.assign(new Error("Permission denied (publickey)."), { code: "auth_failed" })); await settle();
    expect(q("project-error")!.textContent).toBe("Permission denied (publickey).");
    expect(q("project-submit")).not.toBeNull();
  });

  
});
