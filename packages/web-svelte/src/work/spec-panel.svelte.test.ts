// @module-tag user-visible
import { act, createRoot, settle } from "@/lib/test-root.svelte.ts";
import { EditorView } from "@codemirror/view";
import type { SpecSummary, TrackerState } from "@agent-deck/protocol";
import { afterEach, expect, it, vi } from "vitest";
import type { Client } from "@/files/files-panel.types.ts";
import SpecPanel from "./spec-panel.svelte";

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never;

const scratchSpecs: Extract<SpecSummary, { source: "scratch" }>[] = [
  { source: "scratch", slug: "alpha", title: "Alpha spec", path: "/p/.scratch/alpha/spec.md" },
  { source: "scratch", slug: "beta", title: "Beta spec", path: "/p/.scratch/beta/spec.md" },
];
const mixedSpecs: SpecSummary[] = [
  { source: "github", id: "42", title: "GitHub spec", status: "open" },
  { source: "github", id: "7", title: "Closed spec", status: "closed" },
  ...scratchSpecs,
];

type Req = { type: string; cwd?: string; path?: string; id?: string; content?: string; baseMtime?: number; [k: string]: unknown };
type FakeError = string | { code?: string; message: string };
const roots: { unmount(): void }[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

const defaultTracker: TrackerState = { kind: "github", repo: "acme/widgets", available: true };

const rejectWith = (e: FakeError): never => {
  if (typeof e === "string") throw new Error(e);
  throw Object.assign(new Error(e.message), e.code ? { code: e.code } : {});
};

function fake(
  o: {
    specs?: SpecSummary[];
    tracker?: TrackerState;
    fallback?: boolean;
    listError?: FakeError;
    readError?: FakeError;
  } = {},
) {
  const calls: Req[] = [];
  let current = o.specs ?? scratchSpecs;
  let fsChanged: ((m: { path: string }) => void) | undefined;
  const markdown = new Map<string, string>();
  const mtimes = new Map<string, number>();
  let clock = 100;
  const keyOf = (m: Req) => {
    const spec = current.find((s) => (s.source === "github" ? s.id === m.id : s.path === m.path))!;
    return spec.source === "github" ? `#${spec.id}` : spec.path;
  };
  for (const spec of current) {
    const k = spec.source === "github" ? `#${spec.id}` : spec.path;
    markdown.set(k, `# ${spec.title}\n\nBody for ${k}`);
    mtimes.set(k, 10);
  }
  const request = vi.fn(async (m: Req) => {
    calls.push(m);
    if (m.type === "spec.list") {
      if (o.listError) rejectWith(o.listError);
      return { specs: current, tracker: o.tracker ?? defaultTracker, fallback: o.fallback ?? false };
    }
    if (m.type === "spec.read") {
      if (o.readError) rejectWith(o.readError);
      const k = keyOf(m);
      const spec = current.find((s) => (s.source === "github" ? s.id === m.id : s.path === m.path))!;
      return { ...spec, markdown: markdown.get(k) ?? "", mtime: mtimes.get(k) ?? 10 };
    }
    if (m.type === "fs.write") {
      const k = m.path!;
      if (m.baseMtime !== undefined && m.baseMtime !== mtimes.get(k)) rejectWith({ code: "conflict", message: "changed on disk" });
      markdown.set(k, m.content ?? "");
      clock += 1;
      mtimes.set(k, clock);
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
    setSpecs: (next: SpecSummary[]) => void (current = next),
    setDisk: (path: string, content: string, mtime: number) => void (markdown.set(path, content), mtimes.set(path, mtime)),
  };
}

const q = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const all = <T extends HTMLElement = HTMLElement>(id: string) => [...document.querySelectorAll<T>(`[data-testid="${id}"]`)];
const dialog = () => q("work-detail-dialog")!;
const previewText = () => q("spec-preview")!.textContent!;

async function mount(client: Client, visible = true) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  roots.push(root);
  const render = () => act(() => root.render(SpecPanel, { client, cwd: "/p", visible }));
  await render();
  return {
    refresh: async () => {
      q<HTMLButtonElement>("spec-refresh")!.click();
      await settle();
    },
  };
}

it("is a single full-width list without a title row or detail pane", async () => {
  const c = fake();
  await mount(c.client);

  expect(all("spec-row").map((row) => row.dataset.specPath)).toEqual(scratchSpecs.map((s) => s.path));
  expect(q("spec-panel")!.querySelector("nav")!.className).not.toContain("w-44");
  expect(q("spec-panel")!.querySelector("[data-testid=spec-detail]")).toBeNull();
  expect(q("spec-panel")!.querySelector("button[aria-label=Refresh]")).not.toBeNull();
  expect(q("spec-refresh")).not.toBeNull();
  expect(c.calls.some((m) => m.type === "spec.read")).toBe(false);
  // The tracker status line stays (ADR-0016 requires showing the fallback reason).
  expect(q("spec-tracker")!.textContent).toContain("GitHub: acme/widgets");
});

it("opens a centered dialog on row click with the rendered Markdown preview by default", async () => {
  const c = fake();
  await mount(c.client);

  expect(dialog()).toBeNull();
  all("spec-row")[0]!.click();
  await settle();
  await settle();

  expect(dialog()).not.toBeNull();
  expect(dialog().getAttribute("role")).toBe("dialog");
  expect(dialog().getAttribute("aria-modal")).toBe("true");
  expect(c.calls.filter((m) => m.type === "spec.read")).toMatchObject([{ type: "spec.read", cwd: "/p", path: scratchSpecs[0]!.path }]);
  expect(q("work-mode-preview")!.getAttribute("aria-pressed")).toBe("true");
  expect(previewText()).toContain("Alpha spec");
  expect(q("work-preview")!.querySelector("h1, [data-streamdown]")).not.toBeNull();
  expect(q("work-save")).toBeNull();
});

it("switching rows re-reads the selected spec", async () => {
  const c = fake();
  await mount(c.client);
  all("spec-row")[0]!.click();
  await settle();
  all("spec-row")[1]!.click();
  await settle();
  expect(c.calls.filter((m) => m.type === "spec.read").at(-1)).toMatchObject({ type: "spec.read", cwd: "/p", path: scratchSpecs[1]!.path });
  expect(previewText()).toContain("Beta spec");
});

it("shows GitHub Spec rows with issue number and state and reads them read-only", async () => {
  const c = fake({ specs: mixedSpecs });
  await mount(c.client);

  const rows = all("spec-row");
  expect(rows.map((row) => row.dataset.specSource)).toEqual(["github", "github", "scratch", "scratch"]);
  expect(rows[0]!.dataset.specId).toBe("42");
  expect(rows[0]!.dataset.specPath).toBeUndefined();
  expect(rows[0]!.textContent).toContain("GitHub spec");
  expect(rows[0]!.textContent).toContain("#42");
  expect(rows[0]!.textContent).toContain("open");
  expect(rows[1]!.textContent).toContain("#7");
  expect(rows[1]!.textContent).toContain("closed");
  expect(rows[2]!.textContent).toContain("alpha");

  all("spec-row")[0]!.click();
  await settle();
  await settle();
  const reads = c.calls.filter((m) => m.type === "spec.read");
  expect(reads).toMatchObject([{ type: "spec.read", cwd: "/p", id: "42" }]);
  expect(reads[0]!.path).toBeUndefined();
  expect(previewText()).toContain("GitHub spec");
  expect(q("work-mode-edit")).toBeNull();
  expect(q("work-preview")!.querySelector("textarea, input, [contenteditable='true']")).toBeNull();

  all("spec-row")[2]!.click();
  await settle();
  expect(c.calls.filter((m) => m.type === "spec.read").at(-1)).toMatchObject({ type: "spec.read", cwd: "/p", path: "/p/.scratch/alpha/spec.md" });
  expect(previewText()).toContain("Alpha spec");
});

it("edits a scratch spec and saves via fs.write with baseMtime, then refreshes the preview and list", async () => {
  const c = fake();
  await mount(c.client);
  all("spec-row")[0]!.click();
  await settle();
  await settle();

  q("work-mode-edit")!.click();
  await settle();
  expect(q("work-mode-edit")!.getAttribute("aria-pressed")).toBe("true");
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "NEW " } }));
  await settle();
  expect(q("work-save")!.hasAttribute("disabled")).toBe(false);

  q("work-save")!.click();
  await settle();
  await settle();

  const write = c.calls.find((m) => m.type === "fs.write");
  expect(write).toMatchObject({ type: "fs.write", path: "/p/.scratch/alpha/spec.md", baseMtime: 10 });
  expect(write!.content).toContain("NEW # Alpha spec");
  // After save the preview shows the saved content and the list is re-listed.
  q("work-mode-preview")!.click();
  await settle();
  expect(previewText()).toContain("NEW");
  expect(c.calls.filter((m) => m.type === "spec.list").length).toBeGreaterThan(1);
  expect(q("work-save")).toBeNull();
});

