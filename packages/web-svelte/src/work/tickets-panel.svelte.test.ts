// @module-tag user-visible
import { act, createRoot, settle } from "@/lib/test-root.svelte.ts";
import { EditorView } from "@codemirror/view";
import type {
  TicketDetail,
  TicketDetailResult,
  TicketsListResult,
  TicketSummary,
  TicketUpdateAction,
  TrackerState,
} from "@agent-deck/protocol";
import { afterEach, expect, it, vi } from "vitest";
import type { Client } from "@/files/files-panel.types.ts";
import TicketsPanel from "./tickets-panel.svelte";

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never;

const githubDetail: TicketDetail = {
  id: "GH-12",
  title: "Fix login",
  source: "github",
  status: "open",
  labels: ["bug"],
  blockers: ["GH-1"],
  blocked: true,
  claimed: false,
  completed: false,
  frontier: false,
  body: "GitHub ticket body",
  acceptance: [{ index: 0, text: "Session works", checked: false }],
};

const scratchDetail: TicketDetail = {
  id: "T-1",
  title: "Add tests",
  source: "scratch",
  status: "ready-for-agent",
  labels: ["tests"],
  blockers: [],
  blocked: false,
  claimed: false,
  completed: false,
  frontier: true,
  feature: "login",
  path: "/p/.scratch/login/issues/01-add-tests.md",
  body: "Scratch ticket body",
  acceptance: [
    { index: 0, text: "Tests pass", checked: false },
    { index: 1, text: "No regressions", checked: true },
  ],
};

const summaryOf = ({ body: _body, acceptance: _acceptance, ...summary }: TicketDetail): TicketSummary => summary;
const defaultList = (): TicketsListResult => ({
  tickets: [summaryOf(githubDetail), summaryOf(scratchDetail)],
  tracker: { kind: "github", repo: "acme/web", available: true },
  source: "github",
  fallback: false,
});

type Req = { type: string; cwd?: string; path?: string; id?: string; content?: string; baseMtime?: number; action?: TicketUpdateAction; [k: string]: unknown };
type FakeError = string | { code?: string; message: string };

const rejectWith = (e: FakeError): never => {
  if (typeof e === "string") throw new Error(e);
  throw Object.assign(new Error(e.message), e.code ? { code: e.code } : {});
};

function applyAction(ticket: TicketDetail, action: TicketUpdateAction): TicketDetail {
  switch (action.kind) {
    case "claim":
      return { ...ticket, claimed: true, status: "claimed", frontier: false };
    case "close":
      return { ...ticket, completed: true, status: "closed" };
    case "status":
      return { ...ticket, status: action.status };
    case "check":
      return {
        ...ticket,
        acceptance: ticket.acceptance.map((item) => (item.index === action.index ? { ...item, checked: action.checked } : item)),
      };
    case "edit":
      return { ...ticket, title: action.title, body: action.body };
  }
}

