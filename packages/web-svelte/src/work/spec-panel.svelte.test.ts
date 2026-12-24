// @module-tag user-visible
import { act, createRoot, settle } from "@/lib/test-root.svelte.ts";
import type { SpecSummary } from "@agent-deck/protocol";
import { afterEach, expect, it, vi } from "vitest";
import type { Client } from "@/files/files-panel.types.ts";
import SpecPanel from "./spec-panel.svelte";

const specs: SpecSummary[] = [
  { slug: "alpha", title: "Alpha spec", path: "/p/.scratch/alpha/spec.md" },
  { slug: "beta", title: "Beta spec", path: "/p/.scratch/beta/spec.md" },
];

type Req = { type: string; cwd?: string; path?: string; [k: string]: unknown };
const roots: { unmount(): void }[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

function fake(o: { specs?: SpecSummary[]; listError?: string; readError?: string } = {}) {
  const calls: Req[] = [];
  let fsChanged: ((m: { path: string }) => void) | undefined;
  const request = vi.fn(async (m: Req) => {
    calls.push(m);
    if (m.type === "spec.list") {
      if (o.listError) throw new Error(o.listError);
      return { specs: o.specs ?? specs };
    }
    if (m.type === "spec.read") {
      if (o.readError) throw new Error(o.readError);
      const spec = (o.specs ?? specs).find((s) => s.path === m.path)!;
      return { ...spec, markdown: `# ${spec.title}\n\nBody for ${m.path}` };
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

  expect(all("spec-row").map((row) => row.dataset.specPath)).toEqual(specs.map((s) => s.path));
  expect(c.calls.filter((m) => m.type === "spec.read")).toMatchObject([{ type: "spec.read", cwd: "/p", path: specs[0]!.path }]);
  expect(q("spec-detail")!.textContent).toContain("Alpha spec");

  all("spec-row")[1]!.click();
  await settle();

  expect(c.calls.filter((m) => m.type === "spec.read").at(-1)).toMatchObject({ type: "spec.read", cwd: "/p", path: specs[1]!.path });
  expect(q("spec-detail")!.textContent).toContain("Beta spec");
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

it("refreshes on file changes inside the project and ignores changes elsewhere", async () => {
  const c = fake();
  await mount(c.client);
  expect(c.calls.filter((m) => m.type === "spec.list")).toHaveLength(1);

  c.changed("/p/.scratch/alpha/spec.md");
  await settle();
  expect(c.calls.filter((m) => m.type === "spec.list")).toHaveLength(2);

  c.changed("/elsewhere/spec.md");
  await settle();
  expect(c.calls.filter((m) => m.type === "spec.list")).toHaveLength(2);
});

it("asks nothing while hidden", async () => {
  const c = fake();
  await mount(c.client, false);
  expect(c.calls).toEqual([]);
});
