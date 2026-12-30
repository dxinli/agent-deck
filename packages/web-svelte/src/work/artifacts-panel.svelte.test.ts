// @module-tag user-visible
import { act, createRoot, settle } from "@/lib/test-root.svelte.ts";
import { EditorView } from "@codemirror/view";
import type { ArtifactListResult, HtmlPreviewResult, Part, ScratchArtifact } from "@agent-deck/protocol";
import { emptySession, type SessionView } from "@web/store.ts";
import { afterEach, expect, it, vi } from "vitest";
import type { Client } from "@/files/files-panel.types.ts";
import ArtifactsPanel from "./artifacts-panel.svelte";

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never;

const scratchPages: ScratchArtifact[] = [
  { path: "/p/.scratch/alpha/report.html", title: "Alpha report", feature: "alpha" },
  { path: "/outside/report.html", title: "Outside report", feature: "outside" },
];

type Req = { type: string; cwd?: string; path?: string; content?: string; baseMtime?: number; [k: string]: unknown };
type FakeError = string | { code?: string; message: string };

const rejectWith = (e: FakeError): never => {
  if (typeof e === "string") throw new Error(e);
  throw Object.assign(new Error(e.message), e.code ? { code: e.code } : {});
};

function fake(
  o: {
    artifacts?: ScratchArtifact[];
    listError?: FakeError;
    previewError?: FakeError;
    readError?: FakeError;
  } = {},
) {
  const calls: Req[] = [];
  let current = o.artifacts ?? scratchPages;
  let fsChanged: ((m: { path: string }) => void) | undefined;
  const contents = new Map<string, string>();
  const mtimes = new Map<string, number>();
  let clock = 10;
  for (const page of scratchPages) {
    contents.set(page.path, `<h1>${page.title}</h1>`);
    mtimes.set(page.path, clock);
  }
  const request = vi.fn(async (m: Req): Promise<unknown> => {
    calls.push(m);
    if (m.type === "artifact.list") {
      if (o.listError) rejectWith(o.listError);
      return { artifacts: current } satisfies ArtifactListResult;
    }
    if (m.type === "fs.htmlPreview") {
      if (o.previewError) rejectWith(o.previewError);
      const outside = String(m.path).startsWith("/outside/");
      const mtime = mtimes.get(m.path!) ?? 1;
      return {
        url: `/preview/${outside ? "outside" : "inside"}?v=${mtime}`,
        size: 12,
        mtime,
        ...(outside ? { outside: true as const } : {}),
      } satisfies HtmlPreviewResult;
    }
    if (m.type === "fs.read") {
      if (o.readError) rejectWith(o.readError);
      return { content: contents.get(m.path!) ?? "", mtime: mtimes.get(m.path!) ?? 1 };
    }
    if (m.type === "fs.write") {
      if (m.baseMtime !== undefined && m.baseMtime !== (mtimes.get(m.path!) ?? 1)) rejectWith({ code: "conflict", message: "changed on disk" });
      contents.set(m.path!, m.content ?? "");
      clock += 1;
      mtimes.set(m.path!, clock);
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
    setArtifacts: (next: ScratchArtifact[]) => void (current = next),
    setDisk: (path: string, content: string, mtime: number) => void (contents.set(path, content), mtimes.set(path, mtime)),
    disk: (path: string) => contents.get(path),
  };
}

function sessionView(): SessionView {
  const parts = new Map<string, Part>();
  const withUrl: Part = {
    type: "tool_call",
    id: "a1",
    toolUseId: "tu1",
    tool: "Artifact",
    input: { action: "publish", title: "Remote report", file_path: "/p/report.html" },
    status: "done",
    endedAt: 2,
  };
  const result: Part = {
    type: "tool_result",
    id: "tu1:result",
    toolUseId: "tu1",
    output: "Published at https://claude.ai/artifact/abc123",
    isError: false,
  };
  const noUrl: Part = {
    type: "tool_call",
    id: "a2",
    toolUseId: "tu2",
    tool: "Artifact",
    input: { action: "publish", title: "Local only", file_path: "/p/local.html" },
    status: "done",
  };
  parts.set(withUrl.id, withUrl);
  parts.set(result.id, result);
  parts.set(noUrl.id, noUrl);
  return { ...emptySession(), order: [withUrl.id, result.id, noUrl.id], parts };
}

const q = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const all = <T extends HTMLElement = HTMLElement>(id: string) => [...document.querySelectorAll<T>(`[data-testid="${id}"]`)];
const roots: { unmount(): void }[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

async function mount(client: Client, view?: SessionView, visible = true) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  roots.push(root);
  const render = () => act(() => root.render(ArtifactsPanel, { client, cwd: "/p", view, visible }));
  await render();
  return {
    refresh: async () => {
      q<HTMLButtonElement>("artifacts-refresh")!.click();
      await settle();
    },
  };
}

it("is a single full-width list with the project and session sections and no title row or detail pane", async () => {
  const c = fake();
  await mount(c.client, sessionView());

  const panel = q("artifacts-panel")!;
  expect(all("scratch-artifact-row").map((row) => row.dataset.artifactPath)).toEqual(scratchPages.map((p) => p.path));
  expect(all("session-artifact-row").map((row) => row.dataset.artifactPart)).toEqual(["a2", "a1"]);
  expect(panel.querySelector("nav")!.className).not.toContain("w-56");
  expect(panel.querySelector("[data-testid=artifact-detail]")).toBeNull();
  expect(panel.querySelector("button[aria-label=Refresh]")).not.toBeNull();
  expect(q("artifacts-refresh")).not.toBeNull();
  expect(panel.textContent).toContain("Project pages");
  expect(panel.textContent).toContain("Session artifacts");
  expect(all("scratch-artifact-row")[0]!.textContent).toContain("Alpha report");
  expect(all("scratch-artifact-row")[0]!.textContent).toContain("alpha");
  expect(document.querySelector<HTMLElement>('[data-testid="session-artifact-row"][data-artifact-part="a1"]')!.textContent).toContain("Remote report");
  expect(document.querySelector<HTMLElement>('[data-testid="session-artifact-row"][data-artifact-part="a1"]')!.textContent).toContain("report.html");
  expect(document.querySelector<HTMLElement>('[data-testid="session-artifact-row"][data-artifact-part="a2"]')!.textContent).toContain("local.html");
  expect(c.calls.some((m) => m.type === "fs.htmlPreview" || m.type === "fs.read")).toBe(false);
});

const dialog = () => q("work-detail-dialog");

it("opens a centered dialog on a local HTML row click with a sandboxed iframe preview by default and warns for outside pages", async () => {
  const c = fake();
  await mount(c.client);

  expect(dialog()).toBeNull();
  all("scratch-artifact-row")[0]!.click();
  await settle();
  await settle();
  await settle();

  expect(dialog()).not.toBeNull();
  expect(dialog()!.getAttribute("role")).toBe("dialog");
  expect(dialog()!.getAttribute("aria-modal")).toBe("true");
  expect(c.calls.find((m) => m.type === "fs.htmlPreview")).toMatchObject({ type: "fs.htmlPreview", cwd: "/p", path: scratchPages[0]!.path });
  expect(c.calls.find((m) => m.type === "fs.read")).toMatchObject({ type: "fs.read", path: scratchPages[0]!.path });
  expect(q("work-mode-preview")!.getAttribute("aria-pressed")).toBe("true");
  expect(q("work-save")).toBeNull();
  const frame = q<HTMLIFrameElement>("artifact-preview")!;
  expect(frame.getAttribute("src")).toBe("/preview/inside?v=10");
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(q("artifact-outside")).toBeNull();

  all("scratch-artifact-row")[1]!.click();
  await settle();

  expect(q<HTMLIFrameElement>("artifact-preview")!.getAttribute("src")).toBe("/preview/outside?v=10");
  expect(q("artifact-outside")!.textContent).toBe("Files next to this page do not load: it is outside the project folder.");
});

it("opens a read-only dialog for a Session artifact with title, file name and external link or no-preview note", async () => {
  const c = fake({ artifacts: [] });
  await mount(c.client, sessionView());

  document.querySelector<HTMLElement>('[data-testid="session-artifact-row"][data-artifact-part="a1"]')!.click();
  await settle();

  expect(dialog()).not.toBeNull();
  expect(q("session-artifact-detail")!.textContent).toContain("Remote report");
  expect(q("session-artifact-file")!.textContent).toBe("report.html");
  const link = q<HTMLAnchorElement>("session-artifact-link")!;
  expect(link.getAttribute("href")).toBe("https://claude.ai/artifact/abc123");
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noreferrer");
  expect(link.getAttribute("aria-label")).toBe("https://claude.ai/artifact/abc123 (opens in a new tab)");
  expect(q("work-mode-edit")).toBeNull();
  expect(q("work-mode-preview")).toBeNull();
  expect(q("work-save")).toBeNull();

  document.querySelector<HTMLElement>('[data-testid="session-artifact-row"][data-artifact-part="a2"]')!.click();
  await settle();
  expect(q("session-artifact-no-preview")!.textContent).toBe("No local preview");
  expect(q("session-artifact-link")).toBeNull();
  expect(q("session-artifact-title")!.textContent).toBe("Local only");
  expect(q("session-artifact-file")!.textContent).toBe("local.html");
  expect(c.calls.some((m) => m.type === "fs.htmlPreview" || m.type === "fs.read")).toBe(false);
});

it("shows the empty session state when a session has no artifacts", async () => {
  const c = fake({ artifacts: [] });
  await mount(c.client, emptySession());
  expect(q("artifacts-panel")!.textContent).toContain("No artifacts in this session yet.");
});

it("shows a project list error, a preview error and a read error in the dialog", async () => {
  const list = fake({ listError: "cannot list artifacts" });
  await mount(list.client);
  expect(q("artifacts-panel")!.querySelector('[role="alert"]')!.textContent).toContain("cannot list artifacts");
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";

  const preview = fake({ previewError: "cannot preview page" });
  await mount(preview.client);
  all("scratch-artifact-row")[0]!.click();
  await settle();
  expect(q("work-detail-dialog")!.querySelector('[data-testid="artifact-preview-error"]')!.textContent).toContain("cannot preview page");
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";

  const read = fake({ readError: { code: "not_found", message: "no such file" } });
  await mount(read.client);
  all("scratch-artifact-row")[0]!.click();
  await settle();
  expect(q("artifact-read-error")!.textContent).toBe("Not found.");
});

it("refreshes on file changes inside the project and ignores changes elsewhere", async () => {
  const c = fake();
  await mount(c.client);
  expect(c.calls.filter((m) => m.type === "artifact.list")).toHaveLength(1);

  c.setArtifacts([...scratchPages, { path: "/p/.scratch/beta/extra.html", title: "Extra", feature: "beta" }]);
  c.changed("/p/.scratch/alpha/report.html");
  await settle();
  expect(c.calls.filter((m) => m.type === "artifact.list")).toHaveLength(2);
  expect(all("scratch-artifact-row")).toHaveLength(3);

  c.setArtifacts([{ path: "/outside/other.html", title: "Elsewhere", feature: "outside" }]);
  c.changed("/elsewhere/report.html");
  await settle();
  expect(c.calls.filter((m) => m.type === "artifact.list")).toHaveLength(2);
  expect(all("scratch-artifact-row")).toHaveLength(3);
});

it("asks nothing while hidden", async () => {
  const c = fake();
  await mount(c.client, undefined, false);
  expect(c.calls).toEqual([]);
});

async function openFirst(c: ReturnType<typeof fake>) {
  await mount(c.client);
  all("scratch-artifact-row")[0]!.click();
  await settle();
  await settle();
}

it("edits a local HTML artifact and saves via fs.write with baseMtime, then re-requests fs.htmlPreview and refreshes the list", async () => {
  const c = fake();
  await openFirst(c);
  expect(q("work-mode-edit")).not.toBeNull();

  q("work-mode-edit")!.click();
  await settle();
  expect(q("work-mode-edit")!.getAttribute("aria-pressed")).toBe("true");
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "NEW " } }));
  await settle();
  expect(q("work-save")!.hasAttribute("disabled")).toBe(false);

  const previewsBefore = c.calls.filter((m) => m.type === "fs.htmlPreview").length;
  const listsBefore = c.calls.filter((m) => m.type === "artifact.list").length;
  q("work-save")!.click();
  await settle();
  await settle();
  await settle();

  const write = c.calls.find((m) => m.type === "fs.write");
  expect(write).toMatchObject({ type: "fs.write", path: scratchPages[0]!.path, baseMtime: 10 });
  expect(write!.content).toContain("NEW <h1>Alpha report</h1>");
  expect(c.disk(scratchPages[0]!.path)).toContain("NEW <h1>Alpha report</h1>");
  // After save the preview is re-requested and shows the latest disk version; the list is re-listed.
  expect(c.calls.filter((m) => m.type === "fs.htmlPreview").length).toBeGreaterThan(previewsBefore);
  expect(c.calls.filter((m) => m.type === "fs.htmlPreview").at(-1)).toMatchObject({ path: scratchPages[0]!.path, cwd: "/p" });
  expect(c.calls.filter((m) => m.type === "artifact.list").length).toBeGreaterThan(listsBefore);
  q("work-mode-preview")!.click();
  await settle();
  expect(q<HTMLIFrameElement>("artifact-preview")!.getAttribute("src")).toBe("/preview/inside?v=11");
  expect(q("work-save")).toBeNull();
});