function fake(
  o: {
    list?: TicketsListResult;
    details?: Record<string, TicketDetail>;
    listError?: FakeError;
    readError?: FakeError;
    updateError?: { code: string; message: string };
    writeError?: { code: string; message: string };
  } = {},
) {
  const calls: Req[] = [];
  let currentList = o.list ?? defaultList();
  const details = { ...(o.details ?? { [githubDetail.id]: githubDetail, [scratchDetail.id]: scratchDetail }) };
  const disk = new Map<string, string>();
  const mtimes = new Map<string, number>();
  let clock = 100;
  for (const d of Object.values(details)) {
    if (d.source === "scratch" && d.path) {
      disk.set(d.path, d.body);
      mtimes.set(d.path, 10);
    }
  }
  let fsChanged: ((m: { path: string }) => void) | undefined;
  const request = vi.fn(async (m: Req): Promise<unknown> => {
    calls.push(m);
    if (m.type === "tickets.list") {
      if (o.listError) rejectWith(o.listError);
      return currentList;
    }
    if (m.type === "tickets.read") {
      if (o.readError) rejectWith(o.readError);
      return { ticket: details[m.id!]! } satisfies TicketDetailResult;
    }
    if (m.type === "fs.read") {
      const path = m.path!;
      if (!disk.has(path)) rejectWith({ code: "not_found", message: "no such file" });
      return { content: disk.get(path)!, mtime: mtimes.get(path) ?? 10 };
    }
    if (m.type === "tickets.update") {
      if (o.updateError) rejectWith(o.updateError);
      const updated = applyAction(details[m.id!]!, m.action!);
      details[m.id!] = updated;
      currentList = { ...currentList, tickets: currentList.tickets.map((t) => (t.id === updated.id ? summaryOf(updated) : t)) };
      if (m.action!.kind === "check" && updated.path) {
        // The daemon toggles the checkbox in the file.
        disk.set(updated.path, disk.get(updated.path)!.replace(/- \[[ x]\]/, m.action!.checked ? "- [x]" : "- [ ]"));
        clock += 1;
        mtimes.set(updated.path, clock);
      }
      return { ticket: updated } satisfies TicketDetailResult;
    }
    if (m.type === "fs.write") {
      if (o.writeError) rejectWith(o.writeError);
      const path = m.path!;
      if (m.baseMtime !== undefined && m.baseMtime !== mtimes.get(path)) rejectWith({ code: "conflict", message: "changed on disk" });
      disk.set(path, m.content ?? "");
      clock += 1;
      mtimes.set(path, clock);
      return { mtime: clock };
    }
    return {};
  });
  const client = {
    request,
    onFsChanged: (fn: (m: { path: string }) => void) => {
      fsChanged = fn;
      return () => void (fsChanged = undefined);
    },
  } as unknown as Client;
  return {
    client,
    calls,
    changed: (path: string) => fsChanged?.({ path }),
    setList: (next: TicketsListResult) => void (currentList = next),
    setDetail: (id: string, detail: TicketDetail) => void (details[id] = detail),
    setDisk: (path: string, content: string, mtime: number) => void (disk.set(path, content), mtimes.set(path, mtime)),
  };
}

const q = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const all = <T extends HTMLElement = HTMLElement>(id: string) => [...document.querySelectorAll<T>(`[data-testid="${id}"]`)];
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text)!;
const dialog = () => q("work-detail-dialog");
const previewText = () => q("ticket-preview")!.textContent!;
const roots: { unmount(): void }[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

async function mount(client: Client, visible = true) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  roots.push(root);
  const render = () => act(() => root.render(TicketsPanel, { client, cwd: "/p", visible }));
  await render();
  return {
    refresh: async () => {
      q<HTMLButtonElement>("tickets-refresh")!.click();
      await settle();
    },
  };
}

async function openRow(index: number) {
  all("ticket-row")[index]!.click();
  await settle();
  await settle();
}

it("is a single full-width list without a title row, tracker bar or detail pane", async () => {
  const c = fake();
  await mount(c.client);

  expect(all("ticket-row").map((row) => row.dataset.ticketId)).toEqual(["GH-12", "T-1"]);
  expect(q("tickets-tracker")).toBeNull();
  expect(q("ticket-detail")).toBeNull();
  expect(q("tickets-panel")!.querySelector("button[aria-label=Refresh]")).not.toBeNull();
  expect(q("tickets-refresh")).not.toBeNull();
  expect(q("tickets-panel")!.querySelector("nav")!.className).not.toContain("w-56");
  expect(all("ticket-row")[0]!.textContent).toContain("Fix login");
  expect(all("ticket-row")[0]!.textContent).toContain("Blocked by GH-1");
  expect(all("ticket-row")[0]!.textContent).toContain("bug");
  expect(all("ticket-row")[0]!.textContent).toContain("Blocked");
  expect(all("ticket-row")[1]!.textContent).toContain("Frontier");
  expect(all("ticket-row")[1]!.textContent).toContain("tests");
  expect(all("ticket-row")[1]!.textContent).toContain("login");
  expect(c.calls.some((m) => m.type === "tickets.read")).toBe(false);
});

