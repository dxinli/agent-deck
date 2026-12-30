// @module-tag user-visible
import { act, createRoot, settle } from "@/lib/test-root.svelte.ts";
import { EditorView } from "@codemirror/view";
import type {
  ArtifactListResult,
  FsReadResult,
  FsWriteResult,
  HtmlPreviewResult,
  Part,
  ScratchArtifact,
  TicketDetail,
  TicketDetailResult,
  TicketUpdateAction,
  WorkListResult,
  WorkSpecSummary,
  WorkTicketSummary,
} from "@agent-deck/protocol";
import { emptySession, type SessionView } from "@web/store.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Client } from "@/files/files-panel.types.ts";
import WorkPanel from "./work-panel.svelte";

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never;

const openSpec: WorkSpecSummary = { source: "scratch", slug: "login", title: "Login flow", path: "/p/.scratch/login/spec.md", status: "open" };
const closedSpec: WorkSpecSummary = { source: "github", id: "9", title: "Old spec", status: "closed" };

const openTicket = (id: string, feature: string, title: string): TicketDetail => ({
  id,
  title,
  source: "scratch",
  status: "ready-for-agent",
  labels: [],
  blockers: [],
  blocked: false,
  claimed: false,
  completed: false,
  frontier: true,
  feature,
  path: `/p/.scratch/${feature}/issues/${id.split("/")[1]}-x.md`,
  body: `# ${id}: ${title}\n\nBody\n\n- [ ] Check\n`,
  acceptance: [{ index: 0, text: "Check", checked: false }],
});

const blockedTicket: TicketDetail = {
  id: "login/02",
  title: "Blocked API work",
  source: "scratch",
  status: "ready-for-agent",
  labels: [],
  blockers: ["01"],
  blocked: true,
  claimed: false,
  completed: false,
  frontier: false,
  feature: "login",
  path: "/p/.scratch/login/issues/02-x.md",
  body: "# 02: Blocked API work\n",
  acceptance: [],
};

const looseTicket: TicketDetail = {
  id: "12",
  title: "Standalone GitHub ticket with a long title that truncates",
  source: "github",
  status: "claimed",
  labels: ["bug"],
  blockers: ["3"],
  blocked: true,
  claimed: true,
  completed: false,
  frontier: false,
  body: "GitHub body\n\n- [ ] A\n",
  acceptance: [{ index: 0, text: "A", checked: false }],
};

const closedTicket: TicketDetail = {
  ...openTicket("login/03", "login", "Closed child"),
  status: "resolved",
  completed: true,
  frontier: false,
};

const summaryOf = ({ body: _body, acceptance: _acceptance, ...summary }: TicketDetail): WorkTicketSummary => summary;
const withParent = (t: TicketDetail, parentKey?: string): WorkTicketSummary => {
  const s = summaryOf(t);
  return parentKey ? { ...s, parentKey } : s;
};

const trackerGithub: WorkListResult["tracker"] = { kind: "github", repo: "acme/widgets", available: true };
const trackerLocal: WorkListResult["tracker"] = { kind: "local", available: true };

const baseArtifacts: ScratchArtifact[] = [{ path: "/p/.scratch/login/report.html", title: "Login report", feature: "login" }];

function resultFor(filter: "open" | "closed" | "all", tracker: WorkListResult["tracker"] = trackerLocal): WorkListResult {
  const allTickets = [withParent(openTicket("login/01", "login", "Add form"), "scratch:login"), withParent(blockedTicket, "scratch:login"), withParent(looseTicket), withParent(closedTicket, "scratch:login")];
  const specs = [openSpec, closedSpec];
  const tickets = filter === "open" ? allTickets.filter((t) => !t.completed) : filter === "closed" ? allTickets.filter((t) => t.completed) : allTickets;
  return {
    specs: filter === "open" ? specs.filter((s) => s.status === "open") : filter === "closed" ? specs.filter((s) => s.status === "closed") : specs,
    tickets,
    artifacts: baseArtifacts,
    tracker,
    source: tracker.kind === "github" ? "github" : "scratch",
    fallback: false,
  };
}

type Req = { type: string; [k: string]: unknown };
type FakeError = string | { code?: string; message: string };
const rejectWith = (e: FakeError): never => {
  if (typeof e === "string") throw new Error(e);
  throw Object.assign(new Error(e.message), e.code ? { code: e.code } : {});
};

