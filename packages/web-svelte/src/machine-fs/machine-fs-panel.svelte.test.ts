// @module-tag user-visible
import type { FsDeleteResult, MachineEntry, MachineInfoResult, MachineListResult, MachineReadResult, SideInfo } from "@agent-deck/protocol";
import { createEditorStore } from "@web/editor-store.ts";
import { translate } from "@web/i18n.ts";
import { isPathInside } from "@web/machine-fs-model.ts";
import { editorKey } from "@web/pane-ref.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenExternal } from "@web/open-external-menu.ts";
import { click, q, render, settle, typeInto } from "@/git/dialogs-test-utils.svelte";
import { OpenExternalContext } from "@/lib/context.ts";
import { bumpMachineTerminalConnectionEpoch } from "@/home-terminal/machine-terminal-events.svelte.ts";
import { WithContext, act, constant, createRoot, h as hx } from "@/lib/test-root.svelte.ts";
// CodeMirror measures text on animation frames; jsdom has no Range geometry.
const rangeProto = Range.prototype as { getClientRects?: () => unknown; getBoundingClientRect?: () => unknown };
rangeProto.getClientRects ??= () => Object.assign([], { item: () => null });
rangeProto.getBoundingClientRect ??= () => new DOMRect();

import MachineFsPanel from "./machine-fs-panel.svelte";
import type { Client } from "./machine-fs.types";

type Req = { type: string; side?: string; path?: string | null; [k: string]: unknown };
type View = ReturnType<typeof render>;

let view: View | undefined;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  view?.unmount();
  view = undefined;
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
});

const en = (key: Parameters<typeof translate>[1], vars?: Parameters<typeof translate>[2]) => translate("en", key, vars);

/** Fake machine facts for one Side (ADR 0015). */
const machineInfo = (over: Partial<MachineInfoResult> = {}): MachineInfoResult => ({
  side: "local",
  platform: "linux",
  home: "/home/tester",
  roots: ["/home/tester"],
  wholeMachine: true,
  homeUsable: true,
  terminalUsable: true,
  syntheticRoots: false,
  ...over,
});

const dirEntry = (path: string, over: Partial<MachineEntry> = {}): MachineEntry => ({
  name: path.slice(path.lastIndexOf("/") + 1) || path,
  path,
  kind: "dir",
  expandable: true,
  ...over,
});

const fileEntry = (path: string, over: Partial<MachineEntry> = {}): MachineEntry => ({
  name: path.slice(path.lastIndexOf("/") + 1) || path,
  path,
  kind: "file",
  expandable: false,
  ...over,
});

/** A daemon that answers the machine.* protocol from in-memory listings and fails closed outside a Remote view. */
function serve(info: () => MachineInfoResult, listings: Record<string, MachineEntry[]>, over: (m: Req) => unknown = () => undefined) {
  return (m: Req): unknown => {
    const handled = over(m);
    if (handled !== undefined) return handled;
    const i = info();
    if (m.type === "machine.info") return i;
    if (m.type === "machine.list") {
      const path = (m.path ?? null) as string | null;
      if (path === null) {
        if (i.wholeMachine) return { path: "/", entries: listings["/"] ?? [] } satisfies MachineListResult;
        if (i.roots.length === 1) return { path: i.roots[0]!, entries: listings[i.roots[0]!] ?? [] } satisfies MachineListResult;
        return { path: null, entries: i.roots.map((r) => dirEntry(r, { name: r })) } satisfies MachineListResult;
      }
      if (!i.wholeMachine && !i.roots.some((r) => isPathInside(r, path))) {
        throw Object.assign(new Error(`outside the allowed folders: ${path}`), { code: "path_not_allowed" });
      }
      return { path, entries: listings[path] ?? [] } satisfies MachineListResult;
    }
    if (m.type === "machine.read") return { content: "", mtime: 1, writable: true } satisfies MachineReadResult;
    if (m.type === "machine.create") return { path: m.path };
    if (m.type === "machine.rename") return { path: `${String(m.dir)}/${String(m.name)}` };
    if (m.type === "machine.delete") return { files: 1, folders: 0 } satisfies FsDeleteResult;
    if (m.type === "machine.grep") return { files: [], matches: 0, ms: 1, includeIgnored: false, git: false };
    if (m.type === "machine.duplicate") return { path: `${String(m.path)} copy` };
    if (m.type === "machine.write") return { mtime: 2 };
    throw new Error(`unexpected request: ${m.type}`);
  };
}

function machineFake(handler: (m: Req) => unknown) {
  const calls: Req[] = [];
  const request = vi.fn(async (m: Req) => {
    calls.push(m);
    return await handler(m);
  });
  return { client: { request } as unknown as Client, request, calls };
}

