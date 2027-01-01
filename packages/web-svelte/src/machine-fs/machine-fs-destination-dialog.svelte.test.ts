// @module-tag user-visible
import type { FsPathResult, MachineEntry, MachineInfoResult, MachineListResult, SideInfo } from "@agent-deck/protocol";
import { translate } from "@web/i18n.ts";
import { OPEN_SETTINGS_EVENT } from "@web/settings-group.ts";
import { afterEach, expect, it, vi } from "vitest";
import { click, q, render, settle } from "@/git/dialogs-test-utils.svelte";
import MachineFsDestinationDialog from "./machine-fs-destination-dialog.svelte";
import type { Client } from "./machine-fs.types";

type Req = { type: string; side?: string; [k: string]: unknown };
type View = ReturnType<typeof render>;

let view: View | undefined;

afterEach(() => {
  view?.unmount();
  view = undefined;
  document.body.innerHTML = "";
});

const en = (key: Parameters<typeof translate>[1], vars?: Parameters<typeof translate>[2]) => translate("en", key, vars);

/** Machine facts for one Side (ADR 0015). */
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

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1) || path;

const dirEntry = (path: string, over: Partial<MachineEntry> = {}): MachineEntry => ({
  name: nameOf(path),
  path,
  kind: "dir",
  expandable: true,
  ...over,
});

const fileEntry = (path: string, over: Partial<MachineEntry> = {}): MachineEntry => ({
  name: nameOf(path),
  path,
  kind: "file",
  expandable: false,
  ...over,
});

const LOCAL: SideInfo = { id: "local", label: "Local", state: "ready" };
const SSH_BOX: SideInfo = { id: "ssh:box", label: "SSH box", state: "ready" };

/** A fake daemon: lists the fixture folders by `${side}:${path}` and answers machine.info per Side. */
function serve(
  infoBySide: (side: string) => MachineInfoResult,
  listings: Record<string, MachineEntry[]>,
  over: (m: Req) => unknown = () => undefined,
) {
  return (m: Req): unknown => {
    const handled = over(m);
    if (handled !== undefined) return handled;
    const side = String(m.side);
    if (m.type === "machine.info") return infoBySide(side);
    if (m.type === "machine.list") {
      const path = (m.path ?? null) as string | null;
      return { path, entries: listings[`${side}:${path ?? "null"}`] ?? [] } satisfies MachineListResult;
    }
    if (m.type === "machine.copy") return { path: String(m.to) } satisfies FsPathResult;
    if (m.type === "machine.rename") return { path: `${String(m.dir)}/${String(m.name)}` } satisfies FsPathResult;
    if (m.type === "machine.delete") return { files: 1, folders: 0 };
    throw new Error(`unexpected request: ${m.type}`);
  };
}

function fakeDaemon(handler: (m: Req) => unknown) {
  const calls: Req[] = [];
  const request = vi.fn(async (m: Req) => {
    calls.push(m);
    return await handler(m);
  });
  return { client: { request } as unknown as Client, calls, request };
}

type OpenOpts = {
  client: Client;
  source: MachineEntry;
  initialPath: string | null;
  mode?: "copy" | "move";
  side?: string;
  info?: MachineInfoResult;
  sides?: SideInfo[];
};

async function openDialog(o: OpenOpts) {
  const onDone = vi.fn();
  const onClose = vi.fn();
  view = render(MachineFsDestinationDialog, {
    open: true,
    client: o.client,
    side: o.side ?? "local",
    info: o.info ?? machineInfo(),
    source: o.source,
    mode: o.mode ?? "copy",
    initialPath: o.initialPath,
    sides: o.sides,
    onClose,
    onDone,
  });
  await settle();
  return { onDone, onClose };
}

const dialog = () => q("machine-fs-destination-dialog")!;
const confirmButton = () => q<HTMLButtonElement>("machine-fs-destination-confirm")!;

/** A folder row in the destination listing (the list only holds navigable folders). */
const folderRow = (name: string) =>
  [...q("machine-fs-destination-list")!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.trim() === name);