it("handles a save conflict: offers reload from disk and overwrite save", async () => {
  const c = fake();
  await openFirst(c);
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "MINE " } }));
  await settle();

  // The file changed on disk after the modal read it.
  c.setDisk(scratchPages[0]!.path, "<h1>THEIRS</h1>", 50);
  q("work-save")!.click();
  await settle();
  await settle();

  expect(q("artifact-conflict")).not.toBeNull();
  expect(q("artifact-conflict")!.textContent).toContain("Changed on disk");

  // Reload from disk drops the draft and shows the disk version.
  q("artifact-reload")!.click();
  await settle();
  await settle();
  expect(q("artifact-conflict")).toBeNull();
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("THEIRS");
  q("work-mode-preview")!.click();
  await settle();
  expect(q<HTMLIFrameElement>("artifact-preview")!.getAttribute("src")).toBe("/preview/inside?v=50");
});

it("overwrite save writes the draft without baseMtime after a conflict", async () => {
  const c = fake();
  await openFirst(c);
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "MINE " } }));
  await settle();
  c.setDisk(scratchPages[0]!.path, "<h1>THEIRS</h1>", 50);
  q("work-save")!.click();
  await settle();
  await settle();
  expect(q("artifact-conflict")).not.toBeNull();

  q("artifact-overwrite")!.click();
  await settle();
  await settle();
  await settle();
  const writes = c.calls.filter((m) => m.type === "fs.write");
  expect(writes).toHaveLength(2);
  expect(writes[1]!.baseMtime).toBeUndefined();
  expect(writes[1]!.content).toContain("MINE ");
  expect(q("artifact-conflict")).toBeNull();
  expect(c.disk(scratchPages[0]!.path)).toContain("MINE ");
});