it("opens a centered dialog on row click with the rendered Markdown preview by default", async () => {
  const c = fake();
  await mount(c.client);

  expect(dialog()).toBeNull();
  await openRow(1);

  expect(dialog()).not.toBeNull();
  expect(dialog()!.getAttribute("role")).toBe("dialog");
  expect(dialog()!.getAttribute("aria-modal")).toBe("true");
  expect(dialog()!.querySelector("h2")!.textContent).toContain("Add tests");
  expect(q("ticket-dialog-meta")!.textContent).toContain("T-1");
  expect(q("ticket-dialog-meta")!.textContent).toContain("ready-for-agent");
  expect(c.calls.filter((m) => m.type === "tickets.read")).toMatchObject([{ type: "tickets.read", cwd: "/p", id: "T-1" }]);
  expect(c.calls.filter((m) => m.type === "fs.read")).toMatchObject([{ type: "fs.read", path: scratchDetail.path }]);
  expect(q("work-mode-preview")!.getAttribute("aria-pressed")).toBe("true");
  expect(previewText()).toContain("Scratch ticket body");
  expect(q("work-save")).toBeNull();
});

it("shows GitHub issues with rendered body, disabled acceptance with the scratch-only note, actions and an edit toggle", async () => {
  const c = fake();
  await mount(c.client);
  await openRow(0);

  expect(previewText()).toContain("GitHub ticket body");
  expect(q("ticket-preview")!.textContent).toContain("Acceptance criteria can only be changed for `.scratch` tickets.");
  expect(q<HTMLInputElement>("ticket-acceptance-item")!.disabled).toBe(true);
  expect(q("work-mode-edit")).not.toBeNull();
  expect(q("ticket-acceptance")).not.toBeNull();
  expect(c.calls.some((m) => m.type === "fs.read")).toBe(false);
});

it("edits a GitHub issue title and body and saves with one tickets.update edit action, refreshing dialog and list", async () => {
  const c = fake();
  await mount(c.client);
  await openRow(0);
  q("work-mode-edit")!.click();
  await settle();

  const title = q<HTMLInputElement>("ticket-title-input")!;
  expect(title.value).toBe("Fix login");
  title.value = "  Fix login flow  ";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
  expect(q("work-save")!.hasAttribute("disabled")).toBe(false);

  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "NEW " } }));
  await settle();
  q("work-save")!.click();
  await settle();
  await settle();

  expect(c.calls.filter((m) => m.type === "tickets.update")).toMatchObject([
    { type: "tickets.update", cwd: "/p", id: "GH-12", action: { kind: "edit", title: "Fix login flow", body: "NEW GitHub ticket body" } },
  ]);
  expect(dialog()!.querySelector("h2")!.textContent).toContain("Fix login flow");
  expect(all("ticket-row")[0]!.textContent).toContain("Fix login flow");
  expect(c.calls.filter((m) => m.type === "tickets.list").length).toBeGreaterThan(1);
  expect(c.calls.some((m) => m.type === "fs.write" || m.type === "fs.read")).toBe(false);
});

it("refuses to save a GitHub issue with an empty title, shows the reason and keeps the draft", async () => {
  const c = fake();
  await mount(c.client);
  await openRow(0);
  q("work-mode-edit")!.click();
  await settle();

  const title = q<HTMLInputElement>("ticket-title-input")!;
  title.value = "   ";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "DRAFT " } }));
  await settle();

  expect(q("ticket-title-error")!.textContent).toContain("A title is required");
  expect(q("work-save")!.hasAttribute("disabled")).toBe(true);
  q("work-save")!.click();
  await settle();
  expect(c.calls.some((m) => m.type === "tickets.update")).toBe(false);
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("DRAFT");
});

it("keeps the GitHub edit draft and shows the error when saving fails", async () => {
  const c = fake({ updateError: { code: "gh_failed", message: "boom" } });
  await mount(c.client);
  await openRow(0);
  q("work-mode-edit")!.click();
  await settle();

  const title = q<HTMLInputElement>("ticket-title-input")!;
  title.value = "Draft title";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "DRAFT " } }));
  await settle();
  q("work-save")!.click();
  await settle();
  await settle();

  expect(q("ticket-save-error")!.textContent).toContain("The GitHub CLI failed: boom");
  expect(q<HTMLInputElement>("ticket-title-input")!.value).toBe("Draft title");
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("DRAFT");
  expect(dialog()!.querySelector("h2")!.textContent).toContain("Fix login");
});