const callsOf = (calls: Req[], type: string) => calls.filter((m) => m.type === type);

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const crumbs = () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="machine-fs-crumb"]')];
const crumbTexts = () => crumbs().map((c) => c.textContent!.trim());
const contentsRow = (path: string) => document.querySelector<HTMLElement>(`[data-testid="machine-fs-row"][data-path="${path}"]`);
const parentRow = (path: string) => document.querySelector<HTMLElement>(`[data-testid="machine-fs-parent-row"][data-path="${path}"]`);
const buttonNamed = (root: Element, label: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.getAttribute("aria-label") === label || b.textContent!.trim() === label);
const menuItem = (id: string) => document.querySelector<HTMLElement>(`[role="menuitem"][data-testid="${id}"]`);
const openRowMenu = async (row: Element) => {
  await act(async () => void row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
  await settle();
};

it("1. Host-local startup: Contents lists HOME, the left column lists its parent /home, breadcrumbs omit the / root layer, and every request carries the explicit side", async () => {
  const info = machineInfo({ side: "local", home: "/home/tester", roots: ["/srv"], wholeMachine: true, homeUsable: true });
  const listings = {
    "/": [dirEntry("/home"), dirEntry("/srv")],
    "/home": [dirEntry("/home/tester"), dirEntry("/home/other")],
    "/home/tester": [fileEntry("/home/tester/notes.txt"), dirEntry("/home/tester/projects")],
  };
  const { client, calls } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  // machine.info → machine.list(null) → machine.list(HOME) (right) → machine.list(/home) (left parent level):
  // the page starts browsing the HOME, not `/`.
  expect(calls.slice(0, 4)).toEqual([
    { type: "machine.info", side: "local" },
    { type: "machine.list", side: "local", path: null },
    { type: "machine.list", side: "local", path: "/home/tester" },
    { type: "machine.list", side: "local", path: "/home" },
  ]);
  for (const m of calls) expect(m.side, `${m.type} must carry the explicit side`).toBe("local");

  expect(crumbTexts()).toEqual(["home", "tester"]);
  expect([...q("machine-fs-parent")!.querySelectorAll("button")].some((b) => b.textContent!.trim() === "/")).toBe(false);
  expect(parentRow("/home/tester")).not.toBeNull();
  expect(parentRow("/home/other")).not.toBeNull();
  expect(parentRow("/home/tester")!.className).toContain("bg-muted");
  expect(parentRow("/home/tester")!.getAttribute("aria-current")).toBe("true");
  expect(q("machine-fs-contents")!.textContent).toContain("notes.txt");
});

it("2. Remote multi-root: synthetic Roots top level, root-bounded breadcrumbs/Up, and HOME disabled with its reason", async () => {
  const info = machineInfo({
    side: "ssh:box",
    home: "/home/tester",
    roots: ["/a", "/b"],
    wholeMachine: false,
    homeUsable: false,
    terminalUsable: false,
    reason: "home_outside_roots",
    syntheticRoots: true,
  });
  const listings = {
    "/a": [dirEntry("/a/sub")],
    "/a/sub": [fileEntry("/a/sub/deep.txt")],
    "/b": [],
  };
  const { client, calls } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "ssh:box", client, active: true });
  await settle();

  // The synthetic Roots list, not `/`: only the Side's allowlisted roots are listed.
  expect(calls).toEqual([
    { type: "machine.info", side: "ssh:box" },
    { type: "machine.list", side: "ssh:box", path: null },
  ]);
  // The Roots list itself is the right-hand contents list; it has no parent level on the left.
  expect(q("machine-fs-parent")!.querySelectorAll("[data-testid=machine-fs-parent-row]")).toHaveLength(0);
  expect([...document.querySelectorAll("[data-testid=machine-fs-row]")].map((r) => r.getAttribute("data-path"))).toEqual(["/a", "/b"]);

  // The Roots breadcrumb is the top boundary: it is the current crumb and cannot be clicked.
  expect(crumbTexts()).toEqual(["Roots"]);
  expect(crumbs()[0]!.disabled).toBe(true);

  // HOME is outside the allowlisted roots: the shortcut is disabled and states that exact reason.
  const home = q<HTMLButtonElement>("machine-fs-home")!;
  expect(home.disabled).toBe(true);
  expect(home.title).toBe(en("app.filesystem.err.home_outside_roots"));

  // Enter /a: the left column shows the synthetic Roots list (previous level), highlighting the current root.
  await click(contentsRow("/a")!.querySelector("button"));
  expect(calls).toContainEqual({ type: "machine.list", side: "ssh:box", path: "/a" });
  expect(crumbTexts()).toEqual(["a"]);
  expect([...document.querySelectorAll("[data-testid=machine-fs-parent-row]")].map((r) => r.getAttribute("data-path"))).toEqual(["/a", "/b"]);
  expect(parentRow("/a")!.getAttribute("aria-current")).toBe("true");

  await click(contentsRow("/a/sub")!.querySelector("button"));
  expect(crumbTexts()).toEqual(["a", "sub"]);
  expect(crumbs()[0]!.disabled).toBe(false);
  expect(parentRow("/a/sub")).not.toBeNull();
  expect(parentRow("/a/sub")!.getAttribute("aria-current")).toBe("true");

  // A crumb targets the root itself, never anything above it.
  await click(crumbs()[0]!);
  expect(crumbTexts()).toEqual(["a"]);
  expect(calls).toContainEqual({ type: "machine.list", side: "ssh:box", path: "/a" });

  // Up stops at the root: /a/sub → /a → the synthetic Roots list (never `/`).
  await click(contentsRow("/a/sub")!.querySelector("button"));
  await click(q("machine-fs-up"));
  expect(crumbTexts()).toEqual(["a"]);
  expect(parentRow("/a")).not.toBeNull();
  await click(q("machine-fs-up"));
  expect(crumbTexts()).toEqual(["Roots"]);
  expect(q("machine-fs-parent")!.querySelectorAll("[data-testid=machine-fs-parent-row]")).toHaveLength(0);
  expect(contentsRow("/a")).not.toBeNull();

  // Nothing above a root was ever listed: only the synthetic top (null) and paths inside the roots.
  for (const m of callsOf(calls, "machine.list")) expect([null, "/a", "/a/sub"], `${m.type} ${String(m.path)}`).toContain(m.path);
});

it("2a. Remote single root: split breadcrumbs, non-navigable ancestors above the root, and a root row in the left column", async () => {
  const info = machineInfo({
    side: "ssh:home",
    home: "/home/sakura",
    roots: ["/home/sakura"],
    wholeMachine: false,
    homeUsable: true,
    terminalUsable: true,
    syntheticRoots: false,
  });
  const listings = {
    "/home/sakura": [dirEntry("/home/sakura/code")],
    "/home/sakura/code": [fileEntry("/home/sakura/code/app.ts")],
  };
  const { client, calls } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "ssh:home", client, active: true });
  await settle();

  // The root opens directly (no request for /home outside the allowed roots).
  expect(calls).toEqual([
    { type: "machine.info", side: "ssh:home" },
    { type: "machine.list", side: "ssh:home", path: null },
  ]);
  // The full path is split like a Host-local browser (`home / sakura`); `home` is display-only.
  expect(crumbTexts()).toEqual(["home", "sakura"]);
  expect(crumbs()[0]!.disabled).toBe(true);
  expect(crumbs()[1]!.disabled).toBe(true);
  await click(crumbs()[0]!);
  expect(calls.some((m) => m.type === "machine.list" && m.path === "/home")).toBe(false);

  // The left column is not empty: it shows the root row highlighted, just like the Host-local parent column.
  expect(parentRow("/home/sakura")).not.toBeNull();
  expect(parentRow("/home/sakura")!.textContent).toContain("sakura");
  expect(parentRow("/home/sakura")!.getAttribute("aria-current")).toBe("true");
  expect(contentsRow("/home/sakura/code")).not.toBeNull();

  // Deeper navigation keeps the same breadcrumb shape; root crumb is now clickable to return to the root.
  await click(contentsRow("/home/sakura/code")!.querySelector("button"));
  expect(crumbTexts()).toEqual(["home", "sakura", "code"]);
  expect(crumbs()[0]!.disabled).toBe(true);
  expect(crumbs()[1]!.disabled).toBe(false);
  expect(parentRow("/home/sakura/code")!.getAttribute("aria-current")).toBe("true");
  await click(crumbs()[1]!);
  expect(crumbTexts()).toEqual(["home", "sakura"]);
  expect(calls.some((m) => m.type === "machine.list" && m.path === "/home")).toBe(false);
});

it("3. Parent-list errors stay in the left column and Retry recovers without hiding Contents", async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings = {
    "/": [dirEntry("/home")],
    "/home": [dirEntry("/home/tester"), dirEntry("/home/other")],
    "/home/tester": [dirEntry("/home/tester/locked")],
    "/home/tester/locked": [fileEntry("/home/tester/locked/ok.txt")],
  };
  let attempts = 0;
  const over = (m: Req) => {
    if (m.type === "machine.list" && m.path === "/home" && attempts++ === 0) {
      throw Object.assign(new Error("not allowed"), { code: "path_not_allowed" });
    }
    return undefined;
  };
  const { client, calls } = machineFake(serve(() => info, listings, over));
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  expect(calls.filter((m) => m.type === "machine.list" && m.path === "/home")).toHaveLength(1);
  expect(q("machine-fs-unavailable")).toBeNull();
  expect(q("machine-fs-parent")!.textContent).toContain(en("app.filesystem.err.path_not_allowed"));
  expect(q("machine-fs-parent")!.textContent).toContain(en("files.retry"));
  // The right-hand Contents list still loads from the same folder.
  expect(contentsRow("/home/tester/locked")).not.toBeNull();

  // Retry re-requests the failed parent directory and renders its rows when it works.
  await click(buttonNamed(q("machine-fs-parent")!, en("files.retry")));
  await settle();
  expect(calls.filter((m) => m.type === "machine.list" && m.path === "/home")).toHaveLength(2);
  expect(parentRow("/home/tester")).not.toBeNull();
  expect(parentRow("/home/tester")!.getAttribute("aria-current")).toBe("true");
  expect(buttonNamed(q("machine-fs-parent")!, en("files.retry"))).toBeUndefined();
});