it("handles a save conflict: offers reload from disk and overwrite save", async () => {
  const c = fake();
  await mount(c.client);
  all("spec-row")[0]!.click();
  await settle();
  await settle();
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "MINE " } }));
  await settle();

  // The file changed on disk after the modal read it.
  c.setDisk(scratchSpecs[0]!.path, "THEIRS", 50);
  q("work-save")!.click();
  await settle();
  await settle();

  expect(q("spec-conflict")).not.toBeNull();
  expect(q("spec-conflict")!.textContent).toContain("Changed on disk");

  // Reload from disk drops the draft and shows the disk version.
  q("spec-reload")!.click();
  await settle();
  await settle();
  expect(q("spec-conflict")).toBeNull();
  expect(c.calls.filter((m) => m.type === "spec.read").at(-1)).toMatchObject({ type: "spec.read", path: scratchSpecs[0]!.path });
  q("work-mode-preview")!.click();
  await settle();
  expect(previewText()).toContain("THEIRS");
});

it("overwrite save writes the draft without baseMtime after a conflict", async () => {
  const c = fake();
  await mount(c.client);
  all("spec-row")[0]!.click();
  await settle();
  await settle();
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "MINE " } }));
  await settle();
  c.setDisk(scratchSpecs[0]!.path, "THEIRS", 50);
  q("work-save")!.click();
  await settle();
  await settle();
  expect(q("spec-conflict")).not.toBeNull();

  q("spec-overwrite")!.click();
  await settle();
  await settle();
  const writes = c.calls.filter((m) => m.type === "fs.write");
  expect(writes).toHaveLength(2);
  expect(writes[1]!.baseMtime).toBeUndefined();
  expect(writes[1]!.content).toContain("MINE");
  expect(q("spec-conflict")).toBeNull();
});