it("switching rows re-reads the selected ticket", async () => {
  const c = fake();
  await mount(c.client);
  await openRow(0);
  await openRow(1);
  expect(c.calls.filter((m) => m.type === "tickets.read").at(-1)).toMatchObject({ type: "tickets.read", cwd: "/p", id: "T-1" });
  expect(previewText()).toContain("Scratch ticket body");
  expect(q<HTMLInputElement>("ticket-acceptance-item")!.disabled).toBe(false);
});

it("updates a ticket with claim, close, status and acceptance check actions in the dialog and refreshes the list", async () => {
  const list: TicketsListResult = { tickets: [summaryOf(scratchDetail)], tracker: { kind: "local", available: true }, source: "scratch", fallback: false };
  const c = fake({ list, details: { [scratchDetail.id]: scratchDetail } });
  await mount(c.client);
  await openRow(0);

  const updates = () => c.calls.filter((m) => m.type === "tickets.update").map((m) => m.action);

  button("Claim").click();
  await settle();
  await settle();
  expect(updates().at(-1)).toEqual({ kind: "claim" });
  expect(q("ticket-dialog-meta")!.textContent).toContain("claimed");

  button("Close").click();
  await settle();
  await settle();
  expect(updates().at(-1)).toEqual({ kind: "close" });
  expect(q("ticket-dialog-meta")!.textContent).toContain("closed");

  const status = q<HTMLInputElement>("ticket-status-input")!;
  status.value = "done";
  status.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
  q("ticket-set-status")!.click();
  await settle();
  await settle();
  expect(updates().at(-1)).toEqual({ kind: "status", status: "done" });
  expect(q("ticket-dialog-meta")!.textContent).toContain("done");

  const acceptance = q<HTMLInputElement>("ticket-acceptance-item")!;
  expect(acceptance.disabled).toBe(false);
  acceptance.checked = true;
  acceptance.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  await settle();
  expect(updates().at(-1)).toEqual({ kind: "check", index: 0, checked: true });
  expect(q<HTMLInputElement>("ticket-acceptance-item")!.checked).toBe(true);
  expect(c.calls.filter((m) => m.type === "tickets.list").length).toBeGreaterThan(1);
});

it.each([
  ["unsupported_action", "This tracker does not support that action."],
  ["tracker_unavailable", "The tracker is unavailable."],
  ["gh_failed", "The GitHub CLI failed: boom"],
  ["fs_error", "Could not write the ticket: boom"],
  ["unknown_code", "Could not update the ticket: boom"],
])("maps a %s update failure to a readable error", async (code, text) => {
  const list: TicketsListResult = { tickets: [summaryOf(scratchDetail)], tracker: { kind: "local", available: true }, source: "scratch", fallback: false };
  const c = fake({ list, details: { [scratchDetail.id]: scratchDetail }, updateError: { code, message: "boom" } });
  await mount(c.client);
  await openRow(0);

  button("Claim").click();
  await settle();

  expect(q("ticket-action-error")!.textContent).toContain(text);
});

it("edits a scratch ticket and saves via fs.write with baseMtime, then refreshes the preview and list", async () => {
  const list: TicketsListResult = { tickets: [summaryOf(scratchDetail)], tracker: { kind: "local", available: true }, source: "scratch", fallback: false };
  const c = fake({ list, details: { [scratchDetail.id]: scratchDetail } });
  await mount(c.client);
  await openRow(0);

  q("work-mode-edit")!.click();
  await settle();
  expect(q("work-mode-edit")!.getAttribute("aria-pressed")).toBe("true");
  expect(q("ticket-title-input")).toBeNull();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "NEW " } }));
  await settle();
  expect(q("work-save")!.hasAttribute("disabled")).toBe(false);

  q("work-save")!.click();
  await settle();
  await settle();

  const write = c.calls.find((m) => m.type === "fs.write");
  expect(write).toMatchObject({ type: "fs.write", path: scratchDetail.path, baseMtime: 10 });
  expect(write!.content).toContain("NEW Scratch ticket body");
  // After save the preview shows the saved content and the list is re-listed.
  q("work-mode-preview")!.click();
  await settle();
  expect(previewText()).toContain("NEW");
  expect(c.calls.filter((m) => m.type === "tickets.list").length).toBeGreaterThan(1);
  expect(c.calls.filter((m) => m.type === "tickets.read").length).toBeGreaterThan(1);
  expect(q("work-save")).toBeNull();
});