it("3a. Contents errors stay in the right column while the parent list stays shown", async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings = {
    "/": [dirEntry("/home")],
    "/home": [dirEntry("/home/tester")],
    "/home/tester": [fileEntry("/home/tester/notes.txt")],
  };
  const over = (m: Req) => {
    if (m.type === "machine.list" && m.path === "/home/tester") {
      throw Object.assign(new Error("not allowed"), { code: "path_not_allowed" });
    }
    return undefined;
  };
  const { client } = machineFake(serve(() => info, listings, over));
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  expect(parentRow("/home/tester")).not.toBeNull();
  expect(parentRow("/home/tester")!.getAttribute("aria-current")).toBe("true");
  expect(q("machine-fs-contents")!.textContent).toContain(en("app.filesystem.err.path_not_allowed"));
  expect(q("machine-fs-unavailable")).toBeNull();
});

it("3b. The left column lists the parent folder's entries and keeps symlink targets in the tooltip", async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const link = dirEntry("/home/aws", { kind: "link", expandable: false, target: "/mnt/c/Users/me/.aws" });
  const listings = {
    "/": [dirEntry("/home")],
    "/home": [dirEntry("/home/tester"), dirEntry("/home/other"), link],
    "/home/tester": [fileEntry("/home/tester/notes.txt")],
  };
  const { client } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  // At HOME (/home/tester) the left column lists /home: no `/` row and no tree root above it.
  expect([...q("machine-fs-parent")!.querySelectorAll("button")].some((b) => b.textContent!.trim() === "/")).toBe(false);
  expect(parentRow("/home/tester")).not.toBeNull();
  expect(parentRow("/home")).toBeNull();

  const row = parentRow("/home/aws")!;
  expect(row).not.toBeNull();
  expect(row.textContent).toContain("aws");
  expect(row.textContent).not.toContain("Target:");
  expect(row.textContent).not.toContain("/mnt/c/Users/me/.aws");
  expect(row.querySelector("button")!.getAttribute("title")).toContain("/mnt/c/Users/me/.aws");
});

it("3c. Contents list gives folders a folder icon, not a file icon chosen from their name", async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings = {
    "/": [dirEntry("/home")],
    "/home/tester": [dirEntry("/home/tester/go"), dirEntry("/home/tester/java"), fileEntry("/home/tester/main.go")],
  };
  const { client } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  for (const p of ["/home/tester/go", "/home/tester/java"]) expect(contentsRow(p)!.querySelector("use")).toBeNull();
  expect(contentsRow("/home/tester/main.go")!.querySelector("use")).not.toBeNull();
});

it("3d. Parent list hides mount, read-only and protected badges while Contents shows them", async () => {
  const info = machineInfo({ home: "/boot", roots: ["/boot"], wholeMachine: true, homeUsable: true });
  const listings = {
    "/": [dirEntry("/boot", { mount: true, readOnly: true }), dirEntry("/home")],
    "/boot": [fileEntry("/boot/vmlinuz")],
  };
  const { client } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  const row = parentRow("/boot")!;
  expect(row).not.toBeNull();
  for (const label of [en("app.filesystem.mount"), en("files.readOnly"), en("app.filesystem.protected")]) expect(row.textContent).not.toContain(label);

  await click(q("machine-fs-up"));
  const crow = contentsRow("/boot")!;
  expect(crow).not.toBeNull();
  for (const label of [en("app.filesystem.mount"), en("files.readOnly"), en("app.filesystem.protected")]) expect(crow.textContent).toContain(label);
});

it("3f. Contents rows show right-aligned size and keep modified time in the tooltip without inline action buttons", async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const mtime = Date.UTC(2027, 0, 1, 12, 34);
  const d = new Date(mtime);
  const p = (n: number) => String(n).padStart(2, "0");
  const expectedTime = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  const listings = {
    "/": [dirEntry("/home")],
    "/home": [dirEntry("/home/tester")],
    "/home/tester": [
      fileEntry("/home/tester/notes.txt", { size: 2048, mtime }),
      dirEntry("/home/tester/sub", { size: 4096, mtime }),
      dirEntry("/home/tester/link", { kind: "link", expandable: false, target: "/home/tester/notes.txt", mtime }),
    ],
  };
  const { client } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  const file = contentsRow("/home/tester/notes.txt")!;
  expect(file.querySelector('[data-testid="machine-fs-row-size"]')!.textContent).toBe("2 KB");
  expect(file.querySelector('[data-testid="machine-fs-row-mtime"]'), "no visible date column").toBeNull();
  expect(file.querySelector("button")!.getAttribute("title")).toContain(`Modified ${expectedTime}`);
  expect(file.querySelectorAll("button").length, "only the name button").toBe(1);

  const dir = contentsRow("/home/tester/sub")!;
  expect(dir.querySelector('[data-testid="machine-fs-row-size"]')!.textContent).toBe("");
  expect(dir.querySelector("button")!.getAttribute("title")).toContain(`Modified ${expectedTime}`);

  const link = contentsRow("/home/tester/link")!;
  const title = link.querySelector("button")!.getAttribute("title")!;
  expect(title).toContain("/home/tester/notes.txt");
  expect(title).toContain(`Modified ${expectedTime}`);
  expect(link.querySelector('[data-testid="machine-fs-row-size"]')!.textContent).toBe("");
});

it("3e. The parent list filter narrows the parent folder's entries by name", async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings = {
    "/": [dirEntry("/home"), dirEntry("/srv")],
    "/home": [dirEntry("/home/tester"), dirEntry("/home/other")],
    "/home/tester": [fileEntry("/home/tester/notes.txt")],
  };
  const { client } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  const input = q<HTMLInputElement>("machine-fs-parent-filter")!;
  expect(input).not.toBeNull();
  expect(input.placeholder).toBe(en("files.filter"));
  expect(input.parentElement!.querySelector("svg")).not.toBeNull();

  expect(parentRow("/home/tester")).not.toBeNull();
  await typeInto(input, "tester");
  expect([...document.querySelectorAll("[data-testid=machine-fs-parent-row]")].map((r) => r.getAttribute("data-path"))).toEqual(["/home/tester"]);

  await typeInto(input, "nope");
  expect(document.querySelectorAll("[data-testid=machine-fs-parent-row]").length).toBe(0);
  expect(q("machine-fs-parent-no-match")).not.toBeNull();

  await typeInto(input, "");
  expect(parentRow("/home/tester")).not.toBeNull();
  expect(parentRow("/home/other")).not.toBeNull();
});