it("shows a localized save error and keeps the draft", async () => {
  const c = fake();
  const original = c.client.request;
  (c.client as unknown as { request: typeof original }).request = vi.fn(async (m: Req) => {
    if (m.type === "fs.write") {
      const err = Object.assign(new Error("disk full"), { code: "fs_error" });
      throw err;
    }
    return original(m as never);
  }) as never;
  await mount(c.client);
  all("spec-row")[0]!.click();
  await settle();
  await settle();
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "MINE " } }));
  await settle();
  q("work-save")!.click();
  await settle();
  await settle();
  expect(q("spec-save-error")!.textContent).toContain("Could not save the spec: disk full");
  expect(q("code-editor")!.textContent).toContain("MINE");
});

it("confirms before closing with unsaved changes, and closes immediately when clean", async () => {
  const c = fake();
  await mount(c.client);
  all("spec-row")[0]!.click();
  await settle();
  await settle();

  // Clean: closes right away.
  q("work-dialog-close")!.click();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  // Dirty: asks first; keep editing keeps the dialog and draft.
  all("spec-row")[0]!.click();
  await settle();
  await settle();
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
  const c = fake();
  await mount(c.client);
  const row = all("spec-row")[0]!;
  row.click();
  await settle();
  await settle();
  const esc = (target: Element = document.activeElement ?? document.body) =>
    act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  await esc();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  await vi.waitFor(() => expect(document.activeElement).toBe(row));
});

