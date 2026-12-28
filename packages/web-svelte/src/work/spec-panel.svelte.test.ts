// @module-tag user-visible
import { act, createRoot, settle } from "@/lib/test-root.svelte.ts";
import type { SpecSummary, TrackerState } from "@agent-deck/protocol";
import { afterEach, expect, it, vi } from "vitest";
import type { Client } from "@/files/files-panel.types.ts";
import SpecPanel from "./spec-panel.svelte";

const scratchSpecs: Extract<SpecSummary, { source: "scratch" }>[] = [
  { source: "scratch", slug: "alpha", title: "Alpha spec", path: "/p/.scratch/alpha/spec.md" },
  { source: "scratch", slug: "beta", title: "Beta spec", path: "/p/.scratch/beta/spec.md" },
];
const mixedSpecs: SpecSummary[] = [
  { source: "github", id: "42", title: "GitHub spec", status: "open" },
  { source: "github", id: "7", title: "Closed spec", status: "closed" },
  ...scratchSpecs,
];

type Req = { type: string; cwd?: string; path?: string; id?: string; [k: string]: unknown };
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
  const request = vi.fn(async (m: Req) => {
    calls.push(m);
    if (m.type === "spec.list") {
      if (o.listError) rejectWith(o.listError);
      return { specs: current, tracker: o.tracker ?? defaultTracker, fallback: o.fallback ?? false };
    }
    if (m.type === "spec.read") {
      if (o.readError) rejectWith(o.readError);
      const spec = current.find((s) => (s.source === "github" ? s.id === m.id : s.path === m.path))!;
      const bodyKey = spec.source === "github" ? `#${spec.id}` : m.path;
      return { ...spec, markdown: `# ${spec.title}\n\nBody for ${bodyKey}` };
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
  };
}

const q = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const all = <T extends HTMLElement = HTMLElement>(id: string) => [...document.querySelectorAll<T>(`[data-testid="${id}"]`)];

async function mount(client: Client, visible = true) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(SpecPanel, { client, cwd: "/p", visible }));
  await settle();
}

it("lists specs, reads the first one and reads another when selected", async () => {
  const c = fake();
  await mount(c.client);

  expect(all("spec-row").map((row) => row.dataset.specPath)).toEqual(scratchSpecs.map((s) => s.path));
  expect(c.calls.filter((m) => m.type === "spec.read")).toMatchObject([{ type: "spec.read", cwd: "/p", path: scratchSpecs[0]!.path }]);
  expect(q("spec-detail")!.textContent).toContain("Alpha spec");

  all("spec-row")[1]!.click();
  await settle();

  expect(c.calls.filter((m) => m.type === "spec.read").at(-1)).toMatchObject({ type: "spec.read", cwd: "/p", path: scratchSpecs[1]!.path });
  expect(q("spec-detail")!.textContent).toContain("Beta spec");
});

it("shows GitHub Spec rows with issue number and state, reads by id and renders markdown read-only", async () => {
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

  const reads = c.calls.filter((m) => m.type === "spec.read");
  expect(reads).toMatchObject([{ type: "spec.read", cwd: "/p", id: "42" }]);
  expect(reads[0]!.path).toBeUndefined();
  expect(q("spec-detail")!.textContent).toContain("GitHub spec");
  expect(q("spec-detail")!.querySelector("textarea, input, [contenteditable='true']")).toBeNull();

  all("spec-row")[2]!.click();
  await settle();
  expect(c.calls.filter((m) => m.type === "spec.read").at(-1)).toMatchObject({
    type: "spec.read",
    cwd: "/p",
    path: "/p/.scratch/alpha/spec.md",
  });
  expect(q("spec-detail")!.textContent).toContain("Alpha spec");
});

it("keeps the selected spec across a refresh even when the list order changes", async () => {
  const c = fake({ specs: mixedSpecs });
  await mount(c.client);
  all("spec-row")[2]!.click();
  await settle();

  c.setSpecs([{ source: "github", id: "99", title: "New GitHub spec", status: "open" }, ...mixedSpecs]);
  q("spec-panel")!.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!.click();
  await settle();

  expect(all("spec-row").some((row) => row.dataset.specId === "99" && row.textContent?.includes("New GitHub spec"))).toBe(true);
  const selectedRow = all("spec-row").find((row) => row.getAttribute("aria-pressed") === "true")!;
  expect(selectedRow.dataset.specPath).toBe("/p/.scratch/alpha/spec.md");
  expect(c.calls.filter((m) => m.type === "spec.read").at(-1)).toMatchObject({
    type: "spec.read",
    cwd: "/p",
    path: "/p/.scratch/alpha/spec.md",
  });
});

it("falls back to the first spec when the selected one disappears after refresh", async () => {
  const c = fake({ specs: mixedSpecs });
  await mount(c.client);
  all("spec-row")[2]!.click();
  await settle();

  c.setSpecs([
    { source: "github", id: "42", title: "GitHub spec", status: "open" },
    { source: "scratch", slug: "beta", title: "Beta spec", path: "/p/.scratch/beta/spec.md" },
  ]);
  q("spec-panel")!.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!.click();
  await settle();

  const rows = all("spec-row");
  expect(rows).toHaveLength(2);
  expect(rows[0]!.getAttribute("aria-pressed")).toBe("true");
  expect(c.calls.filter((m) => m.type === "spec.read").at(-1)).toMatchObject({ type: "spec.read", cwd: "/p", id: "42" });
});

it.each([
  ["gh missing", { kind: "github", available: false, reason: "gh missing" } as TrackerState],
  ["no origin", { kind: "github", available: false, reason: "this Project has no origin remote" } as TrackerState],
])("shows the unavailable tracker reason (%s) and fallback notice while still reading local specs", async (_name, tracker) => {
  const c = fake({ tracker, fallback: true });
  await mount(c.client);

  const reason = tracker.kind === "github" ? tracker.reason : undefined;
  const bar = q("spec-tracker")!.textContent!;
  expect(bar).toContain(`Tracker unavailable: ${reason}`);
  expect(bar).toContain("The tracker is unavailable, so these are the local `.scratch` specs.");
  expect(q("spec-tracker")!.querySelector('[role="status"]')).not.toBeNull();
  expect(all("spec-row").map((row) => row.dataset.specPath)).toEqual(scratchSpecs.map((s) => s.path));
  expect(c.calls.filter((m) => m.type === "spec.read")).toMatchObject([{ type: "spec.read", cwd: "/p", path: scratchSpecs[0]!.path }]);
  expect(q("spec-detail")!.textContent).toContain("Alpha spec");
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
  expect(q("spec-detail")!.textContent).toContain("Select a spec to read it.");
  expect(c.calls.some((m) => m.type === "spec.read")).toBe(false);
});

it("shows a list error", async () => {
  const c = fake({ listError: "cannot list specs" });
  await mount(c.client);
  expect(q("spec-panel")!.querySelector('[role="alert"]')!.textContent).toContain("cannot list specs");
});

it("shows a read error", async () => {
  const c = fake({ readError: "cannot read spec" });
  await mount(c.client);
  expect(q("spec-detail")!.querySelector('[role="alert"]')!.textContent).toContain("cannot read spec");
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
  const alert = q("spec-detail")!.querySelector('[role="alert"]')!.textContent!;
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