it("3f. Navigating in Contents shows the new current folder in the parent list, highlighted and scrolled into view", async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings = {
    "/": [dirEntry("/home"), dirEntry("/srv")],
    "/home": [dirEntry("/home/tester"), dirEntry("/home/other")],
    "/home/tester": [dirEntry("/home/tester/code")],
    "/home/tester/code": [dirEntry("/home/tester/code/project"), dirEntry("/home/tester/code/other")],
    "/home/tester/code/project": [fileEntry("/home/tester/code/project/readme.md")],
  };
  const { client } = machineFake(serve(() => info, listings));
  const scrollIntoView = vi.fn();
  const originalScroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = scrollIntoView;
  try {
    view = render(MachineFsPanel, { side: "local", client, active: true });
    await settle();

    // HOME (/home/tester) is in the parent list /home and highlighted.
    expect(parentRow("/home/tester")).not.toBeNull();
    expect(parentRow("/home/tester")!.getAttribute("aria-current")).toBe("true");
    scrollIntoView.mockClear();

    // Enter code from Contents: the left column switches to /home/tester and highlights code.
    await click(contentsRow("/home/tester/code")!.querySelector("button"));
    await settle();
    expect(parentRow("/home/tester/code")).not.toBeNull();
    expect(parentRow("/home/tester/code")!.className).toContain("bg-muted");
    expect(parentRow("/home/tester/code")!.getAttribute("aria-current")).toBe("true");
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });

    // Enter project: the left column switches to /home/tester/code and highlights project.
    scrollIntoView.mockClear();
    await click(contentsRow("/home/tester/code/project")!.querySelector("button"));
    await settle();
    expect(parentRow("/home/tester/code/project")).not.toBeNull();
    expect(parentRow("/home/tester/code/project")!.className).toContain("bg-muted");
    expect(parentRow("/home/tester/code/project")!.getAttribute("aria-current")).toBe("true");
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  } finally {
    HTMLElement.prototype.scrollIntoView = originalScroll;
  }
});

it("4. Search: disabled at / with its reason, enabled in a subdirectory, and machine.grep runs with cwd = current directory", async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings = {
    "/": [dirEntry("/home")],
    "/home/tester": [dirEntry("/home/tester/sub")],
    "/home": [dirEntry("/home/projects")],
  };
  const { client, calls } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  // HOME is a subdirectory: search is enabled.
  const toggle = () => q<HTMLButtonElement>("machine-fs-search-toggle")!;
  expect(toggle().disabled).toBe(false);
  expect(toggle().title).toBe(en("app.filesystem.searchToggle"));

  // Navigate up to `/`: search is disabled with the reason.
  await click(q("machine-fs-up"));
  await click(q("machine-fs-up"));
  expect(crumbTexts()).toEqual(["/"]);
  expect(toggle().disabled).toBe(true);
  expect(toggle().title).toBe(en("app.filesystem.searchDisabledRoot"));
  expect(q("machine-fs-search")).toBeNull();

  // Enter /home: search is enabled again, opens machine-fs-search, and greps the current directory.
  await click(contentsRow("/home")!.querySelector("button"));
  expect(crumbTexts()).toEqual(["home"]);
  expect(toggle().disabled).toBe(false);

  await click(toggle());
  expect(q("machine-fs-search")).not.toBeNull();
  await typeInto(q<HTMLInputElement>("machine-fs-search-input"), "needle");
  await vi.waitFor(() => expect(callsOf(calls, "machine.grep")).toHaveLength(1), { timeout: 3000 });
  expect(callsOf(calls, "machine.grep")[0]).toEqual({ type: "machine.grep", side: "local", cwd: "/home", query: "needle", regex: false });
});

it("5a. File open: clicking a file in the contents list reads it with side/path and mounts the editor", async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings = {
    "/": [dirEntry("/home")],
    "/home/tester": [fileEntry("/home/tester/a.ts")],
  };
  const { client, calls } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  await click(contentsRow("/home/tester/a.ts")!.querySelector("button"));
  expect(calls).toContainEqual({ type: "machine.read", side: "local", path: "/home/tester/a.ts" });
  expect(q("file-path-header")).not.toBeNull();
  expect(q("code-editor")).not.toBeNull();
  expect(document.querySelectorAll("[data-testid=machine-fs-tab]")).toHaveLength(1);
  // No "Open in tab" entry or standalone file tab button exists any more.
  expect(q("machine-fs-editor-open-tab")).toBeNull();
  expect(q("machine-fs-open-tab")).toBeNull();
});

it("5b. The editor tab strip lists all open tabs of this Side, not another Side's", async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings = {
    "/": [dirEntry("/home")],
    "/home/tester": [fileEntry("/home/tester/a.ts"), fileEntry("/home/tester/b.ts"), fileEntry("/home/tester/other.ts")],
  };
  const { client } = machineFake(serve(() => info, listings));
  const store = createEditorStore(() => client);
  await store.open("/home/tester/a.ts", { cwd: "/home/tester", side: "local", transport: "machine", preview: false });
  await store.open("/home/tester/b.ts", { cwd: "/home/tester", side: "local", transport: "machine", preview: false });
  await store.open("/home/tester/other.ts", { cwd: "/home/tester", side: "ssh:box", transport: "machine", preview: false });

  view = render(MachineFsPanel, { side: "local", client, active: true, editors: store });
  await settle();

  const tabs = [...document.querySelectorAll<HTMLElement>("[data-testid=machine-fs-tab]")].map((t) => t.textContent!.trim());
  expect(tabs).toEqual(["a.ts", "b.ts"]);
  expect(tabs.join(" ")).not.toContain("other.ts");
  // The editor still shows a tab of this Side although another Side's tab was opened last.
  expect(q("code-editor")).not.toBeNull();
});

it("6. The in-page editor keeps the roots-outside read-only rule and edits inside the allowlisted roots without any standalone file tab", async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/srv"], wholeMachine: true, homeUsable: true });
  const listings = {
    "/": [dirEntry("/home"), dirEntry("/srv")],
    "/home/tester": [fileEntry("/home/tester/note.txt")],
    "/srv": [fileEntry("/srv/app.ts")],
  };
  const { client, calls } = machineFake(serve(() => info, listings));
  const store = createEditorStore(() => client);
  view = render(MachineFsPanel, { side: "local", client, active: true, editors: store });
  await settle();

  // HOME is outside the Side's allowlisted roots: the editor is read-only (no Save) and keeps the file path.
  await click(contentsRow("/home/tester/note.txt")!.querySelector("button"));
  expect(calls).toContainEqual({ type: "machine.read", side: "local", path: "/home/tester/note.txt" });
  expect(q("machine-fs-editor-open-tab")).toBeNull();
  expect(q("machine-fs-open-tab")).toBeNull();
  expect(q("editor-read-only")?.textContent).toBe("Read-only");
  expect(q("editor-save")).toBeNull();
  store.update(editorKey("local", "/home/tester/note.txt"), (t) => ({ ...t, draft: "changed" }));
  await settle();
  expect(calls.some((m) => m.type === "machine.write")).toBe(false);
  // Close the read-only tab to return to the Contents list.
  store.discard([editorKey("local", "/home/tester/note.txt")]);
  await settle();

  // Inside a root the same in-page editor edits and saves with machine.* and the explicit side.
  await click(q("machine-fs-up"));
  await click(q("machine-fs-up"));
  await click(contentsRow("/srv")!.querySelector("button"));
  await click(contentsRow("/srv/app.ts")!.querySelector("button"));
  await settle();
  expect(q("editor-read-only")).toBeNull();
  expect(q<HTMLButtonElement>("editor-save")!.disabled).toBe(true);
  store.update(editorKey("local", "/srv/app.ts"), (t) => ({ ...t, draft: "export const app = 2;" }));
  await settle();
  expect(q<HTMLButtonElement>("editor-save")!.disabled).toBe(false);
  await click(q("editor-save"));
  await vi.waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ type: "machine.write", side: "local", path: "/srv/app.ts", content: "export const app = 2;" })), { timeout: 3000 });
});