it("Escape on a dirty dialog asks to discard instead of closing", async () => {
  const c = fake();
  await mount(c.client);
  all("spec-row")[0]!.click();
  await settle();
  await settle();
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "DRAFT " } }));
  await settle();
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await settle();
  expect(dialog()).not.toBeNull();
  expect(q("work-discard-confirm")).not.toBeNull();
});

it("shows an unsaved notice at the top of Preview while the editor has unsaved changes, and Preview shows the disk version", async () => {
  const c = fake();
  await mount(c.client);
  all("spec-row")[0]!.click();
  await settle();
  await settle();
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
  expect(previewText()).toContain("Alpha spec");
});

it("keeps the selected spec open across a refresh even when the list order changes", async () => {
  const c = fake({ specs: mixedSpecs });
  await mount(c.client);
  all("spec-row")[2]!.click();
  await settle();
  await settle();

  c.setSpecs([{ source: "github", id: "99", title: "New GitHub spec", status: "open" }, ...mixedSpecs]);
  c.changed("/p/.scratch/alpha/spec.md");
  await settle();
  await settle();

  expect(all("spec-row").some((row) => row.dataset.specId === "99" && row.textContent?.includes("New GitHub spec"))).toBe(true);
  const selectedRow = all("spec-row").find((row) => row.getAttribute("aria-pressed") === "true")!;
  expect(selectedRow.dataset.specPath).toBe("/p/.scratch/alpha/spec.md");
  expect(dialog()).not.toBeNull();
});

it("auto-refresh does not overwrite an unsaved draft", async () => {
  const c = fake();
  await mount(c.client);
  all("spec-row")[0]!.click();
  await settle();
  await settle();
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "DRAFT " } }));
  await settle();

  c.setDisk(scratchSpecs[0]!.path, "EXTERNAL", 50);
  c.changed(scratchSpecs[0]!.path);
  await settle();
  await settle();

  // The draft is still in the editor; Preview shows the disk version.
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("DRAFT");
  q("work-mode-preview")!.click();
  await settle();
  expect(previewText()).toContain("EXTERNAL");
});

it("closes the dialog when the open spec disappears after refresh", async () => {
  const c = fake({ specs: mixedSpecs });
  await mount(c.client);
  all("spec-row")[2]!.click();
  await settle();
  await settle();
  expect(dialog()).not.toBeNull();

  c.setSpecs([{ source: "github", id: "42", title: "GitHub spec", status: "open" }]);
  c.changed("/p/.scratch/alpha/spec.md");
  await vi.waitFor(() => expect(dialog()).toBeNull());
});

it.each([
  ["gh missing", { kind: "github", available: false, reason: "gh missing" } as TrackerState],
  ["no origin", { kind: "github", available: false, reason: "this Project has no origin remote" } as TrackerState],
])("shows the unavailable tracker reason (%s) and fallback notice while still listing local specs", async (_name, tracker) => {
  const c = fake({ tracker, fallback: true });
  await mount(c.client);

  const reason = tracker.kind === "github" ? tracker.reason : undefined;
  const bar = q("spec-tracker")!.textContent!;
  expect(bar).toContain(`Tracker unavailable: ${reason}`);
  expect(bar).toContain("The tracker is unavailable, so these are the local `.scratch` specs.");
  expect(q("spec-tracker")!.querySelector('[role="status"]')).not.toBeNull();
  expect(all("spec-row").map((row) => row.dataset.specPath)).toEqual(scratchSpecs.map((s) => s.path));
});