function fake(
  o: {
    result?: (filter: string) => WorkListResult;
    listError?: FakeError;
    artifacts?: ScratchArtifact[];
    artifactListError?: FakeError;
    details?: Record<string, TicketDetail>;
    tracker?: WorkListResult["tracker"];
    fallback?: boolean;
  } = {},
) {
  const calls: Req[] = [];
  let filterResults = new Map<string, WorkListResult>();
  const details: Record<string, TicketDetail> = { ...(o.details ?? {}) };
  for (const t of [openTicket("login/01", "login", "Add form"), blockedTicket, looseTicket, closedTicket]) details[t.id] = details[t.id] ?? t;
  const disk = new Map<string, string>();
  const mtimes = new Map<string, number>();
  let clock = 100;
  for (const d of Object.values(details)) if (d.source === "scratch" && d.path) (disk.set(d.path, d.body), mtimes.set(d.path, 10));
  disk.set("/p/.scratch/login/spec.md", "# Login flow\n\nBody\n");
  mtimes.set("/p/.scratch/login/spec.md", 10);
  disk.set("/p/.scratch/login/report.html", "<h1>Report</h1>");
  mtimes.set("/p/.scratch/login/report.html", 10);
  let artifacts = o.artifacts ?? baseArtifacts;
  let fsChanged: ((m: { path: string }) => void) | undefined;
  const request = vi.fn(async (m: Req): Promise<unknown> => {
    calls.push(m);
    if (m.type === "work.list") {
      if (o.listError) rejectWith(o.listError);
      const f = String(m.filter ?? "open");
      const r = o.result ? o.result(f) : resultFor(f as "open" | "closed" | "all", o.tracker ?? trackerLocal);
      if (o.fallback) r.fallback = true;
      filterResults.set(f, r);
      return r;
    }
    if (m.type === "artifact.list") {
      if (o.artifactListError) rejectWith(o.artifactListError);
      return { artifacts } satisfies ArtifactListResult;
    }
    if (m.type === "spec.read") {
      const spec = [openSpec, closedSpec].find((s) => (s.source === "github" ? s.id === m.id : s.path === m.path))!;
      const k = spec.source === "github" ? `#${spec.id}` : spec.path;
      return { ...spec, markdown: disk.get(k) ?? `# ${spec.title}\n\nBody for ${k}`, ...(spec.source === "scratch" && { mtime: mtimes.get(k) ?? 10 }) };
    }
    if (m.type === "tickets.read") {
      const t = details[String(m.id)];
      if (!t) rejectWith({ code: "not_found", message: "no such ticket" });
      return { ticket: t } satisfies TicketDetailResult;
    }
    if (m.type === "tickets.update") {
      const action = m.action as TicketUpdateAction;
      const t = { ...details[String(m.id)]! };
      if (action.kind === "claim") Object.assign(t, { claimed: true, status: "claimed", frontier: false });
      else if (action.kind === "close") Object.assign(t, { completed: true, status: "closed", frontier: false });
      else if (action.kind === "status") t.status = action.status;
      else if (action.kind === "edit") Object.assign(t, { title: action.title, body: action.body });
      else if (action.kind === "check") t.acceptance = t.acceptance.map((x) => (x.index === action.index ? { ...x, checked: action.checked } : x));
      if (action.kind === "check" && t.path) {
        disk.set(t.path, disk.get(t.path)!.replace(/- \[[ x]\]/, action.checked ? "- [x]" : "- [ ]"));
        clock += 1;
        mtimes.set(t.path, clock);
      }
      details[String(m.id)] = t;
      for (const [f, r] of filterResults) {
        filterResults.set(f, { ...r, tickets: r.tickets.map((x) => (x.id === t.id ? { ...x, ...summaryOf(t), ...(x.parentKey ? { parentKey: x.parentKey } : {}) } : x)) });
      }
      return { ticket: t } satisfies TicketDetailResult;
    }
    if (m.type === "fs.read") {
      return { content: disk.get(String(m.path)) ?? "", mtime: mtimes.get(String(m.path)) ?? 10 } satisfies FsReadResult;
    }
    if (m.type === "fs.write") {
      if (m.baseMtime !== undefined && m.baseMtime !== mtimes.get(String(m.path))) rejectWith({ code: "conflict", message: "changed on disk" });
      disk.set(String(m.path), String(m.content ?? ""));
      clock += 1;
      mtimes.set(String(m.path), clock);
      return { mtime: clock } satisfies FsWriteResult;
    }
    if (m.type === "fs.htmlPreview") {
      const mtime = mtimes.get(String(m.path)) ?? 1;
      return { url: `/preview/x?v=${mtime}`, size: 12, mtime } satisfies HtmlPreviewResult;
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
    setDetails: (id: string, d: TicketDetail) => void (details[id] = d),
    setArtifacts: (next: ScratchArtifact[]) => {
      artifacts = next;
      for (const r of filterResults.values()) r.artifacts = next;
    },
    disk: (path: string) => disk.get(path),
    setDisk: (path: string, content: string, mtime?: number) => {
      disk.set(path, content);
      if (mtime !== undefined) mtimes.set(path, mtime);
    },
    mtime: (path: string) => mtimes.get(path) ?? 10,
  };
}

function sessionView(): SessionView {
  const parts = new Map<string, Part>();
  const publish: Part = {
    type: "tool_call",
    id: "a1",
    toolUseId: "tu1",
    tool: "Artifact",
    input: { action: "publish", title: "Remote report", file_path: "/p/report.html" },
    status: "done",
    endedAt: 2,
  };
  const result: Part = { type: "tool_result", id: "tu1:result", toolUseId: "tu1", output: "Published at https://claude.ai/artifact/abc123", isError: false };
  parts.set(publish.id, publish);
  parts.set(result.id, result);
  return { ...emptySession(), order: [publish.id, result.id], parts };
}

const q = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const all = <T extends HTMLElement = HTMLElement>(id: string) => [...document.querySelectorAll<T>(`[data-testid="${id}"]`)];
const roots: { unmount(): void }[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  localStorage.clear();
});

async function mount(client: Client, o: { view?: SessionView; visible?: boolean } = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  roots.push(root);
  const render = (visible = o.visible ?? true) => act(() => root.render(WorkPanel, { client, cwd: "/p", view: o.view, visible }));
  await render();
  return {
    root,
    setVisible: async (visible: boolean) => render(visible),
    refresh: async () => {
      q<HTMLButtonElement>("work-refresh")!.click();
      await settle();
    },
  };
}

it("lists grouped Specs and Tickets by default with Open filter, progress, status badges, blockers and collapsed Unlinked", async () => {
  const c = fake();
  await mount(c.client);
  expect(c.calls.filter((m) => m.type === "work.list")).toEqual([expect.objectContaining({ cwd: "/p", filter: "open" })]);
  expect(q("work-panel")).not.toBeNull();
  expect(q("work-tracker")!.textContent).toContain("Local tracker");
  expect(all("spec-row").map((r) => r.dataset.specKey)).toEqual(["scratch:login"]);
  expect(q("work-spec-group")!.getAttribute("data-spec-status")).toBe("open");
  expect(q("work-spec-toggle")!.getAttribute("aria-expanded")).toBe("true");
  expect(q("work-spec-progress")!.textContent).toBe("0/2");
  expect(all("ticket-row").map((r) => r.dataset.ticketId)).toEqual(["login/01", "login/02"]);
  expect(q("ticket-row")!.textContent).toContain("login/01");
  expect(q("ticket-row")!.textContent).toContain("Add form");
  expect(q("work-ticket-status")!.textContent).toBe("Frontier");
  expect(q("work-ticket-blocker")).not.toBeNull();
  expect(q("work-ticket-blocker")!.getAttribute("title")).toContain("01");
  // Labels and feature stay out of the compact list.
  expect(q("work-panel")!.textContent).not.toContain("bug");
  // Unlinked is collapsed at the end and opens on click.
  expect(q("work-unlinked-group")!.textContent).toContain("Unlinked");
  expect(all("ticket-row").some((r) => r.dataset.ticketId === "12")).toBe(false);
  q("work-unlinked-toggle")!.click();
  await settle();
  expect(all("ticket-row").some((r) => r.dataset.ticketId === "12")).toBe(true);
  const loose = all("ticket-row").find((r) => r.dataset.ticketId === "12")!;
  expect(loose.textContent).toContain("#12");
  expect(loose.querySelector('[data-testid="work-ticket-status"]')!.textContent).toBe("Blocked");
});

it("switches Open | Closed | All with server-side filter requests and remembers the choice per browser", async () => {
  const c = fake();
  await mount(c.client);
  q("work-filter-all")!.click();
  await vi.waitFor(() => expect(c.calls.some((m) => m.type === "work.list" && m.filter === "all")).toBe(true));
  await settle();
  expect(q("work-filter-all")!.getAttribute("aria-pressed")).toBe("true");
  expect(all("spec-row").map((r) => r.dataset.specKey)).toEqual(["scratch:login", "github:9"]);
  expect(q("work-spec-progress")!.textContent).toBe("1/3");
  // Closed spec group is collapsed by default; open stays expanded.
  const groups = all("work-spec-group");
  expect(groups[0]!.querySelector('[data-testid="work-spec-toggle"]')!.getAttribute("aria-expanded")).toBe("true");
  expect(groups[1]!.querySelector('[data-testid="work-spec-toggle"]')!.getAttribute("aria-expanded")).toBe("false");
  expect(groups[1]!.querySelector('[data-testid="ticket-row"]')).toBeNull();

  q("work-filter-closed")!.click();
  await vi.waitFor(() => expect(c.calls.some((m) => m.type === "work.list" && m.filter === "closed")).toBe(true));
  await settle();
  expect(localStorage.getItem("agent-deck.workFilter")).toBe("closed");
  expect(all("spec-row").map((r) => r.dataset.specKey)).toEqual(["github:9"]);

  // Remembered on the next mount.
  const callsBefore = c.calls.length;
  await mount(c.client);
  const listCalls = c.calls.slice(callsBefore).filter((m) => m.type === "work.list");
  expect(listCalls[0]).toMatchObject({ filter: "closed" });
  expect(q("work-filter-closed")!.getAttribute("aria-pressed")).toBe("true");
});

it("switches to the Artifacts view, groups pages by feature, remembers the view and opens the preview dialog", async () => {
  const c = fake();
  await mount(c.client, { view: sessionView() });
  const listsBeforeView = c.calls.filter((m) => m.type === "work.list").length;
  q("work-view-artifacts")!.click();
  await settle();
  expect(q("work-artifact-list")).not.toBeNull();
  expect(q("work-spec-list")).toBeNull();
  expect(q("work-filter")).toBeNull();
  expect(c.calls.filter((m) => m.type === "work.list")).toHaveLength(listsBeforeView);
  expect(localStorage.getItem("agent-deck.workView")).toBe("artifacts");
  expect(q("work-artifact-feature")!.textContent).toBe("login");
  expect(q("scratch-artifact-row")!.textContent).toContain("Login report");
  expect(q("session-artifact-row")!.textContent).toContain("Remote report");

  q("scratch-artifact-row")!.click();
  await vi.waitFor(() => expect(q("work-detail-dialog")).not.toBeNull());
  await vi.waitFor(() => expect(q("artifact-preview")).not.toBeNull());
  expect(q("artifact-preview")!.getAttribute("src")).toContain("/preview/x");
  expect(c.calls.some((m) => m.type === "fs.read" && m.path === "/p/.scratch/login/report.html")).toBe(true);
  q("work-dialog-close")!.click();
  await vi.waitFor(() => expect(q("work-detail-dialog")).toBeNull());

  q("session-artifact-row")!.click();
  await vi.waitFor(() => expect(q("session-artifact-detail")).not.toBeNull());
  expect(q("session-artifact-link")!.textContent).toBe("https://claude.ai/artifact/abc123");
  q("work-dialog-close")!.click();
  await vi.waitFor(() => expect(q("work-detail-dialog")).toBeNull());

  // View choice survives a remount, showing the cached list while revalidating.
  await mount(c.client, { view: sessionView() });
  expect(q("work-artifact-list")).not.toBeNull();
  expect(q("work-view-artifacts")!.getAttribute("aria-pressed")).toBe("true");
});

it("clicking a Spec opens the existing detail dialog, reads its body and saves a scratch spec through fs.write", async () => {
  const c = fake();
  await mount(c.client);
  q("spec-row")!.click();
  await vi.waitFor(() => expect(q("spec-preview")).not.toBeNull());
  await vi.waitFor(() => expect(q("spec-preview")!.textContent).toContain("Body"));
  expect(c.calls.some((m) => m.type === "spec.read" && m.path === "/p/.scratch/login/spec.md")).toBe(true);
  q("work-mode-edit")!.click();
  await settle();
  const save = q<HTMLButtonElement>("work-save")!;
  expect(save.disabled).toBe(true);
  q("work-dialog-close")!.click();
  await vi.waitFor(() => expect(q("work-detail-dialog")).toBeNull());
});

it("clicking a Ticket opens the detail dialog with actions, acceptance and edits through tickets.update / fs.write", async () => {
  const c = fake();
  await mount(c.client);
  all("ticket-row")[0]!.click();
  await vi.waitFor(() => expect(q("ticket-preview")).not.toBeNull());
  await vi.waitFor(() => expect(q("ticket-dialog-meta")!.textContent).toContain("login/01"));
  expect(q("ticket-body")!.textContent).toContain("Body");
  expect(all("ticket-acceptance-item")).toHaveLength(1);
  (all("ticket-acceptance-item")[0] as HTMLInputElement).click();
  await vi.waitFor(() => expect(c.calls.some((m) => m.type === "tickets.update" && (m.action as { kind?: string } | undefined)?.kind === "check")).toBe(true));
  await settle();
  expect(c.disk("/p/.scratch/login/issues/01-x.md")).toContain("- [x] Check");
  // The action revalidates the list.
  expect(c.calls.filter((m) => m.type === "work.list").length).toBeGreaterThan(1);

  const claim = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="work-detail-dialog"] button')].find((b) => b.textContent === "Claim")!;
  claim.click();
  await vi.waitFor(() => expect(c.calls.some((m) => m.type === "tickets.update" && (m.action as { kind?: string } | undefined)?.kind === "claim")).toBe(true));
  await settle();
  q("work-dialog-close")!.click();
  await vi.waitFor(() => expect(q("work-detail-dialog")).toBeNull());
});