it("handles a save conflict: offers reload from disk and overwrite save", async () => {
  const list: TicketsListResult = { tickets: [summaryOf(scratchDetail)], tracker: { kind: "local", available: true }, source: "scratch", fallback: false };
  const c = fake({ list, details: { [scratchDetail.id]: scratchDetail } });
  await mount(c.client);
  await openRow(0);
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "MINE " } }));
  await settle();

  // The file changed on disk after the dialog read it.
  c.setDisk(scratchDetail.path!, "THEIRS", 50);
  q("work-save")!.click();
  await settle();
  await settle();

  expect(q("ticket-conflict")).not.toBeNull();
  expect(q("ticket-conflict")!.textContent).toContain("Changed on disk");

  // Reload from disk drops the draft and shows the disk version.
  q("ticket-reload")!.click();
  await settle();
  await settle();
  expect(q("ticket-conflict")).toBeNull();
  expect(c.calls.filter((m) => m.type === "fs.read").at(-1)).toMatchObject({ type: "fs.read", path: scratchDetail.path });
  q("work-mode-preview")!.click();
  await settle();
  expect(previewText()).toContain("THEIRS");
});

it("overwrite save writes the draft without baseMtime after a conflict", async () => {
  const list: TicketsListResult = { tickets: [summaryOf(scratchDetail)], tracker: { kind: "local", available: true }, source: "scratch", fallback: false };
  const c = fake({ list, details: { [scratchDetail.id]: scratchDetail } });
  await mount(c.client);
  await openRow(0);
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "MINE " } }));
  await settle();
  c.setDisk(scratchDetail.path!, "THEIRS", 50);
  q("work-save")!.click();
  await settle();
  await settle();
  expect(q("ticket-conflict")).not.toBeNull();

  q("ticket-overwrite")!.click();
  await settle();
  await settle();
  const writes = c.calls.filter((m) => m.type === "fs.write");
  expect(writes).toHaveLength(2);
  expect(writes[1]!.baseMtime).toBeUndefined();
  expect(writes[1]!.content).toContain("MINE");
  expect(q("ticket-conflict")).toBeNull();
});

it("shows a localized save error and keeps the draft", async () => {
  const list: TicketsListResult = { tickets: [summaryOf(scratchDetail)], tracker: { kind: "local", available: true }, source: "scratch", fallback: false };
  const c = fake({ list, details: { [scratchDetail.id]: scratchDetail }, writeError: { code: "fs_error", message: "disk full" } });
  await mount(c.client);
  await openRow(0);
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "MINE " } }));
  await settle();
  q("work-save")!.click();
  await settle();
  await settle();
  expect(q("ticket-save-error")!.textContent).toContain("Could not save the ticket: disk full");
  expect(q("code-editor")!.textContent).toContain("MINE");
});

it("confirms before closing with unsaved changes, and closes immediately when clean", async () => {
  const list: TicketsListResult = { tickets: [summaryOf(scratchDetail)], tracker: { kind: "local", available: true }, source: "scratch", fallback: false };
  const c = fake({ list, details: { [scratchDetail.id]: scratchDetail } });
  await mount(c.client);
  await openRow(0);

  // Clean: closes right away.
  q("work-dialog-close")!.click();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  // Dirty: asks first; keep editing keeps the dialog and draft.
  await openRow(0);
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "DRAFT " } }));
  await settle();
  q("work-dialog-close")!.click();
  await settle();
  expect(dialog()).not.toBeNull();
  expect(q("work-discard-confirm")).not.toBeNull();
  q("work-keep-editing")!.click();
  await settle();
  expect(q("work-discard-confirm")).toBeNull();
  expect(dialog()).not.toBeNull();

  q("work-dialog-close")!.click();
  await settle();
  q("work-discard")!.click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
});