it.each([
  [{ kind: "local", available: true } as TrackerState, "Local tracker"],
  [{ kind: "none", available: false } as TrackerState, "No issue tracker"],
  [{ kind: "github", available: true } as TrackerState, "GitHub"],
  [{ kind: "github", repo: "acme/widgets", available: true } as TrackerState, "GitHub: acme/widgets"],
])("names the tracker state %o", async (tracker, label) => {
  const c = fake({ tracker });
  await mount(c.client);

  const bar = q("spec-tracker")!.textContent!;
  expect(bar).toContain(label);
  expect(bar).not.toContain("The tracker is unavailable");
  expect(q("spec-tracker")!.querySelector('[role="status"]')).toBeNull();
  expect(all("spec-row")).toHaveLength(scratchSpecs.length);
});

it("shows the empty state when the project has no specs", async () => {
  const c = fake({ specs: [] });
  await mount(c.client);

  expect(q("spec-panel")!.textContent).toContain("No specs in this project yet.");
  expect(dialog()).toBeNull();
});

it("shows a list error", async () => {
  const c = fake({ listError: "cannot list specs" });
  await mount(c.client);
  expect(q("spec-panel")!.querySelector('[role="alert"]')!.textContent).toContain("cannot list specs");
});

it("shows a read error in the dialog", async () => {
  const c = fake({ readError: "cannot read spec" });
  await mount(c.client);
  all("spec-row")[0]!.click();
  await settle();
  await settle();
  expect(q("spec-preview")!.querySelector('[role="alert"]')!.textContent).toContain("cannot read spec");
});

it.each([
  [{ code: "not_found", message: "no such spec: 42" }, "Not found.", "no such spec: 42"],
  [{ code: "tracker_unavailable", message: "this Project has no origin remote" }, "The tracker is unavailable.", "this Project has no origin remote"],
  [{ code: "gh_failed", message: "not logged in" }, "The GitHub CLI failed: not logged in", undefined],
  [{ code: "path_not_allowed", message: "outside the allowlisted roots" }, "That path is not allowed.", "outside the allowlisted roots"],
  [{ code: "bad_request", message: "provide either path or id" }, "Invalid request.", "provide either path or id"],
  [{ code: "unknown", message: "boom" }, "Could not read the spec: boom", undefined],
] as [FakeError, string, string | undefined][])("shows a localized read error for %o", async (error, text, hidden) => {
  const c = fake({ readError: error });
  await mount(c.client);
  all("spec-row")[0]!.click();
  await settle();
  await settle();
  const alert = q("spec-preview")!.querySelector('[role="alert"]')!.textContent!;
  expect(alert).toContain(text);
  if (hidden) expect(alert).not.toContain(hidden);
});

it.each([
  [{ code: "not_found", message: "no such project" }, "Not found.", "no such project"],
  [{ code: "tracker_unavailable", message: "this Project has no origin remote" }, "The tracker is unavailable.", "this Project has no origin remote"],
  [{ code: "gh_failed", message: "not logged in" }, "The GitHub CLI failed: not logged in", undefined],
  [{ code: "unknown", message: "boom" }, "Could not load the specs: boom", undefined],
] as [FakeError, string, string | undefined][])("shows a localized list error for %o", async (error, text, hidden) => {
  const c = fake({ listError: error });
  await mount(c.client);
  const alert = q("spec-panel")!.querySelector('[role="alert"]')!.textContent!;
  expect(alert).toContain(text);
  if (hidden) expect(alert).not.toContain(hidden);
});