it("edits a GitHub ticket title and body with tickets.update edit", async () => {
  const detail: TicketDetail = { ...looseTicket, id: "12" };
  const c = fake({ details: { "12": detail } });
  await mount(c.client);
  q("work-unlinked-toggle")!.click();
  await settle();
  all("ticket-row").find((r) => r.dataset.ticketId === "12")!.click();
  await vi.waitFor(() => expect(q("ticket-dialog-meta")).not.toBeNull());
  q("work-mode-edit")!.click();
  await settle();
  const title = q<HTMLInputElement>("ticket-title-input")!;
  title.value = "Renamed";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
  q("work-save")!.click();
  await vi.waitFor(() => expect(c.calls.some((m) => m.type === "tickets.update" && (m.action as { kind?: string } | undefined)?.kind === "edit")).toBe(true));
  const call = c.calls.find((m) => m.type === "tickets.update" && (m.action as { kind?: string } | undefined)?.kind === "edit")!;
  expect(call.action).toMatchObject({ kind: "edit", title: "Renamed" });
});

it("shows cached data immediately on reopen while revalidating, does not refetch when visibility switches, and refreshes fresh on demand", async () => {
  const c = fake();
  const m = await mount(c.client);
  await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
  expect(c.calls.filter((x) => x.type === "work.list")).toHaveLength(1);

  await m.setVisible(false);
  await m.setVisible(true);
  expect(c.calls.filter((x) => x.type === "work.list")).toHaveLength(1);

  // Reopen in a new component: the cached list paints before the revalidation reply arrives.
  act(() => m.root.unmount());
  const baseRequest = c.client.request as unknown as (msg: Req) => Promise<unknown>;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((r) => (release = r));
  let held = false;
  (c.client as unknown as { request: (msg: Req) => Promise<unknown> }).request = async (msg) => {
    if (msg.type === "work.list" && !held) {
      held = true;
      c.calls.push(msg);
      await gate;
      return resultFor("open", trackerLocal);
    }
    return baseRequest(msg);
  };
  const m2 = await mount(c.client);
  // Cached rows show while the background request is still in flight.
  expect(all("spec-row")).toHaveLength(1);
  expect(c.calls.filter((x) => x.type === "work.list")).toHaveLength(2);
  release?.();
  await settle();
  void m2;

  // Manual Refresh forces fresh and re-reads the open detail.
  q("spec-row")!.click();
  await vi.waitFor(() => expect(q("spec-preview")).not.toBeNull());
  const reads = c.calls.filter((x) => x.type === "spec.read").length;
  await m2.refresh();
  await vi.waitFor(() => expect(c.calls.some((x) => x.type === "work.list" && x.fresh === true)).toBe(true));
  await vi.waitFor(() => expect(c.calls.filter((x) => x.type === "spec.read").length).toBeGreaterThan(reads));
});