it("6a. openPath locates and opens the file in the in-page editor (agent-deck open <file>, path dialog) and shows the Side's editor tabs", async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings = {
    "/": [dirEntry("/home")],
    "/home": [dirEntry("/home/tester")],
    "/home/tester": [dirEntry("/home/tester/proj")],
    "/home/tester/proj": [fileEntry("/home/tester/proj/a.ts")],
  };
  const { client, calls } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "local", client, active: true, openPath: "/home/tester/proj/a.ts" });
  await settle();
  await vi.waitFor(() => expect(document.querySelectorAll("[data-testid=machine-fs-tab]")).toHaveLength(1), { timeout: 3000 });
  expect(calls).toContainEqual({ type: "machine.read", side: "local", path: "/home/tester/proj/a.ts" });
  expect(q("code-editor")).not.toBeNull();
  expect(crumbTexts()).toEqual(["home", "tester", "proj"]);
  expect(q("machine-fs-open-tab")).toBeNull();
  expect(q("machine-fs-editor-open-tab")).toBeNull();
});

it.each([
  ["folder", "/home/tester/proj", "files.openPath.isFolder"],
  ["missing", "/home/tester/nope.ts", "files.openPath.notFound"],
] as const)("6b. openPath for a %s shows an error, creates no editor tab and stays put", async (_, target, key) => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings = {
    "/": [dirEntry("/home")],
    "/home": [dirEntry("/home/tester")],
    "/home/tester": [dirEntry("/home/tester/proj"), fileEntry("/home/tester/a.ts")],
  };
  const { client, calls } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "local", client, active: true, openPath: target });
  await settle();
  await vi.waitFor(() => expect(q("machine-fs-action-error")).not.toBeNull(), { timeout: 3000 });
  expect.soft(q("machine-fs-action-error")!.textContent, "error message").toBe(en(key, { path: target }));
  expect.soft(crumbTexts(), "stays at the starting folder").toEqual(["home", "tester"]);
  expect.soft(document.querySelectorAll("[data-testid=machine-fs-tab]"), "no editor tab").toHaveLength(0);
  expect.soft(calls.some((m) => m.type === "machine.read" && m.path === target), "target was never read").toBe(false);
});

it("7. Mutations: New file/folder → machine.create, Rename → machine.rename, Delete → dry-run then confirm", async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings = {
    "/": [dirEntry("/home")],
    "/home/tester": [fileEntry("/home/tester/a.txt"), dirEntry("/home/tester/sub")],
  };
  const { client, calls } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  // New file
  await click(q("machine-fs-new-file"));
  expect(q("machine-fs-name-dialog")).not.toBeNull();
  await typeInto(q<HTMLInputElement>("machine-fs-name-input"), "new.txt");
  await click(q("machine-fs-name-confirm"));
  expect(callsOf(calls, "machine.create")[0]).toEqual({ type: "machine.create", side: "local", path: "/home/tester/new.txt", dir: false });

  // New folder
  await click(q("machine-fs-new-folder"));
  await typeInto(q<HTMLInputElement>("machine-fs-name-input"), "newdir");
  await click(q("machine-fs-name-confirm"));
  expect(callsOf(calls, "machine.create")[1]).toEqual({ type: "machine.create", side: "local", path: "/home/tester/newdir", dir: true });

  // File actions are in the context menu, not inline buttons in the row.
  const fileRow = contentsRow("/home/tester/a.txt")!;
  expect(fileRow.querySelector('[data-testid="machine-fs-copy-clip"]'), "no inline copy button").toBeNull();
  expect(buttonNamed(fileRow, en("files.menu.rename")), "no inline rename button").toBeUndefined();
  await openRowMenu(fileRow);
  expect(menuItem("machine-fs-duplicate"), "Duplicate").not.toBeNull();
  expect(menuItem("machine-fs-copy-clip"), "Copy").not.toBeNull();
  expect(menuItem("machine-fs-cut-clip"), "Cut").not.toBeNull();
  expect(menuItem("machine-fs-copy-dest"), "Copy destination").not.toBeNull();
  expect(menuItem("machine-fs-move-dest"), "Move destination").not.toBeNull();

  // Rename
  await click(menuItem("machine-fs-rename")!);
  expect(q<HTMLInputElement>("machine-fs-name-input")!.value).toBe("a.txt");
  await typeInto(q<HTMLInputElement>("machine-fs-name-input"), "b.txt");
  await click(q("machine-fs-name-confirm"));
  expect(callsOf(calls, "machine.rename")[0]).toEqual({ type: "machine.rename", side: "local", path: "/home/tester/a.txt", name: "b.txt", dir: "/home/tester" });

  // Delete: dry run first, then the shared confirmation dialog, then the real delete.
  await openRowMenu(contentsRow("/home/tester/a.txt")!);
  await click(menuItem("machine-fs-delete")!);
  expect(callsOf(calls, "machine.delete")[0]).toEqual({ type: "machine.delete", side: "local", path: "/home/tester/a.txt", dryRun: true });
  const dialog = q("machine-fs-delete-dialog")!;
  expect(dialog).not.toBeNull();
  expect(dialog.textContent).toContain("deleted for good");
  expect(callsOf(calls, "machine.delete")).toHaveLength(1);

  await click(q("machine-fs-delete-confirm"));
  expect(callsOf(calls, "machine.delete")).toHaveLength(2);
  expect(callsOf(calls, "machine.delete")[1]).toEqual({ type: "machine.delete", side: "local", path: "/home/tester/a.txt" });
});