it("refreshes on file changes inside the project and ignores changes elsewhere", async () => {
  const c = fake();
  await mount(c.client);
  const initial = all("spec-row").map((row) => row.dataset.specPath);

  c.setSpecs([...scratchSpecs, { source: "scratch", slug: "gamma", title: "Gamma spec", path: "/p/.scratch/gamma/spec.md" }]);
  c.changed("/p/.scratch/alpha/spec.md");
  await settle();
  expect(all("spec-row").map((row) => row.dataset.specPath)).toEqual([...initial, "/p/.scratch/gamma/spec.md"]);

  const refreshed = all("spec-row").map((row) => row.dataset.specPath);
  c.setSpecs([{ source: "scratch", slug: "elsewhere", title: "Elsewhere spec", path: "/elsewhere/spec.md" }]);
  c.changed("/elsewhere/spec.md");
  await settle();
  expect(all("spec-row").map((row) => row.dataset.specPath)).toEqual(refreshed);
});

it("asks nothing while hidden", async () => {
  const c = fake();
  await mount(c.client, false);
  expect(c.calls).toEqual([]);
});

it("the header Refresh re-lists and re-reads the open detail, keeping a dirty draft", async () => {
  const c = fake();
  const m = await mount(c.client);
  all("spec-row")[0]!.click();
  await settle();
  await settle();
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "DRAFT " } }));
  await settle();

  c.setSpecs([...scratchSpecs, { source: "scratch", slug: "gamma", title: "Gamma spec", path: "/p/.scratch/gamma/spec.md" }]);
  c.setDisk(scratchSpecs[0]!.path, "EXTERNAL", 50);
  const beforeLists = c.calls.filter((x) => x.type === "spec.list").length;
  const beforeReads = c.calls.filter((x) => x.type === "spec.read").length;
  await m.refresh();
  await settle();

  expect(c.calls.filter((x) => x.type === "spec.list").length).toBeGreaterThan(beforeLists);
  expect(c.calls.filter((x) => x.type === "spec.read").length).toBeGreaterThan(beforeReads);
  expect(all("spec-row").some((row) => row.dataset.specPath === "/p/.scratch/gamma/spec.md")).toBe(true);
  // The draft is still in the editor; Preview shows the refreshed disk version.
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("DRAFT");
  q("work-mode-preview")!.click();
  await settle();
  expect(previewText()).toContain("EXTERNAL");
});

it("the header Refresh updates a clean open spec from disk", { tags: ["regression"] }, async () => {
  const c = fake();
  const m = await mount(c.client);
  all("spec-row")[0]!.click();
  await settle();
  await settle();
  c.setDisk(scratchSpecs[0]!.path, "EXTERNAL", 50);
  await m.refresh();
  await settle();
  expect(previewText()).toContain("EXTERNAL");

  // The clean dialog follows the new disk version: not dirty, editor refreshed, baseMtime updated.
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
  expect(q("spec-conflict")).toBeNull();
  expect(c.calls.filter((m) => m.type === "fs.write").at(-1)).toMatchObject({ baseMtime: 50 });
});

it("ignores an in-flight save when the dialog closed or switched rows before the write finished", { tags: ["regression"] }, async () => {
  const c = fake();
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
  all("spec-row")[0]!.click();
  await settle();
  await settle();
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "MINE " } }));
  await settle();
  q("work-save")!.click();
  await settle();

  q("work-dialog-close")!.click();
  await settle();
  q("work-discard")!.click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  all("spec-row")[1]!.click();
  await settle();
  await settle();
  release();
  await settle();
  await settle();
  expect(previewText()).toContain("Beta spec");
  expect(previewText()).not.toContain("MINE");
});

it("keeps edits made during an in-flight save as dirty while Preview shows the saved content", { tags: ["regression"] }, async () => {
  const c = fake();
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
  all("spec-row")[0]!.click();
  await settle();
  await settle();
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

  q("work-mode-preview")!.click();
  await settle();
  expect(q("work-unsaved-notice")).not.toBeNull();
  expect(previewText()).toContain("SENT");
  expect(previewText()).not.toContain("MORE");
  q("work-mode-edit")!.click();
  await settle();
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("MORE");
});