it("invalidates and refreshes on .scratch fs.changed events, ignores other paths, and refreshes Artifacts with its own request", async () => {
  const c = fake();
  await mount(c.client);
  await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
  const before = c.calls.filter((x) => x.type === "work.list").length;
  c.changed("/p/src/app.ts");
  await settle();
  expect(c.calls.filter((x) => x.type === "work.list")).toHaveLength(before);
  c.changed("/p/.scratch/login/spec.md");
  await vi.waitFor(() => expect(c.calls.filter((x) => x.type === "work.list").length).toBeGreaterThan(before));

  q("work-view-artifacts")!.click();
  await settle();
  const artifactCalls = c.calls.filter((x) => x.type === "artifact.list").length;
  q<HTMLButtonElement>("work-refresh")!.click();
  await vi.waitFor(() => expect(c.calls.filter((x) => x.type === "artifact.list").length).toBe(artifactCalls + 1));
});

it("asks nothing while hidden", async () => {
  const hidden = fake();
  const m = await mount(hidden.client, { visible: false });
  expect(hidden.calls).toEqual([]);
  await m.setVisible(true);
  await vi.waitFor(() => expect(hidden.calls.some((x) => x.type === "work.list")).toBe(true));
});

it("shows empty, error and tracker fallback states", async () => {
  const empty = fake({ result: () => ({ specs: [], tickets: [], artifacts: [], tracker: trackerLocal, source: "scratch" as const, fallback: false }) });
  const m1 = await mount(empty.client);
  await vi.waitFor(() => expect(q("work-empty")).not.toBeNull());
  act(() => m1.root.unmount());
  document.body.innerHTML = "";

  const errored = fake({ listError: "boom" });
  const m2 = await mount(errored.client);
  await vi.waitFor(() => expect(q("work-list-error")).not.toBeNull());
  expect(q("work-list-error")!.textContent).toContain("boom");
  act(() => m2.root.unmount());
  document.body.innerHTML = "";

  const fallback = fake({ tracker: { kind: "github", repo: "acme/widgets", available: false, reason: "not logged in" } as WorkListResult["tracker"], fallback: true });
  await mount(fallback.client);
  await vi.waitFor(() => expect(q("work-tracker")).not.toBeNull());
  expect(q("work-tracker")!.textContent).toContain("Tracker unavailable");
  expect(q("work-tracker")!.textContent).toContain("only local");
});