it("1. Same-Side copy: lists the destination folder on the explicit Side and copies with no toSide", async () => {
  const source = fileEntry("/home/tester/a.txt");
  const { client, calls } = fakeDaemon(serve(() => machineInfo(), { "local:/home/tester/dest": [dirEntry("/home/tester/dest/child")] }));
  // A single configured Side never offers cross-Side copy.
  const { onDone, onClose } = await openDialog({ client, source, initialPath: "/home/tester/dest", sides: [LOCAL] });

  expect(calls).toContainEqual({ type: "machine.list", side: "local", path: "/home/tester/dest" });
  expect(q("machine-fs-destination-side")).toBeNull();
  expect(q("machine-fs-destination-list")!.textContent).toContain("child");
  expect(dialog().textContent).toContain(en("app.filesystem.copyTitle", { name: "a.txt" }));
  expect(confirmButton().textContent!.trim()).toBe(en("app.filesystem.copy"));
  expect(confirmButton().disabled).toBe(false);

  await click(confirmButton());

  const copies = calls.filter((m) => m.type === "machine.copy");
  expect(copies).toEqual([{ type: "machine.copy", side: "local", from: "/home/tester/a.txt", to: "/home/tester/dest/a.txt" }]);
  expect(copies[0]).not.toHaveProperty("toSide");
  expect(onDone).toHaveBeenCalledWith({ from: "/home/tester/a.txt", to: "/home/tester/dest/a.txt" });
  expect(onClose).not.toHaveBeenCalled();
});

it("2. Same-Side move: confirm sends machine.rename with the destination folder as dir", async () => {
  const source = fileEntry("/home/tester/a.txt");
  const { client, calls } = fakeDaemon(serve(() => machineInfo(), { "local:/home/tester/sub": [] }));
  const { onDone } = await openDialog({ client, source, mode: "move", initialPath: "/home/tester/sub" });

  expect(calls).toContainEqual({ type: "machine.list", side: "local", path: "/home/tester/sub" });
  expect(dialog().textContent).toContain(en("app.filesystem.moveTitle", { name: "a.txt" }));
  expect(confirmButton().textContent!.trim()).toBe(en("app.filesystem.move"));

  await click(confirmButton());

  expect(calls).toContainEqual({ type: "machine.rename", side: "local", path: "/home/tester/a.txt", name: "a.txt", dir: "/home/tester/sub" });
  expect(calls.some((m) => m.type === "machine.copy")).toBe(false);
  expect(onDone).toHaveBeenCalledWith({ from: "/home/tester/a.txt", to: "/home/tester/sub/a.txt" });
});

const localInfo = machineInfo();
const sshInfo = machineInfo({ side: "ssh:box", home: "/home/box", roots: ["/home/box"] });
const bothSides = [LOCAL, SSH_BOX];

it("3a. Cross-Side copy: choosing a Side loads that Side and confirm sends the explicit toSide", async () => {
  const source = fileEntry("/home/tester/a.txt");
  const { client, calls } = fakeDaemon(
    serve(
      (side) => (side === "local" ? localInfo : sshInfo),
      {
        "local:/home/tester/dest": [dirEntry("/home/tester/dest/child")],
        "ssh:box:/home/box": [dirEntry("/home/box/projects")],
        "ssh:box:/home/box/projects": [],
      },
    ),
  );
  const { onDone } = await openDialog({ client, source, initialPath: "/home/tester/dest", sides: bothSides });

  const select = q<HTMLSelectElement>("machine-fs-destination-side")!;
  expect(select).not.toBeNull();
  expect(select.value).toBe("local");
  expect([...select.options].map((o) => o.value)).toEqual(["local", "ssh:box"]);
  // The dialog starts on the source Side only: the other Side has not been contacted.
  expect(calls.every((m) => m.side === "local")).toBe(true);

  // Choosing another Side asks it for machine facts, then lists its HOME on that Side.
  const before = calls.length;
  select.value = "ssh:box";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(calls.slice(before)).toEqual([
    { type: "machine.info", side: "ssh:box" },
    { type: "machine.list", side: "ssh:box", path: "/home/box" },
  ]);

  // The dialog now describes the cross-Side copy and lists the target Side's folders.
  expect(dialog().textContent).toContain(en("app.filesystem.crossCopyDesc", { name: "a.txt", side: "SSH box" }));
  expect(dialog().textContent).toContain(en("app.filesystem.crossCopyNote"));
  expect(q("machine-fs-destination-list")!.textContent).toContain("projects");

  await click(folderRow("projects"));
  expect(calls).toContainEqual({ type: "machine.list", side: "ssh:box", path: "/home/box/projects" });

  await click(confirmButton());
  const copies = calls.filter((m) => m.type === "machine.copy");
  expect(copies).toEqual([
    { type: "machine.copy", side: "local", from: "/home/tester/a.txt", to: "/home/box/projects/a.txt", toSide: "ssh:box" },
  ]);
  expect(onDone).toHaveBeenCalledWith({ from: "/home/tester/a.txt", to: "/home/box/projects/a.txt" });

  // Switching back to the source Side lists the initial folder on it, with no extra machine.info round trip.
  const infos = calls.filter((m) => m.type === "machine.info").length;
  select.value = "local";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(calls.filter((m) => m.type === "machine.info")).toHaveLength(infos);
  expect(calls.at(-1)).toEqual({ type: "machine.list", side: "local", path: "/home/tester/dest" });
  expect(q("machine-fs-destination-list")!.textContent).toContain("child");
  expect(dialog().textContent).toContain(en("app.filesystem.copyDesc", { name: "a.txt" }));
});