it("shows a localized save error and keeps the draft", async () => {
  const c = fake();
  const original = c.client.request;
  (c.client as unknown as { request: typeof original }).request = vi.fn(async (m: Req) => {
    if (m.type === "fs.write") throw Object.assign(new Error("disk full"), { code: "fs_error" });
    return original(m as never);
  }) as never;
  await openFirst(c);
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "MINE " } }));
  await settle();
  q("work-save")!.click();
  await settle();
  await settle();
  expect(q("artifact-save-error")!.textContent).toBe("Could not save the page: disk full");
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("MINE ");
});

it("ignores an in-flight save when the dialog closed or switched rows before the write finished", async () => {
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
  await openFirst(c);
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "MINE " } }));
  await settle();
  q("work-save")!.click();
  await settle();

  // Close while the write is in flight, then open another row: the stale reply must not touch its state.
  q("work-dialog-close")!.click();
  await settle();
  q("work-discard")!.click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  all("scratch-artifact-row")[1]!.click();
  await settle();
  await settle();
  const previewsBefore = c.calls.filter((m) => m.type === "fs.htmlPreview").length;
  release();
  await settle();
  await settle();
  expect(c.calls.filter((m) => m.type === "fs.htmlPreview")).toHaveLength(previewsBefore);
  expect(q<HTMLIFrameElement>("artifact-preview")!.getAttribute("src")).toBe("/preview/outside?v=10");
});