it("closes on Escape and returns focus to the row that opened it", async () => {
  const list: TicketsListResult = { tickets: [summaryOf(scratchDetail)], tracker: { kind: "local", available: true }, source: "scratch", fallback: false };
  const c = fake({ list, details: { [scratchDetail.id]: scratchDetail } });
  await mount(c.client);
  const row = all("ticket-row")[0]!;
  row.click();
  await settle();
  await settle();
  const esc = (target: Element = document.activeElement ?? document.body) =>
    act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  await esc();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  await vi.waitFor(() => expect(document.activeElement).toBe(row));
});

it("shows an unsaved notice at the top of Preview while the editor has unsaved changes, and Preview shows the disk version", async () => {
  const list: TicketsListResult = { tickets: [summaryOf(scratchDetail)], tracker: { kind: "local", available: true }, source: "scratch", fallback: false };
  const c = fake({ list, details: { [scratchDetail.id]: scratchDetail } });
  await mount(c.client);
  await openRow(0);
  expect(q("work-unsaved-notice")).toBeNull();

  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "DRAFT " } }));
  await settle();
  q("work-mode-preview")!.click();
  await settle();
  expect(q("work-unsaved-notice")!.textContent).toContain("Unsaved changes");
  expect(previewText()).not.toContain("DRAFT");
  expect(previewText()).toContain("Scratch ticket body");
});

it("auto-refresh updates the preview from disk and does not overwrite an unsaved draft", async () => {
  const list: TicketsListResult = { tickets: [summaryOf(scratchDetail)], tracker: { kind: "local", available: true }, source: "scratch", fallback: false };
  const c = fake({ list, details: { [scratchDetail.id]: scratchDetail } });
  await mount(c.client);
  await openRow(0);
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "DRAFT " } }));
  await settle();

  c.setDisk(scratchDetail.path!, "EXTERNAL", 50);
  c.changed(scratchDetail.path!);
  await settle();
  await settle();

  // The draft is still in the editor; Preview shows the disk version.
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("DRAFT");
  q("work-mode-preview")!.click();
  await settle();
  expect(previewText()).toContain("EXTERNAL");
});

it("closes the dialog when the open ticket disappears after refresh", async () => {
  const c = fake();
  await mount(c.client);
  await openRow(1);
  expect(dialog()).not.toBeNull();

  c.setList({ tickets: [summaryOf(githubDetail)], tracker: { kind: "github", repo: "acme/web", available: true }, source: "github", fallback: false });
  c.changed("/p/.scratch/login/issues/01-add-tests.md");
  await vi.waitFor(() => expect(dialog()).toBeNull());
});

it("keeps the open dialog across a refresh even when the list order changes", async () => {
  const c = fake();
  await mount(c.client);
  await openRow(1);
  expect(previewText()).toContain("Scratch ticket body");

  c.setList({ ...defaultList(), tickets: [summaryOf(scratchDetail), summaryOf(githubDetail)] });
  c.changed(scratchDetail.path!);
  await settle();
  await settle();

  expect(dialog()).not.toBeNull();
  expect(all("ticket-row").map((row) => row.dataset.ticketId)).toEqual(["T-1", "GH-12"]);
});

it("shows a ticket list error", async () => {
  const listed = fake({ listError: "cannot list tickets" });
  await mount(listed.client);
  expect(q("tickets-panel")!.querySelector('[role="alert"]')!.textContent).toContain("cannot list tickets");
});

it("shows a ticket read error in the dialog", async () => {
  const c = fake({ readError: "cannot read ticket" });
  await mount(c.client);
  await openRow(0);
  expect(q("ticket-preview")!.querySelector('[role="alert"]')!.textContent).toContain("cannot read ticket");
});

it("refreshes on file changes inside the project and ignores changes elsewhere", async () => {
  const c = fake();
  await mount(c.client);
  expect(c.calls.filter((m) => m.type === "tickets.list")).toHaveLength(1);

  c.changed("/p/.scratch/login/issues/01-add-tests.md");
  await settle();
  expect(c.calls.filter((m) => m.type === "tickets.list")).toHaveLength(2);

  c.changed("/elsewhere/ticket.md");
  await settle();
  expect(c.calls.filter((m) => m.type === "tickets.list")).toHaveLength(2);
});