it("8a. Trust loss fails closed: refresh keeps the current path, denies with a banner, and retry re-requests machine.info", async () => {
  const hostLocal = machineInfo({ home: "/home/tester", roots: ["/srv"], wholeMachine: true, homeUsable: true });
  const remote = machineInfo({
    home: "/home/tester",
    roots: ["/srv"],
    wholeMachine: false,
    homeUsable: false,
    terminalUsable: false,
    reason: "home_outside_roots",
    syntheticRoots: false,
  });
  let info = hostLocal;
  const listings = {
    "/": [dirEntry("/home"), dirEntry("/srv")],
    "/home/tester": [dirEntry("/home/tester/sub")],
    "/home/tester/sub": [fileEntry("/home/tester/sub/deep.txt")],
    "/srv": [],
  };
  const { client, calls } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  // Browse into /home/tester/sub while Host-local.
  await click(contentsRow("/home/tester/sub")!.querySelector("button"));
  expect(crumbTexts()).toEqual(["home", "tester", "sub"]);

  // The browser loses whole-machine trust: the Side is now Remote with roots ["/srv"].
  info = remote;
  const before = calls.length;
  await click(q("machine-fs-refresh"));
  const after = calls.slice(before);

  // No silent redirect to HOME or a root: the retained path itself is re-validated/requested.
  expect(after[0]).toEqual({ type: "machine.info", side: "local" });
  expect(after).toContainEqual({ type: "machine.list", side: "local", path: "/home/tester/sub" });
  expect(after).not.toContainEqual({ type: "machine.list", side: "local", path: "/home/tester" });
  expect(after).not.toContainEqual({ type: "machine.list", side: "local", path: "/srv" });

  // The retained path stays visible as the current location: the breadcrumb is not re-anchored under the
  // surviving root /srv (e.g. ["/srv", "e", "tester", "sub"]).
  expect(crumbTexts(), "denied breadcrumbs must describe the retained path /home/tester/sub, not the surviving root /srv").not.toContain("/srv");

  // A denied banner with Retry is shown.
  const banner = q("machine-fs-denied")!;
  expect(banner).not.toBeNull();
  expect(banner.getAttribute("role")).toBe("alert");
  expect(banner.textContent).toMatch(/outside the allowed folders|Whole-machine access was lost/);
  expect(q("machine-fs-denied-retry")).not.toBeNull();

  // Trust returns; Retry re-requests machine.info and resumes the retained path.
  info = hostLocal;
  const infosBefore = callsOf(calls, "machine.info").length;
  await click(q("machine-fs-denied-retry"));
  expect(callsOf(calls, "machine.info").length).toBe(infosBefore + 1);
  expect(q("machine-fs-denied")).toBeNull();
  expect(crumbTexts()).toEqual(["home", "tester", "sub"]);
  expect(q("machine-fs-contents")!.textContent).toContain("deep.txt");
});

it("8b. Roots shrink on reactivation fails closed: the retained Remote path is kept and denied, not rewritten to a root", async () => {
  const multi = machineInfo({
    side: "ssh:box",
    home: "/home/tester",
    roots: ["/a", "/b"],
    wholeMachine: false,
    homeUsable: false,
    terminalUsable: false,
    reason: "home_outside_roots",
    syntheticRoots: true,
  });
  const shrunk = machineInfo({
    side: "ssh:box",
    home: "/home/tester",
    roots: ["/other"],
    wholeMachine: false,
    homeUsable: false,
    terminalUsable: false,
    reason: "home_outside_roots",
    syntheticRoots: false,
  });
  let info = multi;
  const listings = {
    "/a": [dirEntry("/a/sub")],
    "/a/sub": [fileEntry("/a/sub/x.txt")],
    "/b": [],
    "/other": [fileEntry("/other/y.txt")],
  };
  const { client, calls } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "ssh:box", client, active: true });
  await settle();

  await click(contentsRow("/a")!.querySelector("button"));
  await click(contentsRow("/a/sub")!.querySelector("button"));
  expect(crumbTexts()).toEqual(["a", "sub"]);

  // Leave the page, shrink the Side's roots, and reactivate: the retained path is outside the new view.
  view.props.active = false;
  await settle();
  info = shrunk;
  const before = calls.length;
  view.props.active = true;
  await settle();
  const after = calls.slice(before);

  expect(after[0]).toEqual({ type: "machine.info", side: "ssh:box" });
  expect(after).toContainEqual({ type: "machine.list", side: "ssh:box", path: "/a/sub" });
  expect(after).not.toContainEqual({ type: "machine.list", side: "ssh:box", path: "/other" });
  expect(after).not.toContainEqual({ type: "machine.list", side: "ssh:box", path: "/a" });
  // The retained path stays the current location: the breadcrumb must not silently become the surviving root /other.
  expect(crumbTexts(), "denied breadcrumbs must keep /a/sub, not the surviving root /other").not.toContain("/other");
  expect(q("machine-fs-denied")).not.toBeNull();

  // Retry re-requests machine.info; the path is still /a/sub, never rewritten to the surviving root.
  const infosBefore = callsOf(calls, "machine.info").length;
  await click(q("machine-fs-denied-retry"));
  expect(callsOf(calls, "machine.info").length).toBe(infosBefore + 1);
  expect(calls).toContainEqual({ type: "machine.list", side: "ssh:box", path: "/a/sub" });
  expect(calls).not.toContainEqual({ type: "machine.list", side: "ssh:box", path: "/other" });
  expect(q("machine-fs-denied")).not.toBeNull();
});

it("9. renders no per-region Side selector or static Side label; the page header owns Side selection", async () => {
  const info = machineInfo({ side: "local", home: "/home/tester", roots: ["/home/tester"] });
  const sides: SideInfo[] = [
    { id: "local", label: "Local", state: "ready" },
    { id: "ssh:box", label: "SSH box", state: "ready" },
  ];
  const { client, calls } = machineFake(serve(() => info, { "/": [dirEntry("/home")], "/home/tester": [] }));
  view = render(MachineFsPanel, { side: "local", client, active: true, sides, sideLabel: "Local" });
  await settle();

  expect(q("machine-fs-side-select")).toBeNull();
  expect(q("machine-fs-side")).toBeNull();
  expect(q("machine-fs")!.getAttribute("data-side")).toBe("local");
  expect(calls.every((m) => m.side === "local")).toBe(true);
});