it("confirms before closing with unsaved changes, and closes immediately when clean", async () => {
  const c = fake();
  await openFirst(c);

  // Clean: closes right away.
  q("work-dialog-close")!.click();
  await vi.waitFor(() => expect(dialog()).toBeNull());

  // Dirty: asks first; keep editing keeps the dialog and draft.
  all("scratch-artifact-row")[0]!.click();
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
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("DRAFT ");

  q("work-dialog-close")!.click();
  await settle();
  q("work-discard")!.click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
});

it("shows an unsaved notice at the top of Preview while the editor has unsaved changes, and Preview shows the disk version", async () => {
  const c = fake();
  await openFirst(c);
  expect(q("work-unsaved-notice")).toBeNull();

  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "DRAFT " } }));
  await settle();
  q("work-mode-preview")!.click();
  await settle();
  expect(q("work-unsaved-notice")!.textContent).toContain("Unsaved changes");
  // Preview still shows the version on disk (not re-fetched with the draft).
  expect(c.calls.filter((m) => m.type === "fs.htmlPreview")).toHaveLength(1);
  expect(q<HTMLIFrameElement>("artifact-preview")!.getAttribute("src")).toBe("/preview/inside?v=10");
});

it("auto-refresh does not overwrite an unsaved draft; Preview follows the new disk version", async () => {
  const c = fake();
  await openFirst(c);
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "DRAFT " } }));
  await settle();

  c.setDisk(scratchPages[0]!.path, "<h1>EXTERNAL</h1>", 50);
  c.changed(scratchPages[0]!.path);
  await settle();
  await settle();

  // The draft is still in the editor; Preview shows the new disk version.
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("DRAFT ");
  q("work-mode-preview")!.click();
  await settle();
  expect(q<HTMLIFrameElement>("artifact-preview")!.getAttribute("src")).toBe("/preview/inside?v=50");
  // A save now reports the conflict (the draft kept its base mtime).
  q("work-mode-edit")!.click();
  await settle();
  q("work-save")!.click();
  await settle();
  await settle();
  expect(q("artifact-conflict")).not.toBeNull();
});