it("supports GitHub Spec rows read-only in the detail dialog", async () => {
  const c = fake({ result: () => resultFor("all", trackerGithub) });
  await mount(c.client);
  q("work-filter-all")!.click();
  await vi.waitFor(() => expect(all("spec-row")).toHaveLength(2));
  all("spec-row").find((r) => r.dataset.specKey === "github:9")!.click();
  await vi.waitFor(() => expect(q("spec-preview")).not.toBeNull());
  await vi.waitFor(() => expect(q("spec-preview")!.textContent).toContain("Body for #9"));
  expect(q("work-mode-edit")).toBeNull();
});

it("edits and saves a scratch spec through fs.write, then revalidates the list", async () => {
  const c = fake();
  await mount(c.client);
  q("spec-row")!.click();
  await vi.waitFor(() => expect(q("spec-preview")).not.toBeNull());
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "DRAFT " } }));
  await settle();
  expect(q<HTMLButtonElement>("work-save")!.disabled).toBe(false);
  const listsBefore = c.calls.filter((m) => m.type === "work.list").length;
  q("work-save")!.click();
  await vi.waitFor(() => expect(c.disk("/p/.scratch/login/spec.md")).toContain("DRAFT"));
  await vi.waitFor(() => expect(c.calls.filter((m) => m.type === "work.list").length).toBeGreaterThan(listsBefore));
  expect(c.calls.find((m) => m.type === "fs.write")).toMatchObject({ path: "/p/.scratch/login/spec.md", baseMtime: 10 });
});