it("10. context menu opens a Filesystem entry in an app on the explicit Side: an SSH Side shows only VS Code / Cursor", async () => {
  const info = machineInfo({ side: "ssh:box", home: "/home/tester", roots: ["/srv"], wholeMachine: true, homeUsable: true, terminalUsable: true });
  const listings = { "/": [dirEntry("/home"), dirEntry("/srv")], "/home": [dirEntry("/home/tester"), fileEntry("/home/notes.txt")], "/home/tester": [fileEntry("/home/tester/notes.txt")] };
  const { client } = machineFake(serve(() => info, listings));
  const run = vi.fn();
  const runOnSide = vi.fn();
  const ext: OpenExternal = {
    editors: [{ id: "code", label: "VS Code" }, { id: "cursor", label: "Cursor" }, { id: "idea", label: "IntelliJ IDEA" }, { id: "custom", label: "My Editor" }],
    canOpen: () => true,
    isLocal: () => false,
    isRemote: () => true,
    run,
    runOnSide,
  };
  const el = document.body.appendChild(document.createElement("div"));
  const root = createRoot(el);
  await act(async () => root.render(WithContext, { setup: () => OpenExternalContext.set(constant(ext)), child: hx(MachineFsPanel, { side: "ssh:box", client, active: true }) }));
  await settle();
  const row = el.querySelector<HTMLElement>('[data-testid="machine-fs-row"][data-path="/home/tester/notes.txt"]')!;
  expect(row).not.toBeNull();
  await act(async () => void row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
  await settle();
  const menu = document.querySelector<HTMLElement>('[data-testid="machine-fs-row-menu"]')!;
  expect(menu.className).toContain("bg-popover");
  expect(menu.className).toContain("border");
  const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(items.map((i) => i.dataset.testid)).toEqual([
    "machine-fs-open-app-ext-menu-code",
    "machine-fs-open-app-ext-menu-cursor",
    "machine-fs-duplicate",
    "machine-fs-copy-clip",
    "machine-fs-cut-clip",
    "machine-fs-copy-dest",
    "machine-fs-move-dest",
    "machine-fs-rename",
    "machine-fs-delete",
  ]);
  expect(items[0]!.className).toContain("h-8");
  items[0]!.click();
  await settle();
  await vi.waitFor(() => expect(document.querySelector('[data-testid="machine-fs-row-menu"]')).toBeNull());
  expect(runOnSide).toHaveBeenCalledWith("ssh:box", "/home/tester/notes.txt", "code", { isDir: false });
  expect(run).not.toHaveBeenCalled();

  // The parent list row's menu uses the same popup styling.
  const parentFile = parentRow("/home/notes.txt")!;
  expect(parentFile).not.toBeNull();
  await act(async () => void parentFile.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
  await settle();
  const parentMenu = document.querySelector<HTMLElement>('[data-testid="machine-fs-open-app-menu"]')!;
  expect(parentMenu.className).toContain("bg-popover");
  expect(parentMenu.className).toContain("border");
  const parentItems = [...parentMenu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(parentItems.map((i) => i.dataset.testid)).toEqual(["machine-fs-open-app-ext-menu-code", "machine-fs-open-app-ext-menu-cursor"]);
  expect(parentItems[0]!.className).toContain("h-8");
  root.unmount();
});

it("11. Narrow screens keep only the right-hand Contents list and directory actions, without the parent column", async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings = {
    "/": [dirEntry("/home")],
    "/home": [dirEntry("/home/tester")],
    "/home/tester": [fileEntry("/home/tester/notes.txt")],
  };
  const { client } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  // The two columns stack below md; the left column shrinks to the directory actions instead of a fixed 16rem column.
  const columns = q("machine-fs-columns")!.className.split(/\s+/);
  expect(columns).toContain("flex-col");
  expect(columns).toContain("md:flex-row");
  const left = q("machine-fs-left")!.className.split(/\s+/);
  expect(left).toContain("md:w-64");
  expect(left).not.toContain("w-64");

  // The parent list column is hidden below md and shown beside the Contents list from md up.
  const parentColumn = q("machine-fs-parent-column")!.className.split(/\s+/);
  expect(parentColumn).toContain("hidden");
  expect(parentColumn).toContain("md:flex");
  expect(q("machine-fs-contents")!.textContent).toContain("notes.txt");

  // Directory actions stay visible above the right-hand list on narrow screens.
  for (const id of ["machine-fs-new-file", "machine-fs-new-folder", "machine-fs-upload", "machine-fs-paste"]) {
    const button = q(id)!;
    expect(button, id).not.toBeNull();
    expect(button.className, id).not.toContain("hidden");
  }
});

it("12. keepLocation refresh keeps the Contents list DOM and scroll position in place while entries update", { tags: ["regression"] }, async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings: Record<string, MachineEntry[]> = {
    "/": [dirEntry("/home")],
    "/home": [dirEntry("/home/tester")],
    "/home/tester": [fileEntry("/home/tester/notes.txt"), dirEntry("/home/tester/projects")],
  };
  const infoGate = deferred<void>();
  let holdInfo = false;
  let infoStarted!: () => void;
  const infoHit = new Promise<void>((r) => (infoStarted = r));
  const listGate = deferred<void>();
  let holdCurrentList = false;
  let listStarted!: () => void;
  const listHit = new Promise<void>((r) => (listStarted = r));
  const { client, calls } = machineFake(
    serve(
      () => info,
      listings,
      (m) => {
        if (m.type === "machine.info" && holdInfo) {
          infoStarted();
          return infoGate.promise.then(() => info);
        }
        if (m.type === "machine.list" && m.path === "/home/tester" && holdCurrentList) {
          listStarted();
          return listGate.promise.then(() => ({ path: "/home/tester", entries: listings["/home/tester"] ?? [] }) satisfies MachineListResult);
        }
        return undefined;
      },
    ),
  );
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  const contents = q("machine-fs-contents")!;
  const row = contentsRow("/home/tester/notes.txt")!;
  expect(row).not.toBeNull();
  contents.scrollTop = 120;

  holdInfo = true;
  await click(q("machine-fs-refresh"));
  await infoHit;

  // While the refresh is in flight the ready page stays mounted: no full-page loading placeholder and the same nodes.
  expect(q("machine-fs-loading")).toBeNull();
  expect(q("machine-fs-contents")).toBe(contents);
  expect(contentsRow("/home/tester/notes.txt")).toBe(row);
  expect(contents.scrollTop).toBe(120);
  expect(callsOf(calls, "machine.info")).toHaveLength(2);

  // The right-column list refresh keeps the entries and scroll position in place while it is pending too.
  holdCurrentList = true;
  holdInfo = false;
  infoGate.resolve();
  await listHit;
  await settle();
  expect(q("machine-fs-contents")).toBe(contents);
  expect(contentsRow("/home/tester/notes.txt")).toBe(row);
  expect(contents.scrollTop).toBe(120);
  expect(contents.textContent).not.toContain(en("app.filesystem.loadingDir"));

  listings["/home/tester"] = [fileEntry("/home/tester/notes.txt"), fileEntry("/home/tester/added.txt")];
  holdCurrentList = false;
  listGate.resolve();
  await settle();
  expect(contentsRow("/home/tester/added.txt")).not.toBeNull();
  expect(contentsRow("/home/tester/notes.txt")).toBe(row);
  expect(q("machine-fs-contents")).toBe(contents);
  expect(contents.scrollTop).toBe(120);
});

it("12b. keepLocation refresh keeps the open FileEditor node mounted", { tags: ["regression"] }, async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings: Record<string, MachineEntry[]> = {
    "/": [dirEntry("/home")],
    "/home": [dirEntry("/home/tester")],
    "/home/tester": [fileEntry("/home/tester/a.ts")],
  };
  const infoGate = deferred<void>();
  let holdInfo = false;
  let infoStarted!: () => void;
  const infoHit = new Promise<void>((r) => (infoStarted = r));
  const { client } = machineFake(
    serve(
      () => info,
      listings,
      (m) => {
        if (m.type === "machine.info" && holdInfo) {
          infoStarted();
          return infoGate.promise.then(() => info);
        }
        return undefined;
      },
    ),
  );
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  await click(contentsRow("/home/tester/a.ts")!.querySelector("button"));
  await settle();
  const editor = q("code-editor")!;
  const header = q("file-path-header")!;
  expect(editor).not.toBeNull();

  holdInfo = true;
  await click(q("machine-fs-refresh"));
  await infoHit;
  expect(q("machine-fs-loading")).toBeNull();
  expect(q("code-editor")).toBe(editor);
  expect(q("file-path-header")).toBe(header);

  holdInfo = false;
  infoGate.resolve();
  await settle();
  expect(q("machine-fs-loading")).toBeNull();
  expect(q("code-editor")).toBe(editor);
  expect(q("file-path-header")).toBe(header);
});