it("asks nothing while hidden", async () => {
  const c = fake();
  await mount(c.client, false);
  expect(c.calls).toEqual([]);
});

it("leaves the acceptance checklist out of the rendered body", { tags: ["regression"] }, async () => {
  const body = [
    "## Acceptance criteria",
    "",
    "- [ ] Session works",
    "- [x] Already done",
    "",
    "## Notes",
    "",
    "Keep this prose.",
    "",
    "- [ ] Another item",
    "",
    "```md",
    "- [ ] code sample",
    "```",
  ].join("\n");
  const acceptance = [
    { index: 0, text: "Session works", checked: false },
    { index: 1, text: "Already done", checked: true },
    { index: 2, text: "Another item", checked: false },
  ];
  const c = fake({ details: { [githubDetail.id]: { ...githubDetail, body, acceptance } } });
  await mount(c.client);
  await openRow(0);

  const rendered = q("ticket-body")!.textContent!;
  expect(rendered).toContain("Keep this prose.");
  expect(rendered).toContain("Notes");
  expect(rendered).toContain("- [ ] code sample");
  expect(rendered).not.toContain("Acceptance criteria");
  expect(rendered).not.toContain("Session works");
  expect(rendered).not.toContain("Already done");
  expect(rendered).not.toContain("Another item");
  expect(all<HTMLInputElement>("ticket-acceptance-item").map((i) => i.checked)).toEqual([false, true, false]);
});

// Tracker state is still returned by the daemon; the UI no longer shows it.
it.each([
  [{ kind: "local", available: true } as TrackerState, "local"],
  [{ kind: "none", available: false } as TrackerState, "none"],
  [{ kind: "github", available: false, reason: "gh missing" } as TrackerState, "unavailable"],
])("lists tickets without showing the %s tracker state", async (tracker, _name) => {
  const list: TicketsListResult = { tickets: [summaryOf(scratchDetail)], tracker, source: "scratch", fallback: true };
  const c = fake({ list, details: { [scratchDetail.id]: scratchDetail } });
  await mount(c.client);
  expect(q("tickets-tracker")).toBeNull();
  expect(all("ticket-row").map((row) => row.dataset.ticketId)).toEqual(["T-1"]);
});

it("the header Refresh re-lists and re-reads a scratch ticket, keeping a dirty draft", async () => {
  const list: TicketsListResult = { tickets: [summaryOf(scratchDetail)], tracker: { kind: "local", available: true }, source: "scratch", fallback: false };
  const c = fake({ list, details: { [scratchDetail.id]: scratchDetail } });
  const m = await mount(c.client);
  await openRow(0);
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "DRAFT " } }));
  await settle();

  c.setDisk(scratchDetail.path!, "EXTERNAL", 50);
  const beforeLists = c.calls.filter((x) => x.type === "tickets.list").length;
  const beforeReads = c.calls.filter((x) => x.type === "tickets.read").length;
  await m.refresh();
  await settle();
  await settle();

  expect(c.calls.filter((x) => x.type === "tickets.list").length).toBeGreaterThan(beforeLists);
  expect(c.calls.filter((x) => x.type === "tickets.read").length).toBeGreaterThan(beforeReads);
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("DRAFT");
  q("work-mode-preview")!.click();
  await settle();
  expect(previewText()).toContain("EXTERNAL");
});

it("the header Refresh updates a clean GitHub issue and keeps a dirty GitHub draft", { tags: ["regression"] }, async () => {
  const c = fake();
  const m = await mount(c.client);
  await openRow(0);
  // Clean: the refreshed GitHub body and title follow the saved issue.
  const updated: TicketDetail = { ...githubDetail, title: "Fix login flow", body: "NEW GitHub body" };
  c.setDetail("GH-12", updated);
  await m.refresh();
  await settle();
  expect(previewText()).toContain("NEW GitHub body");
  expect(q("work-unsaved-notice")).toBeNull();
  // Dirty: the edit draft (title and body) is kept.
  q("work-mode-edit")!.click();
  await settle();
  expect(q("work-save")!.hasAttribute("disabled")).toBe(true);
  const title = q<HTMLInputElement>("ticket-title-input")!;
  expect(title.value).toBe("Fix login flow");
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("NEW GitHub body");
  title.value = "Draft title";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "DRAFT " } }));
  await settle();
  c.setDetail("GH-12", { ...updated, title: "External title", body: "EXTERNAL GitHub body" });
  await m.refresh();
  await settle();
  expect(q<HTMLInputElement>("ticket-title-input")!.value).toBe("Draft title");
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("DRAFT");
  // Preview falls back to the saved GitHub body, not the kept draft.
  q("work-mode-preview")!.click();
  await settle();
  expect(previewText()).toContain("EXTERNAL GitHub body");
});