it("shows a save conflict for a scratch spec and reloads from disk on request", async () => {
  const c = fake();
  await mount(c.client);
  q("spec-row")!.click();
  await vi.waitFor(() => expect(q("spec-preview")).not.toBeNull());
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "MINE " } }));
  await settle();
  c.setDisk("/p/.scratch/login/spec.md", "# Changed on disk\n", 99);
  q("work-save")!.click();
  await vi.waitFor(() => expect(q("spec-conflict")).not.toBeNull());
  q("spec-reload")!.click();
  await settle();
  expect(q("spec-conflict")).toBeNull();
  q("work-mode-preview")!.click();
  await vi.waitFor(() => expect(q("spec-preview")!.textContent).toContain("Changed on disk"));
});

it("edits and saves a scratch ticket through fs.write and refreshes its dialog", async () => {
  const c = fake();
  await mount(c.client);
  all("ticket-row")[0]!.click();
  await vi.waitFor(() => expect(q("ticket-preview")).not.toBeNull());
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "EDITED " } }));
  await settle();
  q("work-save")!.click();
  await vi.waitFor(() => expect(c.disk("/p/.scratch/login/issues/01-x.md")).toContain("EDITED"));
  expect(c.calls.find((m) => m.type === "fs.write")).toMatchObject({ path: "/p/.scratch/login/issues/01-x.md", baseMtime: 10 });
});

it("edits and saves an Artifact from the Artifacts view", async () => {
  const c = fake();
  await mount(c.client);
  q("work-view-artifacts")!.click();
  await settle();
  q("scratch-artifact-row")!.click();
  await vi.waitFor(() => expect(q("artifact-preview")).not.toBeNull());
  await vi.waitFor(() => expect(q<HTMLButtonElement>("work-mode-edit")).not.toBeNull());
  q("work-mode-edit")!.click();
  await settle();
  const cm = EditorView.findFromDOM(q("code-editor")!.querySelector(".cm-editor")!)!;
  await act(async () => cm.dispatch({ changes: { from: 0, insert: "NEW " } }));
  await settle();
  q("work-save")!.click();
  await vi.waitFor(() => expect(c.disk("/p/.scratch/login/report.html")).toContain("NEW"));
});