it("13a. A slow parent-column reply is not invalidated by a page/right refresh and both columns end on the latest data", { tags: ["regression"] }, async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings: Record<string, MachineEntry[]> = {
    "/": [dirEntry("/home")],
    "/home": [dirEntry("/home/tester"), dirEntry("/home/other")],
    "/home/tester": [dirEntry("/home/tester/sub")],
    "/home/tester/sub": [fileEntry("/home/tester/sub/one.txt")],
  };
  const parentGates: Array<{ resolve: () => void }> = [];
  let holdParent = false;
  let holdInfo = false;
  let infoGate: ReturnType<typeof deferred<void>> | undefined;
  let infoStarted!: () => void;
  const infoHit = new Promise<void>((r) => (infoStarted = r));
  const { client } = machineFake(
    serve(
      () => info,
      listings,
      (m) => {
        if (m.type === "machine.info" && holdInfo) {
          infoStarted();
          return infoGate!.promise.then(() => info);
        }
        if (m.type === "machine.list" && m.path === "/home/tester" && holdParent) {
          const gate = deferred<void>();
          parentGates.push({ resolve: gate.resolve });
          return gate.promise.then(() => ({ path: "/home/tester", entries: listings["/home/tester"] ?? [] }) satisfies MachineListResult);
        }
        return undefined;
      },
    ),
  );
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  // Navigate into /home/tester/sub: the right list resolves while the parent /home/tester reply is still in flight.
  holdParent = true;
  await click(contentsRow("/home/tester/sub")!.querySelector("button"));
  expect(parentGates).toHaveLength(1);
  expect(contentsRow("/home/tester/sub/one.txt")).not.toBeNull();
  expect(q("machine-fs-parent")!.textContent).toContain(en("app.filesystem.loadingDir"));

  // Start a page refresh whose machine.info is slow: it belongs to its own category and must not invalidate the
  // still-latest parent request.
  holdInfo = true;
  infoGate = deferred<void>();
  await click(q("machine-fs-refresh"));
  await infoHit;
  parentGates[0]!.resolve();
  await settle();
  expect(parentRow("/home/tester/sub")).not.toBeNull();
  expect(parentRow("/home/tester/sub")!.getAttribute("aria-current")).toBe("true");
  expect(q("machine-fs-parent")!.textContent).not.toContain(en("app.filesystem.loadingDir"));

  // Release the refresh after changing both listings: the refresh's right/parent requests are the latest and both
  // columns end on the newest data.
  listings["/home/tester/sub"] = [fileEntry("/home/tester/sub/one.txt"), fileEntry("/home/tester/sub/two.txt")];
  listings["/home/tester"] = [dirEntry("/home/tester/sub"), dirEntry("/home/tester/sibling")];
  holdInfo = false;
  infoGate.resolve();
  await settle();
  expect(parentGates.length).toBeGreaterThanOrEqual(2);
  expect(contentsRow("/home/tester/sub/two.txt")).not.toBeNull();
  parentGates.at(-1)!.resolve();
  await settle();
  expect(parentRow("/home/tester/sibling")).not.toBeNull();
  expect(contentsRow("/home/tester/sub/two.txt")).not.toBeNull();
});

it("13b. A slow right-column reply is not invalidated by a page/parent refresh and both columns end on the latest data", { tags: ["regression"] }, async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings: Record<string, MachineEntry[]> = {
    "/": [dirEntry("/home")],
    "/home": [dirEntry("/home/tester")],
    "/home/tester": [dirEntry("/home/tester/sub")],
    "/home/tester/sub": [fileEntry("/home/tester/sub/one.txt")],
  };
  const rightGates: Array<{ resolve: () => void }> = [];
  let holdRight = false;
  let holdInfo = false;
  let infoGate: ReturnType<typeof deferred<void>> | undefined;
  let infoStarted!: () => void;
  const infoHit = new Promise<void>((r) => (infoStarted = r));
  const { client } = machineFake(
    serve(
      () => info,
      listings,
      (m) => {
        if (m.type === "machine.info" && holdInfo) {
          infoStarted();
          return infoGate!.promise.then(() => info);
        }
        if (m.type === "machine.list" && m.path === "/home/tester/sub" && holdRight) {
          const gate = deferred<void>();
          rightGates.push({ resolve: gate.resolve });
          return gate.promise.then(() => ({ path: "/home/tester/sub", entries: listings["/home/tester/sub"] ?? [] }) satisfies MachineListResult);
        }
        return undefined;
      },
    ),
  );
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  holdRight = true;
  await click(contentsRow("/home/tester/sub")!.querySelector("button"));
  expect(rightGates).toHaveLength(1);

  // A slow page refresh starts while the right reply is in flight: the parent/page work must not invalidate it.
  holdInfo = true;
  infoGate = deferred<void>();
  await click(q("machine-fs-refresh"));
  await infoHit;
  rightGates[0]!.resolve();
  await settle();
  expect(contentsRow("/home/tester/sub/one.txt")).not.toBeNull();
  expect(q("machine-fs-contents")!.textContent).not.toContain(en("app.filesystem.loadingDir"));

  // Release the refresh with newer listings: the refresh's right/parent requests win for both columns.
  listings["/home/tester/sub"] = [fileEntry("/home/tester/sub/one.txt"), fileEntry("/home/tester/sub/two.txt")];
  listings["/home/tester"] = [dirEntry("/home/tester/sub"), dirEntry("/home/tester/sibling")];
  holdInfo = false;
  infoGate.resolve();
  await settle();
  expect(rightGates.length).toBeGreaterThanOrEqual(2);
  rightGates.at(-1)!.resolve();
  await settle();
  expect(contentsRow("/home/tester/sub/two.txt")).not.toBeNull();
  expect(parentRow("/home/tester/sibling")).not.toBeNull();
});

it("14. A hidden panel only marks reconnect dirty and performs one silent keepLocation refresh when active returns", { tags: ["regression"] }, async () => {
  const info = machineInfo({ home: "/home/tester", roots: ["/home/tester"] });
  const listings: Record<string, MachineEntry[]> = {
    "/": [dirEntry("/home")],
    "/home": [dirEntry("/home/tester")],
    "/home/tester": [fileEntry("/home/tester/a.txt")],
  };
  const { client, calls } = machineFake(serve(() => info, listings));
  view = render(MachineFsPanel, { side: "local", client, active: true });
  await settle();

  const contents = q("machine-fs-contents")!;
  const row = contentsRow("/home/tester/a.txt")!;
  contents.scrollTop = 80;
  view.props.active = false;
  await settle();
  const before = calls.length;

  // Reconnect while hidden: only mark dirty, no refresh requests.
  bumpMachineTerminalConnectionEpoch();
  await settle();
  expect(calls.slice(before)).toEqual([]);

  // Becoming active performs exactly one silent keepLocation refresh and updates the list in place.
  listings["/home/tester"] = [fileEntry("/home/tester/a.txt"), fileEntry("/home/tester/fresh.txt")];
  view.props.active = true;
  await settle();
  await vi.waitFor(() => expect(contentsRow("/home/tester/fresh.txt")).not.toBeNull(), { timeout: 3000 });
  const during = calls.slice(before);
  expect(callsOf(during, "machine.info")).toHaveLength(1);
  expect(during).toContainEqual({ type: "machine.list", side: "local", path: "/home/tester" });
  expect(contentsRow("/home/tester/a.txt")).toBe(row);
  expect(q("machine-fs-contents")).toBe(contents);
  expect(contents.scrollTop).toBe(80);
});