it("3b. Cross-Side copy: a target Side that cannot be reached shows the error and never copies", async () => {
  const source = fileEntry("/home/tester/a.txt");
  const { client, calls } = fakeDaemon(
    serve(
      (side) => (side === "local" ? localInfo : sshInfo),
      { "local:/home/tester/dest": [] },
      (m) => {
        if (m.type === "machine.info" && m.side === "ssh:box") throw Object.assign(new Error("sshd is down"), { code: "side_unsupported" });
        return undefined;
      },
    ),
  );
  const { onDone } = await openDialog({ client, source, initialPath: "/home/tester/dest", sides: bothSides });

  const select = q<HTMLSelectElement>("machine-fs-destination-side")!;
  select.value = "ssh:box";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();

  // The localized error is shown in the listing area with Retry, and the confirm button is disabled.
  expect(q("machine-fs-destination-list")!.textContent).toContain(en("app.filesystem.err.side_unsupported"));
  expect([...q("machine-fs-destination-list")!.querySelectorAll("button")].map((b) => b.textContent!.trim())).toContain("Retry");
  expect(confirmButton().disabled).toBe(true);
  expect(calls.some((m) => m.type === "machine.list" && m.side === "ssh:box")).toBe(false);

  await click(confirmButton());
  expect(calls.some((m) => m.type === "machine.copy")).toBe(false);
  expect(onDone).not.toHaveBeenCalled();
  expect(q("machine-fs-destination-dialog")).not.toBeNull();
});

it("3c. Cross-Side copy: a target folder the target Side refuses shows the error and never copies", async () => {
  const source = fileEntry("/home/tester/a.txt");
  const { client, calls } = fakeDaemon(
    serve(
      (side) => (side === "local" ? localInfo : sshInfo),
      { "local:/home/tester/dest": [] },
      (m) => {
        if (m.type === "machine.list" && m.side === "ssh:box")
          throw Object.assign(new Error(`outside the allowed folders: ${String(m.path)}`), { code: "path_not_allowed" });
        return undefined;
      },
    ),
  );
  await openDialog({ client, source, initialPath: "/home/tester/dest", sides: bothSides });

  const select = q<HTMLSelectElement>("machine-fs-destination-side")!;
  select.value = "ssh:box";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();

  expect(q("machine-fs-destination-list")!.textContent).toContain(en("app.filesystem.err.path_not_allowed"));
  expect(confirmButton().disabled).toBe(true);
  await click(confirmButton());
  expect(calls.some((m) => m.type === "machine.copy")).toBe(false);
});

it("4. Cross-Side move is not offered: no Side picker and no toSide on any request", async () => {
  const source = fileEntry("/home/tester/a.txt");
  const { client, calls } = fakeDaemon(serve((side) => (side === "local" ? localInfo : sshInfo), { "local:/home/tester/sub": [] }));
  await openDialog({ client, source, mode: "move", initialPath: "/home/tester/sub", sides: bothSides });

  expect(q("machine-fs-destination-side")).toBeNull();
  expect(dialog().textContent).not.toContain(en("app.filesystem.crossCopyNote"));
  expect(dialog().textContent).toContain(en("app.filesystem.moveDesc", { name: "a.txt" }));

  await click(confirmButton());
  expect(calls).toContainEqual({ type: "machine.rename", side: "local", path: "/home/tester/a.txt", name: "a.txt", dir: "/home/tester/sub" });
  expect(calls.some((m) => m.type === "machine.copy")).toBe(false);
  expect(calls.every((m) => !("toSide" in m))).toBe(true);
  expect(calls.every((m) => m.side === "local")).toBe(true);
});