describe("Work relation graph", () => {
  const graphNodes = () => all("work-graph-node");
  const graphNode = (key: string) => graphNodes().find((n) => n.dataset.nodeKey === key)!;
  const graphEdges = () => all("work-graph-edge");
  const edgeRows = (kind?: string) => graphEdges().filter((e) => !kind || e.dataset.edgeKind === kind);
  const openGraph = async () => {
    q<HTMLButtonElement>("work-graph-open")!.click();
    await vi.waitFor(() => expect(q("work-graph-dialog")).not.toBeNull());
    await settle();
  };
  const waitList = (c: ReturnType<typeof fake>, filter: string, count = 1) =>
    vi.waitFor(() => expect(c.calls.filter((m) => m.type === "work.list" && m.filter === filter).length).toBeGreaterThanOrEqual(count));

  it("opens a full-size accessible modal from the Work header with Spec/Ticket nodes, parent and blocker edges, and distinct status styles", async () => {
    const c = fake();
    await mount(c.client);
    const opener = q<HTMLButtonElement>("work-graph-open")!;
    expect(opener).not.toBeNull();
    expect(opener.getAttribute("aria-label")).toBe("Relation graph");
    expect(q("work-graph-dialog")).toBeNull();
    opener.focus();
    await openGraph();

    const dialog = q("work-graph-dialog")!;
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    // Full-size, much larger than the 480px side pane.
    expect(dialog.className).toMatch(/min\(96vw,1600px\)|1600px/);
    expect(q("work-graph-title")!.textContent).toBe("Relation graph");
    expect(document.querySelector('[aria-modal="true"]')).toBe(dialog);
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(dialog.getAttribute("aria-labelledby") === q("work-graph-title")!.id || dialog.getAttribute("aria-label")).toBeTruthy();
    // The canvas is scrollable for large graphs and places nodes from the pure layout.
    expect(q("work-graph-scroll")!.className).toContain("overflow-auto");

    // Default Open filter: only open items arrive; closed ones are not shown.
    expect(graphNodes().map((n) => `${n.dataset.nodeKind}:${n.dataset.nodeKey}:${n.dataset.status}`)).toEqual([
      "spec:scratch:login:open",
      "ticket:ticket:login/01:open",
      "ticket:ticket:login/02:blocked",
      "ticket:ticket:12:claimed",
    ]);
    expect(graphNode("scratch:login").textContent).toContain("Login flow");
    expect(graphNode("ticket:login/01").textContent).toContain("Add form");
    // Accessible names for nodes and filter controls.
    for (const n of graphNodes()) {
      expect(n.tagName).toBe("BUTTON");
      expect(n.getAttribute("aria-label")).toBeTruthy();
      expect(n.getAttribute("aria-label")).toContain(n.dataset.nodeKind === "spec" ? "Spec" : "Ticket");
    }
    expect(graphNode("scratch:login").getAttribute("aria-label")).toContain("Login flow");
    expect(graphNode("ticket:login/01").getAttribute("aria-label")).toContain("Add form");
    expect(graphNode("ticket:login/02").getAttribute("aria-label")).toContain("Blocked");
    expect(graphNode("ticket:12").getAttribute("aria-label")).toContain("Claimed");
    const filter = q("work-graph-filter")!;
    expect(filter.getAttribute("role")).toBe("group");
    expect(filter.getAttribute("aria-label")).toBe("Status filter");
    expect(q("work-graph-filter-open")!.getAttribute("aria-pressed")).toBe("true");

    // Edges are SVG elements behind the nodes: parent solid lines, blocker dashed arrow.
    const parent = edgeRows("parent");
    expect(parent.map((e) => `${e.dataset.from}->${e.dataset.to}`)).toEqual(["scratch:login->ticket:login/01", "scratch:login->ticket:login/02"]);
    const blocker = edgeRows("blocker");
    expect(blocker.map((e) => `${e.dataset.from}->${e.dataset.to}`)).toEqual(["ticket:login/02->ticket:login/01"]);
    const parentPath = parent[0]!.querySelector("path")!;
    expect(parentPath.getAttribute("d")).toMatch(/^M /);
    expect(parentPath.getAttribute("stroke-dasharray")).toBeNull();
    expect(parentPath.getAttribute("marker-end")).toBeNull();
    const blockerPath = blocker[0]!.querySelector("path")!;
    expect(blockerPath.getAttribute("d")).toMatch(/^M /);
    expect(blockerPath.getAttribute("stroke-dasharray")).toBeTruthy();
    expect(blockerPath.getAttribute("marker-end")).toBeTruthy();
    for (const e of graphEdges()) {
      expect(e.querySelector("title")?.textContent).toBeTruthy();
      expect(e.getAttribute("aria-label")).toBeTruthy();
    }
    const svg = q("work-graph-edges")!;
    const firstNode = graphNodes()[0]!;
    expect(svg.compareDocumentPosition(firstNode) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Switch to All from the modal: shared filter updates, a work.list request is sent, and closed items/styles appear.
    q("work-graph-filter-all")!.click();
    await waitList(c, "all");
    await vi.waitFor(() => expect(graphNode("github:9")).toBeTruthy());
    expect(q("work-filter-all")!.getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("agent-deck.workFilter")).toBe("all");
    expect(graphNode("github:9").dataset.status).toBe("closed");
    expect(graphNode("ticket:login/03").dataset.status).toBe("closed");
    expect(edgeRows("parent").map((e) => e.dataset.to)).toContain("ticket:login/03");
    // Distinct visual styles for the four statuses.
    const classes = new Map(["open", "claimed", "blocked", "closed"].map((s) => [s, graphNodes().find((n) => n.dataset.status === s)!.className]));
    expect(new Set(classes.values()).size).toBe(4);
    expect(classes.get("blocked")).not.toBe(classes.get("open"));
    expect(classes.get("claimed")).not.toBe(classes.get("blocked"));
    expect(classes.get("closed")).not.toBe(classes.get("open"));

    // Focus is trapped inside the modal: Tab on the last control wraps to the first.
    const last = graphNodes().at(-1)!;
    last.focus();
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    last.dispatchEvent(tab);
    await settle();
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(q("work-graph-filter-open"));

    // Escape closes the modal and returns focus to the header button.
    const esc = (target: Element = document.activeElement ?? document.body) => target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    esc();
    await vi.waitFor(() => expect(q("work-graph-dialog")).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("shares the Open | Closed | All filter with the page, re-requests and updates nodes and edges, and remembers it", async () => {
    const c = fake();
    await mount(c.client);
    await openGraph();
    q("work-graph-filter-closed")!.click();
    await waitList(c, "closed");
    await vi.waitFor(() => expect(graphNodes().every((n) => n.dataset.status === "closed")).toBe(true));
    expect(q("work-filter-closed")!.getAttribute("aria-pressed")).toBe("true");
    expect(q("work-graph-filter-closed")!.getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("agent-deck.workFilter")).toBe("closed");
    expect(graphNodes().map((n) => n.dataset.nodeKey)).toEqual(["github:9", "ticket:login/03"]);
    expect(edgeRows("parent")).toHaveLength(0);

    q("work-graph-filter-all")!.click();
    await waitList(c, "all");
    await vi.waitFor(() => expect(graphNode("scratch:login")).toBeTruthy());
    expect(q("work-filter-all")!.getAttribute("aria-pressed")).toBe("true");
    expect(q("work-graph-filter-all")!.getAttribute("aria-pressed")).toBe("true");
    expect(edgeRows("parent").map((e) => e.dataset.to)).toEqual(["ticket:login/01", "ticket:login/02", "ticket:login/03"]);
    expect(edgeRows("blocker")).toHaveLength(1);
    q("work-graph-close")!.click();
    await vi.waitFor(() => expect(q("work-graph-dialog")).toBeNull());
    // The page list follows the shared filter and its requests.
    expect(all("spec-row").map((r) => r.dataset.specKey)).toEqual(["scratch:login", "github:9"]);

    // Reopening remembers the filter and shows it pressed.
    await openGraph();
    expect(q("work-graph-filter-all")!.getAttribute("aria-pressed")).toBe("true");

    // Back to the default Open filter through the modal: shared state and node set follow.
    q("work-graph-filter-open")!.click();
    await waitList(c, "open");
    await vi.waitFor(() => expect(graphNodes().map((n) => n.dataset.nodeKey)).toEqual(["scratch:login", "ticket:login/01", "ticket:login/02", "ticket:12"]));
    // Result sets request each filter once (the same work.list request as the page).
    expect(c.calls.filter((m) => m.type === "work.list").map((m) => m.filter)).toEqual(expect.arrayContaining(["open", "closed", "all"]));
  });

  it("clicking a Spec or Ticket node closes the graph and opens the existing detail dialog, returning focus to the graph button", async () => {
    const c = fake();
    await mount(c.client);
    const opener = q<HTMLButtonElement>("work-graph-open")!;
    await openGraph();
    graphNode("scratch:login").click();
    await vi.waitFor(() => expect(q("work-graph-dialog")).toBeNull());
    await vi.waitFor(() => expect(q("work-detail-dialog")).not.toBeNull());
    await vi.waitFor(() => expect(q("spec-preview")?.textContent).toContain("Body"));
    expect(document.querySelectorAll('[aria-modal="true"]')).toHaveLength(1);
    expect(c.calls.some((m) => m.type === "spec.read" && m.path === "/p/.scratch/login/spec.md")).toBe(true);
    q("work-dialog-close")!.click();
    await vi.waitFor(() => expect(q("work-detail-dialog")).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));

    await openGraph();
    graphNode("ticket:login/01").click();
    await vi.waitFor(() => expect(q("work-graph-dialog")).toBeNull());
    await vi.waitFor(() => expect(q("work-detail-dialog")).not.toBeNull());
    await vi.waitFor(() => expect(q("ticket-dialog-meta")?.textContent).toContain("login/01"));
    expect(document.querySelectorAll('[aria-modal="true"]')).toHaveLength(1);
    // Existing detail actions are preserved.
    expect([...document.querySelectorAll<HTMLButtonElement>('[data-testid="work-detail-dialog"] button')].some((b) => b.textContent === "Claim")).toBe(true);
    q("work-dialog-close")!.click();
    await vi.waitFor(() => expect(q("work-detail-dialog")).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
  });
});