it("a clean refresh updates the scratch ticket dialog from disk and refreshes baseMtime", { tags: ["regression"] }, async () => {
  const list: TicketsListResult = { tickets: [summaryOf(scratchDetail)], tracker: { kind: "local", available: true }, source: "scratch", fallback: false };
  const c = fake({ list, details: { [scratchDetail.id]: scratchDetail } });
  const m = await mount(c.client);
  await openRow(0);
  c.setDisk(scratchDetail.path!, "EXTERNAL", 50);
  await m.refresh();
  await settle();
  await settle();
  expect(previewText()).toContain("EXTERNAL");

  q("work-mode-edit")!.click();
  await settle();
  expect(q("work-save")!.hasAttribute("disabled")).toBe(true);
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("EXTERNAL");
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "NEW " } }));
  await settle();
  q("work-save")!.click();
  await settle();
  await settle();
  expect(q("ticket-conflict")).toBeNull();
  expect(c.calls.filter((m) => m.type === "fs.write").at(-1)).toMatchObject({ baseMtime: 50 });
});

it("a local scratch ticket action leaves the dialog clean and refreshes the editor and baseMtime", { tags: ["regression"] }, async () => {
  const detail: TicketDetail = {
    ...scratchDetail,
    body: "Form body\n\n- [ ] Tests pass",
    acceptance: [{ index: 0, text: "Tests pass", checked: false }],
  };
  const list: TicketsListResult = { tickets: [summaryOf(detail)], tracker: { kind: "local", available: true }, source: "scratch", fallback: false };
  const c = fake({ list, details: { [detail.id]: detail } });
  await mount(c.client);
  await openRow(0);

  const item = q<HTMLInputElement>("ticket-acceptance-item")!;
  item.checked = true;
  item.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  await settle();
  await settle();

  q("work-mode-preview")!.click();
  await settle();
  expect(q("work-unsaved-notice")).toBeNull();
  q("work-mode-edit")!.click();
  await settle();
  expect(q("work-save")!.hasAttribute("disabled")).toBe(true);
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("- [x] Tests pass");
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "NEW " } }));
  await settle();
  q("work-save")!.click();
  await settle();
  await settle();
  expect(q("ticket-conflict")).toBeNull();
  expect(c.calls.filter((m) => m.type === "fs.write").at(-1)).toMatchObject({ baseMtime: 101 });
});

it("keeps edits made during an in-flight scratch save as dirty while Preview shows the saved content", { tags: ["regression"] }, async () => {
  const list: TicketsListResult = { tickets: [summaryOf(scratchDetail)], tracker: { kind: "local", available: true }, source: "scratch", fallback: false };
  const c = fake({ list, details: { [scratchDetail.id]: scratchDetail } });
  const original = c.client.request;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  (c.client as unknown as { request: typeof original }).request = vi.fn(async (m: Req) => {
    if (m.type === "fs.write") {
      const r = await original(m as never);
      await gate;
      return r;
    }
    return original(m as never);
  }) as never;
  await mount(c.client);
  await openRow(0);
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "SENT " } }));
  await settle();
  q("work-save")!.click();
  await settle();
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "MORE " } }));
  await settle();
  release();
  await settle();
  await settle();
  await settle();

  q("work-mode-preview")!.click();
  await settle();
  expect(q("work-unsaved-notice")).not.toBeNull();
  expect(previewText()).toContain("SENT");
  expect(previewText()).not.toContain("MORE");
  q("work-mode-edit")!.click();
  await settle();
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("MORE");
});
