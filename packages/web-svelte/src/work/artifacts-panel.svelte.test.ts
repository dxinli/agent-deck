// @module-tag user-visible
import { act, createRoot, settle } from "@/lib/test-root.svelte.ts";
import type { ArtifactListResult, HtmlPreviewResult, Part, ScratchArtifact } from "@agent-deck/protocol";
import { emptySession, type SessionView } from "@web/store.ts";
import { afterEach, expect, it, vi } from "vitest";
import type { Client } from "@/files/files-panel.types.ts";
import ArtifactsPanel from "./artifacts-panel.svelte";

const scratchPages: ScratchArtifact[] = [
  { path: "/p/.scratch/alpha/report.html", title: "Alpha report", feature: "alpha" },
  { path: "/outside/report.html", title: "Outside report", feature: "outside" },
];

type Req = { type: string; cwd?: string; path?: string; [k: string]: unknown };

function fake(
  o: {
    artifacts?: ScratchArtifact[];
    listError?: string;
    previewError?: string;
  } = {},
) {
  const calls: Req[] = [];
  let fsChanged: ((m: { path: string }) => void) | undefined;
  const request = vi.fn(async (m: Req): Promise<unknown> => {
    calls.push(m);
    if (m.type === "artifact.list") {
      if (o.listError) throw new Error(o.listError);
      return { artifacts: o.artifacts ?? scratchPages } satisfies ArtifactListResult;
    }
    if (m.type === "fs.htmlPreview") {
      if (o.previewError) throw new Error(o.previewError);
      const outside = String(m.path).startsWith("/outside/");
      return {
        url: outside ? "/preview/outside" : "/preview/inside",
        size: 12,
        mtime: 1,
        ...(outside ? { outside: true as const } : {}),
      } satisfies HtmlPreviewResult;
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
  return { client, calls, changed: (path: string) => fsChanged?.({ path }) };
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
  act(() => root.render(ArtifactsPanel, { client, cwd: "/p", view, visible }));
  await settle();
}

it("lists project pages, previews .scratch HTML in a sandboxed iframe and warns for pages outside the project", async () => {
  const c = fake();
  await mount(c.client);

  expect(all("scratch-artifact-row").map((row) => row.dataset.artifactPath)).toEqual(scratchPages.map((p) => p.path));
  expect(q("artifacts-panel")!.textContent).toContain("Show a session to see its Claude artifacts.");

  all("scratch-artifact-row")[0]!.click();
  await settle();

  expect(c.calls.find((m) => m.type === "fs.htmlPreview")).toMatchObject({ type: "fs.htmlPreview", cwd: "/p", path: scratchPages[0]!.path });
  const frame = q<HTMLIFrameElement>("artifact-preview")!;
  expect(frame.getAttribute("src")).toBe("/preview/inside");
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(q("artifact-detail")!.textContent).not.toContain("outside the project folder");

  all("scratch-artifact-row")[1]!.click();
  await settle();

  expect(q<HTMLIFrameElement>("artifact-preview")!.getAttribute("src")).toBe("/preview/outside");
  expect(q("artifact-detail")!.textContent).toContain("Files next to this page do not load: it is outside the project folder.");
});

it("shows Session artifact links and no-preview rows without calling fs.htmlPreview", async () => {
  const c = fake({ artifacts: [] });
  await mount(c.client, sessionView());

  expect(all("session-artifact-row").map((row) => row.dataset.artifactPart)).toEqual(["a2", "a1"]);

  document.querySelector<HTMLElement>('[data-testid="session-artifact-row"][data-artifact-part="a1"]')!.click();
  await settle();
  const link = q<HTMLAnchorElement>("session-artifact-link")!;
  expect(link.getAttribute("href")).toBe("https://claude.ai/artifact/abc123");
  expect(link.getAttribute("target")).toBe("_blank");

  document.querySelector<HTMLElement>('[data-testid="session-artifact-row"][data-artifact-part="a2"]')!.click();
  await settle();
  expect(q("session-artifact-no-preview")!.textContent).toBe("No local preview");

  expect(c.calls.some((m) => m.type === "fs.htmlPreview")).toBe(false);
});

it("shows the empty session state when a session has no artifacts", async () => {
  const c = fake({ artifacts: [] });
  await mount(c.client, emptySession());
  expect(q("artifacts-panel")!.textContent).toContain("No artifacts in this session yet.");
});

it("shows a project list error", async () => {
  const c = fake({ listError: "cannot list artifacts" });
  await mount(c.client);
  expect(q("artifacts-panel")!.querySelector('[role="alert"]')!.textContent).toContain("cannot list artifacts");
});

it("shows a preview error", async () => {
  const c = fake({ previewError: "cannot preview page" });
  await mount(c.client);
  all("scratch-artifact-row")[0]!.click();
  await settle();
  expect(q("artifact-detail")!.querySelector('[role="alert"]')!.textContent).toContain("cannot preview page");
});

it("refreshes on file changes inside the project and ignores changes elsewhere", async () => {
  const c = fake();
  await mount(c.client);
  expect(c.calls.filter((m) => m.type === "artifact.list")).toHaveLength(1);

  c.changed("/p/.scratch/alpha/report.html");
  await settle();
  expect(c.calls.filter((m) => m.type === "artifact.list")).toHaveLength(2);

  c.changed("/elsewhere/report.html");
  await settle();
  expect(c.calls.filter((m) => m.type === "artifact.list")).toHaveLength(2);
});

it("asks nothing while hidden", async () => {
  const c = fake();
  await mount(c.client, undefined, false);
  expect(c.calls).toEqual([]);
});