it("5. Existing destination: the shared overwrite confirmation guards delete-then-copy; cancel changes nothing", async () => {
  const source = fileEntry("/home/tester/a.txt");
  const { client, calls } = fakeDaemon(
    serve(() => machineInfo(), {
      "local:/home/tester": [dirEntry("/home/tester/dest")],
      "local:/home/tester/dest": [fileEntry("/home/tester/dest/a.txt")],
    }),
  );
  const { onDone } = await openDialog({ client, source, initialPath: "/home/tester" });

  // Choosing a folder that already holds a same-name entry reports it and turns confirm into Replace.
  await click(folderRow("dest"));
  expect(calls).toContainEqual({ type: "machine.list", side: "local", path: "/home/tester/dest" });
  expect(dialog().textContent).toContain(en("app.filesystem.targetExists", { name: "a.txt" }));
  expect(confirmButton().textContent!.trim()).toBe(en("app.filesystem.overwriteConfirm"));
  expect(confirmButton().disabled).toBe(false);

  // Confirming the destination opens the shared overwrite dialog; nothing is deleted or copied yet.
  await click(confirmButton());
  const overwrite = q("machine-fs-destination-overwrite-dialog")!;
  expect(overwrite, "confirming an existing destination must open the shared overwrite dialog").not.toBeNull();
  expect(overwrite.textContent).toContain(en("app.filesystem.overwriteTitle", { name: "a.txt" }));
  expect(overwrite.textContent).toContain(en("app.filesystem.overwriteDesc", { name: "a.txt" }));
  expect(calls.some((m) => m.type === "machine.delete" || m.type === "machine.copy")).toBe(false);

  // Cancel changes neither the target nor the source and leaves the destination dialog open.
  await click(q("machine-fs-destination-overwrite-cancel"));
  expect(q("machine-fs-destination-overwrite-dialog")).toBeNull();
  expect(q("machine-fs-destination-dialog")).not.toBeNull();
  expect(calls.some((m) => m.type === "machine.delete" || m.type === "machine.copy")).toBe(false);
  expect(onDone).not.toHaveBeenCalled();

  // Confirming deletes the target Side's existing entry first, then copies into its place.
  await click(confirmButton());
  await click(q("machine-fs-destination-overwrite-confirm"));
  const mutations = calls.filter((m) => m.type === "machine.delete" || m.type === "machine.copy");
  expect(mutations).toEqual([
    { type: "machine.delete", side: "local", path: "/home/tester/dest/a.txt" },
    { type: "machine.copy", side: "local", from: "/home/tester/a.txt", to: "/home/tester/dest/a.txt" },
  ]);
  expect(onDone).toHaveBeenCalledWith({ from: "/home/tester/a.txt", to: "/home/tester/dest/a.txt" });
});

it("5b. Cross-Side overwrite: delete runs on the target Side, then machine.copy carries toSide", async () => {
  const source = fileEntry("/home/tester/a.txt");
  const { client, calls } = fakeDaemon(
    serve(
      (side) => (side === "local" ? localInfo : sshInfo),
      {
        "local:/home/tester/dest": [],
        "ssh:box:/home/box": [dirEntry("/home/box/projects")],
        "ssh:box:/home/box/projects": [fileEntry("/home/box/projects/a.txt")],
      },
    ),
  );
  await openDialog({ client, source, initialPath: "/home/tester/dest", sides: bothSides });

  const select = q<HTMLSelectElement>("machine-fs-destination-side")!;
  select.value = "ssh:box";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  await click(folderRow("projects"));
  expect(dialog().textContent).toContain(en("app.filesystem.targetExists", { name: "a.txt" }));

  await click(confirmButton());
  expect(q("machine-fs-destination-overwrite-dialog"), "confirming an existing destination must open the shared overwrite dialog").not.toBeNull();
  await click(q("machine-fs-destination-overwrite-confirm"));

  const mutations = calls.filter((m) => m.type === "machine.delete" || m.type === "machine.copy");
  expect(mutations).toEqual([
    { type: "machine.delete", side: "ssh:box", path: "/home/box/projects/a.txt" },
    { type: "machine.copy", side: "local", from: "/home/tester/a.txt", to: "/home/box/projects/a.txt", toSide: "ssh:box" },
  ]);
});