it("refreshes the open preview when the file changes on disk while clean", { tags: ["regression"] }, async () => {
  const c = fake();
  await openFirst(c);
  expect(c.calls.filter((m) => m.type === "fs.htmlPreview")).toHaveLength(1);

  c.setDisk(scratchPages[0]!.path, "<h1>EXTERNAL</h1>", 60);
  c.changed(scratchPages[0]!.path);
  await settle();
  await settle();
  await settle();

  expect(c.calls.filter((m) => m.type === "fs.htmlPreview").at(-1)).toMatchObject({ path: scratchPages[0]!.path, cwd: "/p" });
  expect(q<HTMLIFrameElement>("artifact-preview")!.getAttribute("src")).toBe("/preview/inside?v=60");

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
  await settle();
  expect(q("artifact-conflict")).toBeNull();
  expect(c.calls.filter((m) => m.type === "fs.write").at(-1)).toMatchObject({ baseMtime: 60 });
});

it("closes the dialog when the open scratch page disappears after refresh", async () => {
  const c = fake();
  await openFirst(c);
  expect(dialog()).not.toBeNull();

  c.setArtifacts([scratchPages[1]!]);
  c.changed(scratchPages[0]!.path);
  await vi.waitFor(() => expect(dialog()).toBeNull());
});

it("returns focus to the row that opened the dialog on close", async () => {
  const c = fake();
  await mount(c.client);
  const row = all("scratch-artifact-row")[0]!;
  row.click();
  await settle();
  await settle();
  const esc = (target: Element = document.activeElement ?? document.body) =>
    act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  await esc();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  await vi.waitFor(() => expect(document.activeElement).toBe(row));
});

it("the header Refresh re-lists and re-reads the open artifact, keeping a dirty draft", async () => {
  const c = fake();
  const m = await mount(c.client);
  all("scratch-artifact-row")[0]!.click();
  await settle();
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "DRAFT " } }));
  await settle();

  c.setDisk(scratchPages[0]!.path, "<p>EXTERNAL</p>", 50);
  const beforeLists = c.calls.filter((x) => x.type === "artifact.list").length;
  const beforeReads = c.calls.filter((x) => x.type === "fs.read").length;
  await m.refresh();
  await settle();
  await settle();

  expect(c.calls.filter((x) => x.type === "artifact.list").length).toBeGreaterThan(beforeLists);
  expect(c.calls.filter((x) => x.type === "fs.read").length).toBeGreaterThan(beforeReads);
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("DRAFT");
  // Preview follows the disk version.
  q("work-mode-preview")!.click();
  await settle();
  expect(q<HTMLIFrameElement>("artifact-preview")!.getAttribute("src")).toBe("/preview/inside?v=50");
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
  await openFirst(c);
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
  expect(c.disk(scratchPages[0]!.path)).toContain("SENT");
  expect(c.disk(scratchPages[0]!.path)).not.toContain("MORE");
  q("work-mode-edit")!.click();
  await settle();
  expect(q("code-editor")!.querySelector(".cm-content")!.textContent).toContain("MORE");
});