it("6a. Copying a folder into itself disables confirm and explains why", async () => {
  const source = dirEntry("/home/tester/proj");
  const { client, calls } = fakeDaemon(
    serve(() => machineInfo(), {
      "local:/home/tester/proj": [dirEntry("/home/tester/proj/sub")],
      "local:/home/tester/proj/sub": [],
    }),
  );
  await openDialog({ client, source, initialPath: "/home/tester/proj" });

  // Destination = the folder itself.
  expect(dialog().textContent).toContain(en("app.filesystem.intoItself"));
  expect(confirmButton().disabled).toBe(true);
  await click(confirmButton());
  expect(calls.some((m) => m.type === "machine.copy")).toBe(false);

  // A folder below the source is refused too.
  await click(folderRow("sub"));
  expect(calls).toContainEqual({ type: "machine.list", side: "local", path: "/home/tester/proj/sub" });
  expect(dialog().textContent).toContain(en("app.filesystem.intoItself"));
  expect(confirmButton().disabled).toBe(true);
  await click(confirmButton());
  expect(calls.some((m) => m.type === "machine.copy")).toBe(false);
});

it("6b. Moving into the source's own folder disables confirm", async () => {
  const source = fileEntry("/home/tester/sub/a.txt");
  const { client, calls } = fakeDaemon(serve(() => machineInfo(), { "local:/home/tester/sub": [fileEntry("/home/tester/sub/a.txt")] }));
  await openDialog({ client, source, mode: "move", initialPath: "/home/tester/sub" });

  expect(dialog().textContent).toContain(en("app.filesystem.sameFolder"));
  expect(confirmButton().disabled).toBe(true);
  await click(confirmButton());
  expect(calls.some((m) => m.type === "machine.rename" || m.type === "machine.copy")).toBe(false);
});

it("6c. A copy error shows an alert, keeps the dialog open and can be retried", async () => {
  const source = fileEntry("/home/tester/a.txt");
  let fail = true;
  const { client, calls } = fakeDaemon(
    serve(
      () => machineInfo(),
      { "local:/home/tester/dest": [] },
      (m) => {
        if (m.type === "machine.copy" && fail) {
          fail = false;
          throw Object.assign(new Error("filesystem busy"), { code: "busy" });
        }
        return undefined;
      },
    ),
  );
  const { onDone, onClose } = await openDialog({ client, source, initialPath: "/home/tester/dest" });

  await click(confirmButton());

  // The localized error is announced; the dialog stays open and reports no completion.
  const alert = dialog().querySelector('[role="alert"]');
  expect(alert).not.toBeNull();
  expect(alert!.textContent).toBe(en("app.filesystem.err.busy"));
  expect(q("machine-fs-destination-dialog")).not.toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();

  // Retry is enabled as soon as the failure clears, and the second attempt completes.
  expect(confirmButton().disabled).toBe(false);
  await click(confirmButton());
  expect(calls.filter((m) => m.type === "machine.copy")).toHaveLength(2);
  expect(onDone).toHaveBeenCalledWith({ from: "/home/tester/a.txt", to: "/home/tester/dest/a.txt" });
});

it("6. cross-Side targets offer this Hub and ready Configured Sides only; Manage Sides opens Settings and closes the dialog", async () => {
  const source = fileEntry("/home/tester/a.txt");
  const { client } = fakeDaemon(serve(() => machineInfo(), { "local:/home/tester/dest": [] }));
  const blocked: SideInfo = { id: "ssh:blocked", label: "SSH blocked", state: "ready", blocked: { reason: "tmux_missing", message: "no tmux" } };
  const off: SideInfo = { id: "wsl:off", label: "WSL off", state: "off" };
  const events: string[] = [];
  const on = (e: Event) => events.push(String((e as CustomEvent).detail));
  window.addEventListener(OPEN_SETTINGS_EVENT, on);
  try {
    const { onClose } = await openDialog({ client, source, initialPath: "/home/tester/dest", sides: [{ id: "local", label: "Linux", state: "ready" }, SSH_BOX, blocked, off] });
    const select = q<HTMLSelectElement>("machine-fs-destination-side")!;
    expect([...select.options].map((o) => o.textContent)).toEqual(["This machine (Hub)", "SSH box"]);
    expect(q("machine-fs-destination-manage-sides")).not.toBeNull();
    await click(q("machine-fs-destination-manage-sides")!);
    expect(events).toEqual(["sides"]);
    expect(onClose).toHaveBeenCalled();
  } finally {
    window.removeEventListener(OPEN_SETTINGS_EVENT, on);
  }
});
