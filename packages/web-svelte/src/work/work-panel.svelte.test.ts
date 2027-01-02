// @module-tag user-visible
import { act, createRoot, settle } from "@/lib/test-root.svelte.ts";
import { EditorView } from "@codemirror/view";
import type {
  ArtifactListResult,
  FsReadResult,
  FsWriteResult,
  HtmlPreviewResult,
  ScratchArtifact,
  TicketDetail,
  TicketDetailResult,
  TicketUpdateAction,
  WorkListResult,
  WorkSpecSummary,
  WorkTicketSummary,
  WorkflowRunSummary,
} from "@agent-deck/protocol";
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
  // Server-side progress counts every child, including the closed one hidden by Open/Closed.
  const specs = [{ ...openSpec, progress: { done: 1, total: 3 } }, { ...closedSpec, progress: { done: 0, total: 0 } }];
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
    workflowError?: FakeError;
    workflowAction?: (m: Req) => unknown;
    restartError?: FakeError;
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
  let workflowRunsChanged: ((m: { cwd: string; runs: WorkflowRunSummary[] }) => void) | undefined;
  const actionRuns: WorkflowRunSummary[] = [];
  const request = vi.fn(async (m: Req): Promise<unknown> => {
    calls.push(m);
    if (m.type === "work.list") {
      if (o.listError) rejectWith(o.listError);
      const f = String(m.filter ?? "open");
      const base = o.result ? o.result(f) : resultFor(f as "open" | "closed" | "all", o.tracker ?? trackerLocal);
      const r = base.runs === undefined && actionRuns.length ? { ...base, runs: [...actionRuns] } : base;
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
    if (m.type === "tui.restart") {
      if (o.restartError) rejectWith(o.restartError);
      return { session: { id: m.sessionId, cwd: "/p", state: "running", cli: "claude", capabilities: {}, title: "Restarted" }, resumed: true };
    }
    if (m.type === "workflow.action") {
      if (o.workflowError) rejectWith(o.workflowError);
      if (o.workflowAction) return o.workflowAction(m);
      const action = String(m.action);
      if (action === "grill-with-docs") {
        const topic = String(m.topic ?? "");
        const slug = topic.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "grill-20260101";
        const sessionId = `action-session-${calls.filter((x) => x.type === "workflow.action").length}`;
        const run: WorkflowRunSummary = {
          sessionId,
          cwd: "/p",
          action: "grill-with-docs",
          status: "waiting",
          expected: "none",
          actions: ["publish-notes"],
          title: topic,
          sessionState: "idle",
          topic,
          slug,
        };
        actionRuns.unshift(run);
        return {
          session: { id: sessionId, cwd: "/p", state: "idle", cli: "claude", capabilities: {}, title: topic },
          run,
          reused: false,
        };
      }
      if (action === "publish-notes") {
        const target = m.target as { kind: "grilling"; sessionId: string } | undefined;
        expect(target, "publish-notes targets the Grilling run through target").toMatchObject({ kind: "grilling" });
        const sessionId = target?.sessionId ?? "";
        const existing =
          actionRuns.find((r) => r.sessionId === sessionId) ??
          [...filterResults.values()].flatMap((r) => r.runs ?? []).find((r) => r.sessionId === sessionId);
        const run: WorkflowRunSummary = {
          ...(existing ?? {
            sessionId,
            cwd: "/p",
            action: "grill-with-docs" as const,
            status: "waiting" as const,
            expected: "none" as const,
            actions: [] as WorkflowRunSummary["actions"],
            title: "Grill",
            sessionState: "idle" as const,
          }),
          expected: "grilling-artifact",
          status: "waiting",
          actions: ["publish-notes"],
          sessionState: "idle",
        };
        const i = actionRuns.findIndex((r) => r.sessionId === sessionId);
        if (i >= 0) actionRuns[i] = run;
        else actionRuns.unshift(run);
        return {
          session: { id: sessionId, cwd: "/p", state: "idle", cli: "claude", capabilities: {}, title: run.title },
          run,
          reused: false,
        };
      }
      const target = m.target as WorkflowRunSummary["target"];
      const targetKey = target?.kind === "spec" ? target.key : target?.kind === "ticket" ? target.id : undefined;
      const expected = action === "implement" || action === "implement-spec" ? "none" : "new-ticket";
      const sessionId = `action-session-${calls.filter((x) => x.type === "workflow.action").length}`;
      const run: WorkflowRunSummary = {
        sessionId,
        cwd: "/p",
        action: action as WorkflowRunSummary["action"],
        target,
        targetKey,
        status: "waiting",
        expected,
        actions: [],
        title: `${action} target`,
        sessionState: "idle",
      };
      actionRuns.unshift(run);
      return {
        session: { id: sessionId, cwd: "/p", state: "idle", cli: "claude", capabilities: {}, title: `${action} target` },
        run,
        reused: false,
      };
    }
    return {};
  });
  const client = {
    request,
    onFsChanged: (fn: (m: { path: string }) => void) => {
      fsChanged = fn;
      return () => void (fsChanged = undefined);
    },
    onWorkflowRuns: (fn: (m: { cwd: string; runs: WorkflowRunSummary[] }) => void) => {
      workflowRunsChanged = fn;
      return () => void (workflowRunsChanged = undefined);
    },
  } as unknown as Client;
  return {
    client,
    calls,
    changed: (path: string) => fsChanged?.({ path }),
    emitRuns: (runs: WorkflowRunSummary[], cwd = "/p") => workflowRunsChanged?.({ cwd, runs }),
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

const q = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const all = <T extends HTMLElement = HTMLElement>(id: string) => [...document.querySelectorAll<T>(`[data-testid="${id}"]`)];
const roots: { unmount(): void }[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  localStorage.clear();
});

async function mount(client: Client, o: { visible?: boolean; side?: string; onOpenSession?: (sessionId: string) => void } = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  roots.push(root);
  const render = (visible = o.visible ?? true) => act(() => root.render(WorkPanel, { client, cwd: "/p", side: o.side, visible, onOpenSession: o.onOpenSession }));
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
  expect.soft(c.calls.filter((m) => m.type === "work.list"), "c.calls.filter((m) => m.type === \"work.list\")").toEqual([expect.objectContaining({ cwd: "/p", filter: "open" })]);
  expect.soft(q("work-panel"), "q(\"work-panel\")").not.toBeNull();
  // A healthy tracker adds no header row.
  expect.soft(q("work-tracker"), "healthy tracker row is hidden").toBeNull();
  expect.soft(all("spec-row").map((r) => r.dataset.specKey), "all(\"spec-row\").map((r) => r.dataset.specKey)").toEqual(["scratch:login"]);
  expect.soft(q("work-spec-group")!.getAttribute("data-spec-status"), "q(\"work-spec-group\")!.getAttribute(\"data-spec-status\")").toBe("open");
  expect.soft(q("work-spec-toggle")!.getAttribute("aria-expanded"), "q(\"work-spec-toggle\")!.getAttribute(\"aria-expanded\")").toBe("true");
  expect.soft(q("work-spec-progress")!.textContent, "q(\"work-spec-progress\")!.textContent").toBe("1/3");
  expect.soft(all("ticket-row").map((r) => r.dataset.ticketId), "all(\"ticket-row\").map((r) => r.dataset.ticketId)").toEqual(["login/01", "login/02"]);
  expect.soft(q("ticket-row")!.textContent, "q(\"ticket-row\")!.textContent").toContain("login/01");
  expect.soft(q("ticket-row")!.textContent, "q(\"ticket-row\")!.textContent").toContain("Add form");
  expect.soft(q("work-ticket-status")!.textContent, "q(\"work-ticket-status\")!.textContent").toBe("Frontier");
  expect.soft(q("work-ticket-blocker"), "q(\"work-ticket-blocker\")").not.toBeNull();
  expect.soft(q("work-ticket-blocker")!.getAttribute("title"), "q(\"work-ticket-blocker\")!.getAttribute(\"title\")").toContain("01");
  // Labels and feature stay out of the compact list.
  expect.soft(q("work-panel")!.textContent, "Labels and feature stay out of the compact list.").not.toContain("bug");
  // Unlinked is collapsed at the end and opens on click.
  expect.soft(q("work-unlinked-group")!.textContent, "Unlinked is collapsed at the end and opens on click.").toContain("Unlinked");
  expect.soft(all("ticket-row").some((r) => r.dataset.ticketId === "12"), "Unlinked is collapsed at the end and opens on click.").toBe(false);
  q("work-unlinked-toggle")!.click();
  await settle();
  expect.soft(all("ticket-row").some((r) => r.dataset.ticketId === "12"), "all(\"ticket-row\").some((r) => r.dataset.ticketId === \"12\")").toBe(true);
  const loose = all("ticket-row").find((r) => r.dataset.ticketId === "12")!;
  expect.soft(loose.textContent, "loose.textContent").toContain("#12");
  expect.soft(loose.querySelector('[data-testid="work-ticket-status"]')!.textContent, "loose.querySelector('[data-testid=\"work-ticket-status\"]')!.textContent").toBe("Blocked");
});

it("switches Open | Closed with server-side filter requests, remembers the choice per browser, and has no All option", async () => {
  const c = fake();
  await mount(c.client);
  expect.soft(q("work-filter-all"), "All filter option is removed").toBeNull();
  q("work-filter-closed")!.click();
  await vi.waitFor(() => expect(c.calls.some((m) => m.type === "work.list" && m.filter === "closed")).toBe(true));
  await settle();
  expect.soft(q("work-filter-closed")!.getAttribute("aria-pressed"), "q(\"work-filter-closed\")!.getAttribute(\"aria-pressed\")").toBe("true");
  expect.soft(localStorage.getItem("agent-deck.workFilter"), "localStorage.getItem(\"agent-deck.workFilter\")").toBe("closed");
  expect.soft(all("spec-row").map((r) => r.dataset.specKey), "all(\"spec-row\").map((r) => r.dataset.specKey)").toEqual(["github:9"]);
  // Closed spec group is collapsed by default.
  expect.soft(q("work-spec-toggle")!.getAttribute("aria-expanded"), "q(\"work-spec-toggle\")!.getAttribute(\"aria-expanded\")").toBe("false");
  expect.soft(q("ticket-row"), "q(\"ticket-row\")").toBeNull();

  // Remembered on the next mount.
  const callsBefore = c.calls.length;
  await mount(c.client);
  const listCalls = c.calls.slice(callsBefore).filter((m) => m.type === "work.list");
  expect.soft(listCalls[0], "listCalls[0]").toMatchObject({ filter: "closed" });
  expect.soft(q("work-filter-closed")!.getAttribute("aria-pressed"), "q(\"work-filter-closed\")!.getAttribute(\"aria-pressed\")").toBe("true");
});

it("treats a stored All filter as Open now that All is removed", async () => {
  localStorage.setItem("agent-deck.workFilter", "all");
  const c = fake();
  await mount(c.client);
  await vi.waitFor(() => expect(c.calls.some((m) => m.type === "work.list" && m.filter === "open")).toBe(true));
  expect.soft(q("work-filter-open")!.getAttribute("aria-pressed"), "q(\"work-filter-open\")!.getAttribute(\"aria-pressed\")").toBe("true");
});

it("switches to the Artifacts view, groups pages by feature, remembers the view and opens the preview dialog", async () => {
  const c = fake();
  const first = await mount(c.client);
  const listsBeforeView = c.calls.filter((m) => m.type === "work.list").length;
  expect.soft(q("work-view-artifacts")!.getAttribute("aria-pressed"), "artifacts toggle starts unpressed").toBe("false");
  q("work-view-artifacts")!.click();
  await settle();
  expect.soft(q("work-artifact-list"), "q(\"work-artifact-list\")").not.toBeNull();
  expect.soft(q("work-spec-list"), "q(\"work-spec-list\")").toBeNull();
  expect.soft(q("work-filter"), "q(\"work-filter\")").toBeNull();
  expect.soft(q("work-view-artifacts")!.getAttribute("aria-pressed"), "q(\"work-view-artifacts\")!.getAttribute(\"aria-pressed\")").toBe("true");
  expect.soft(c.calls.filter((m) => m.type === "work.list"), "c.calls.filter((m) => m.type === \"work.list\")").toHaveLength(listsBeforeView);
  expect.soft(localStorage.getItem("agent-deck.workView"), "localStorage.getItem(\"agent-deck.workView\")").toBe("artifacts");
  expect.soft(q("work-artifact-feature")!.textContent, "q(\"work-artifact-feature\")!.textContent").toBe("login");
  expect.soft(q("scratch-artifact-row")!.textContent, "q(\"scratch-artifact-row\")!.textContent").toContain("Login report");

  q("scratch-artifact-row")!.click();
  await vi.waitFor(() => expect(q("work-detail-dialog")).not.toBeNull());
  await vi.waitFor(() => expect(q("artifact-preview")).not.toBeNull());
  expect.soft(q("artifact-preview")!.getAttribute("src"), "q(\"artifact-preview\")!.getAttribute(\"src\")").toContain("/preview/x");
  expect.soft(c.calls.some((m) => m.type === "fs.read" && m.path === "/p/.scratch/login/report.html"), "c.calls.some((m) => m.type === \"fs.read\" && m.path === \"/p/.scratch/login/report.html\")").toBe(true);
  q("work-dialog-close")!.click();
  await vi.waitFor(() => expect(q("work-detail-dialog")).toBeNull());

  // View choice survives a remount, showing the cached list while revalidating.
  act(() => first.root.unmount());
  await mount(c.client);
  expect.soft(q("work-artifact-list"), "q(\"work-artifact-list\")").not.toBeNull();
  expect.soft(q("work-view-artifacts")!.getAttribute("aria-pressed"), "q(\"work-view-artifacts\")!.getAttribute(\"aria-pressed\")").toBe("true");

  // The same toggle switches back to Specs & Tickets.
  q("work-view-artifacts")!.click();
  await settle();
  expect.soft(q("work-spec-list"), "q(\"work-spec-list\")").not.toBeNull();
  expect.soft(q("work-artifact-list"), "q(\"work-artifact-list\")").toBeNull();
  expect.soft(q("work-view-artifacts")!.getAttribute("aria-pressed"), "q(\"work-view-artifacts\")!.getAttribute(\"aria-pressed\")").toBe("false");
  expect.soft(localStorage.getItem("agent-deck.workView"), "localStorage.getItem(\"agent-deck.workView\")").toBe("specs");
});

it("shows one compact empty state with no section headings when the Artifacts view has nothing", async () => {
  const c = fake({ artifacts: [], result: () => ({ ...resultFor("open"), artifacts: [] }) });
  await mount(c.client);
  q("work-view-artifacts")!.click();
  await settle();
  expect.soft(q("work-artifacts-empty")!.textContent, "single empty message").toBe("No artifacts yet.");
  expect.soft(q("work-artifact-list")!.textContent, "no Project pages / Session artifacts headings").toBe("No artifacts yet.");
});

it("shows a Project Artifact without repeating its feature slug and hides Session artifacts when no Session is open", async () => {
  const feature = "grill-20270101";
  const path = `/p/.scratch/${feature}/grilling.html`;
  const title = `Grilling Notes — 运行时性能优化（范围与程度） · ${feature}`;
  const artifacts: ScratchArtifact[] = [{ path, title, feature }];
  const c = fake({ artifacts, result: () => ({ ...resultFor("open"), artifacts }) });
  await mount(c.client);
  q("work-view-artifacts")!.click();
  await settle();
  expect.soft(q("work-artifact-feature")!.textContent, "the feature is the group header").toBe(feature);
  expect.soft(q("scratch-artifact-row")!.textContent, "the row shows only the page title").toBe("Grilling Notes — 运行时性能优化（范围与程度）");
  expect.soft(document.body.textContent, "no Session artifacts section without an open Session").not.toContain("Session artifacts");
  expect.soft(document.body.textContent, "no raw noSession hint").not.toContain("Show a session");

  q("scratch-artifact-row")!.click();
  await vi.waitFor(() => expect(q("work-detail-dialog")).not.toBeNull());
  expect.soft(q("work-detail-dialog")!.textContent, "the dialog title drops the redundant slug too").toContain("Grilling Notes — 运行时性能优化（范围与程度）");
  expect.soft(q("work-detail-dialog")!.textContent, "the dialog title drops the redundant slug too").not.toContain(feature);
});

it("clicking a Spec opens the existing detail dialog, reads its body and saves a scratch spec through fs.write", async () => {
  const c = fake();
  await mount(c.client);
  q("spec-row")!.click();
  await vi.waitFor(() => expect(q("spec-preview")).not.toBeNull());
  await vi.waitFor(() => expect(q("spec-preview")!.textContent).toContain("Body"));
  expect.soft(c.calls.some((m) => m.type === "spec.read" && m.path === "/p/.scratch/login/spec.md"), "c.calls.some((m) => m.type === \"spec.read\" && m.path === \"/p/.scratch/login/spec.md\")").toBe(true);
  q("work-mode-edit")!.click();
  await settle();
  const save = q<HTMLButtonElement>("work-save")!;
  expect.soft(save.disabled, "save.disabled").toBe(true);
  q("work-dialog-close")!.click();
  await vi.waitFor(() => expect(q("work-detail-dialog")).toBeNull());
});

it("clicking a Ticket opens the detail dialog with actions, acceptance and edits through tickets.update / fs.write", async () => {
  const c = fake();
  await mount(c.client);
  all("ticket-row")[0]!.click();
  await vi.waitFor(() => expect(q("ticket-preview")).not.toBeNull());
  await vi.waitFor(() => expect(q("ticket-dialog-meta")!.textContent).toContain("login/01"));
  expect.soft(q("ticket-body")!.textContent, "q(\"ticket-body\")!.textContent").toContain("Body");
  expect.soft(all("ticket-acceptance-item"), "all(\"ticket-acceptance-item\")").toHaveLength(1);
  (all("ticket-acceptance-item")[0] as HTMLInputElement).click();
  await vi.waitFor(() => expect(c.calls.some((m) => m.type === "tickets.update" && (m.action as { kind?: string } | undefined)?.kind === "check")).toBe(true));
  await settle();
  expect.soft(c.disk("/p/.scratch/login/issues/01-x.md"), "c.disk(\"/p/.scratch/login/issues/01-x.md\")").toContain("- [x] Check");
  // The action revalidates the list.
  expect.soft(c.calls.filter((m) => m.type === "work.list").length, "The action revalidates the list.").toBeGreaterThan(1);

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
  expect.soft(call.action, "call.action").toMatchObject({ kind: "edit", title: "Renamed" });
});

it("shows cached data immediately on reopen while revalidating, does not refetch when visibility switches, and refreshes fresh on demand", async () => {
  const c = fake();
  const m = await mount(c.client);
  await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
  expect.soft(c.calls.filter((x) => x.type === "work.list"), "c.calls.filter((x) => x.type === \"work.list\")").toHaveLength(1);

  await m.setVisible(false);
  await m.setVisible(true);
  expect.soft(c.calls.filter((x) => x.type === "work.list"), "c.calls.filter((x) => x.type === \"work.list\")").toHaveLength(1);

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
  expect.soft(all("spec-row"), "Cached rows show while the background request is still in flight.").toHaveLength(1);
  expect.soft(c.calls.filter((x) => x.type === "work.list"), "Cached rows show while the background request is still in flight.").toHaveLength(2);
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
  expect.soft(c.calls.filter((x) => x.type === "work.list"), "c.calls.filter((x) => x.type === \"work.list\")").toHaveLength(before);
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
  expect.soft(hidden.calls, "hidden.calls").toEqual([]);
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
  expect.soft(q("work-list-error")!.textContent, "q(\"work-list-error\")!.textContent").toContain("boom");
  act(() => m2.root.unmount());
  document.body.innerHTML = "";

  const fallback = fake({ tracker: { kind: "github", repo: "acme/widgets", available: false, reason: "not logged in" } as WorkListResult["tracker"], fallback: true });
  await mount(fallback.client);
  await vi.waitFor(() => expect(q("work-tracker")).not.toBeNull());
  expect.soft(q("work-tracker")!.textContent, "q(\"work-tracker\")!.textContent").toContain("Tracker unavailable");
  expect.soft(q("work-tracker")!.textContent, "q(\"work-tracker\")!.textContent").toContain("only local");
});

it("supports GitHub Spec rows read-only in the detail dialog", async () => {
  const c = fake({ result: (f) => resultFor(f as "open" | "closed" | "all", trackerGithub) });
  await mount(c.client);
  q("work-filter-closed")!.click();
  await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
  all("spec-row").find((r) => r.dataset.specKey === "github:9")!.click();
  await vi.waitFor(() => expect(q("spec-preview")).not.toBeNull());
  await vi.waitFor(() => expect(q("spec-preview")!.textContent).toContain("Body for #9"));
  expect.soft(q("work-mode-edit"), "q(\"work-mode-edit\")").toBeNull();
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
  expect.soft(q<HTMLButtonElement>("work-save")!.disabled, "q<HTMLButtonElement>(\"work-save\")!.disabled").toBe(false);
  const listsBefore = c.calls.filter((m) => m.type === "work.list").length;
  q("work-save")!.click();
  await vi.waitFor(() => expect(c.disk("/p/.scratch/login/spec.md")).toContain("DRAFT"));
  await vi.waitFor(() => expect(c.calls.filter((m) => m.type === "work.list").length).toBeGreaterThan(listsBefore));
  expect.soft(c.calls.find((m) => m.type === "fs.write"), "c.calls.find((m) => m.type === \"fs.write\")").toMatchObject({ path: "/p/.scratch/login/spec.md", baseMtime: 10 });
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
  expect.soft(q("spec-conflict"), "q(\"spec-conflict\")").toBeNull();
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
  expect.soft(c.calls.find((m) => m.type === "fs.write"), "c.calls.find((m) => m.type === \"fs.write\")").toMatchObject({ path: "/p/.scratch/login/issues/01-x.md", baseMtime: 10 });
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

it("groups children under a wayfinder map parent and opens its detail through tickets.read", async () => {
  const mapSpec: WorkSpecSummary = { source: "github", id: "20", title: "Wayfinder map", status: "open", map: true, progress: { done: 1, total: 2 } };
  const mapChild: WorkTicketSummary = {
    id: "21",
    title: "Map child",
    source: "github",
    status: "open",
    labels: [],
    blockers: [],
    blocked: false,
    claimed: false,
    completed: false,
    frontier: true,
    parentKey: "github:20",
  };
  const mapDetail: TicketDetail = { ...mapChild, id: "20", title: "Wayfinder map", labels: ["wayfinder:map"], body: "# Map\n\nNotes\n", acceptance: [] };
  const c = fake({
    details: { "20": mapDetail },
    result: () => ({ specs: [mapSpec], tickets: [mapChild], artifacts: [], tracker: trackerGithub, source: "github", fallback: false }),
  });
  await mount(c.client);
  await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
  const row = q("spec-row")!;
  expect.soft(row.dataset.specKey, "row.dataset.specKey").toBe("github:20");
  expect.soft(row.dataset.specMap, "row.dataset.specMap").toBe("true");
  expect.soft(q("work-spec-progress")!.textContent, "q(\"work-spec-progress\")!.textContent").toBe("1/2");
  expect.soft(all("ticket-row").map((r) => r.dataset.ticketId), "all(\"ticket-row\").map((r) => r.dataset.ticketId)").toEqual(["21"]);
  expect.soft(q("work-unlinked-group"), "q(\"work-unlinked-group\")").toBeNull();

  // Clicking the map parent opens the existing Ticket detail dialog via tickets.read (never spec.read).
  row.click();
  await vi.waitFor(() => expect(q("work-detail-dialog")).not.toBeNull());
  await vi.waitFor(() => expect(q("ticket-dialog-meta")!.textContent).toContain("20"));
  expect.soft(c.calls.some((m) => m.type === "tickets.read" && m.id === "20"), "c.calls.some((m) => m.type === \"tickets.read\" && m.id === \"20\")").toBe(true);
  expect.soft(c.calls.some((m) => m.type === "spec.read"), "c.calls.some((m) => m.type === \"spec.read\")").toBe(false);
  q("work-dialog-close")!.click();
  await vi.waitFor(() => expect(q("work-detail-dialog")).toBeNull());

  // The relation graph draws the map parent node and opens the same dialog on pick.
  q("work-graph-open")!.click();
  await vi.waitFor(() => expect(q("work-graph-dialog")).not.toBeNull());
  const node = all("work-graph-node").find((n) => n.dataset.nodeKey === "github:20")!;
  expect.soft(node.dataset.nodeMap, "node.dataset.nodeMap").toBe("true");
  expect.soft(node.getAttribute("aria-label"), "node.getAttribute(\"aria-label\")").toContain("Map");
  expect.soft(all("work-graph-edge").map((e) => `${e.dataset.edgeKind}:${e.dataset.from}->${e.dataset.to}`), "all(\"work-graph-edge\").map((e) => `${e.dataset.edgeKind}:${e.dataset.from}->${e.dataset.to}`)").toEqual(["parent:github:20->ticket:21"]);
  node.click();
  await vi.waitFor(() => expect(q("work-graph-dialog")).toBeNull());
  await vi.waitFor(() => expect(q("ticket-dialog-meta")!.textContent).toContain("20"));
  expect.soft(c.calls.some((m) => m.type === "spec.read"), "c.calls.some((m) => m.type === \"spec.read\")").toBe(false);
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
    expect.soft(opener, "opener").not.toBeNull();
    expect.soft(opener.getAttribute("aria-label"), "opener.getAttribute(\"aria-label\")").toBe("Relation graph");
    expect.soft(q("work-graph-dialog"), "q(\"work-graph-dialog\")").toBeNull();
    opener.focus();
    await openGraph();

    const dialog = q("work-graph-dialog")!;
    expect.soft(dialog.getAttribute("role"), "dialog.getAttribute(\"role\")").toBe("dialog");
    expect.soft(dialog.getAttribute("aria-modal"), "dialog.getAttribute(\"aria-modal\")").toBe("true");
    // Full-size, much larger than the 480px side pane.
    expect.soft(dialog.className, "Full-size, much larger than the 480px side pane.").toMatch(/min\(96vw,1600px\)|1600px/);
    expect.soft(q("work-graph-title")!.textContent, "Full-size, much larger than the 480px side pane.").toBe("Relation graph");
    expect.soft(document.querySelector('[aria-modal="true"]'), "Full-size, much larger than the 480px side pane.").toBe(dialog);
    expect.soft(dialog.contains(document.activeElement), "Full-size, much larger than the 480px side pane.").toBe(true);
    expect.soft(dialog.getAttribute("aria-labelledby") === q("work-graph-title")!.id || dialog.getAttribute("aria-label"), "Full-size, much larger than the 480px side pane.").toBeTruthy();
    // The canvas is scrollable for large graphs and places nodes from the pure layout.
    expect.soft(q("work-graph-scroll")!.className, "The canvas is scrollable for large graphs and places nodes from the pure layout.").toContain("overflow-auto");

    // Default Open filter: only open items arrive; closed ones are not shown.
    expect.soft(graphNodes().map((n) => `${n.dataset.nodeKind}:${n.dataset.nodeKey}:${n.dataset.status}`), "Default Open filter: only open items arrive; closed ones are not shown.").toEqual([
      "spec:scratch:login:open",
      "ticket:ticket:login/01:open",
      "ticket:ticket:login/02:blocked",
      "ticket:ticket:12:claimed",
    ]);
    expect.soft(graphNode("scratch:login").textContent, "graphNode(\"scratch:login\").textContent").toContain("Login flow");
    expect.soft(graphNode("ticket:login/01").textContent, "graphNode(\"ticket:login/01\").textContent").toContain("Add form");
    // Accessible names for nodes and filter controls.
    for (const n of graphNodes()) {
      expect.soft(n.tagName, "n.tagName").toBe("BUTTON");
      expect.soft(n.getAttribute("aria-label"), "n.getAttribute(\"aria-label\")").toBeTruthy();
      expect.soft(n.getAttribute("aria-label"), "n.getAttribute(\"aria-label\")").toContain(n.dataset.nodeKind === "spec" ? "Spec" : "Ticket");
    }
    expect.soft(graphNode("scratch:login").getAttribute("aria-label"), "graphNode(\"scratch:login\").getAttribute(\"aria-label\")").toContain("Login flow");
    expect.soft(graphNode("ticket:login/01").getAttribute("aria-label"), "graphNode(\"ticket:login/01\").getAttribute(\"aria-label\")").toContain("Add form");
    expect.soft(graphNode("ticket:login/02").getAttribute("aria-label"), "graphNode(\"ticket:login/02\").getAttribute(\"aria-label\")").toContain("Blocked");
    expect.soft(graphNode("ticket:12").getAttribute("aria-label"), "graphNode(\"ticket:12\").getAttribute(\"aria-label\")").toContain("Claimed");
    expect.soft(q("work-graph-filter"), "The graph has no filter toggle of its own").toBeNull();

    // Edges are SVG elements behind the nodes: parent solid lines, blocker dashed arrow.
    const parent = edgeRows("parent");
    expect.soft(parent.map((e) => `${e.dataset.from}->${e.dataset.to}`), "parent.map((e) => `${e.dataset.from}->${e.dataset.to}`)").toEqual(["scratch:login->ticket:login/01", "scratch:login->ticket:login/02"]);
    const blocker = edgeRows("blocker");
    expect.soft(blocker.map((e) => `${e.dataset.from}->${e.dataset.to}`), "blocker.map((e) => `${e.dataset.from}->${e.dataset.to}`)").toEqual(["ticket:login/02->ticket:login/01"]);
    const parentPath = parent[0]!.querySelector("path")!;
    expect.soft(parentPath.getAttribute("d"), "parentPath.getAttribute(\"d\")").toMatch(/^M /);
    expect.soft(parentPath.getAttribute("stroke-dasharray"), "parentPath.getAttribute(\"stroke-dasharray\")").toBeNull();
    expect.soft(parentPath.getAttribute("marker-end"), "parentPath.getAttribute(\"marker-end\")").toBeNull();
    const blockerPath = blocker[0]!.querySelector("path")!;
    expect.soft(blockerPath.getAttribute("d"), "blockerPath.getAttribute(\"d\")").toMatch(/^M /);
    expect.soft(blockerPath.getAttribute("stroke-dasharray"), "blockerPath.getAttribute(\"stroke-dasharray\")").toBeTruthy();
    expect.soft(blockerPath.getAttribute("marker-end"), "blockerPath.getAttribute(\"marker-end\")").toBeTruthy();
    for (const e of graphEdges()) {
      expect.soft(e.querySelector("title")?.textContent, "e.querySelector(\"title\")?.textContent").toBeTruthy();
      expect.soft(e.getAttribute("aria-label"), "e.getAttribute(\"aria-label\")").toBeTruthy();
    }
    const svg = q("work-graph-edges")!;
    const firstNode = graphNodes()[0]!;
    expect.soft(svg.compareDocumentPosition(firstNode) & Node.DOCUMENT_POSITION_FOLLOWING, "svg.compareDocumentPosition(firstNode) & Node.DOCUMENT_POSITION_FOLLOWING").toBeTruthy();

    // Distinct visual styles for the four statuses across the Open and Closed filters.
    const classes = new Map(["open", "claimed", "blocked"].map((s) => [s, graphNodes().find((n) => n.dataset.status === s)!.className]));
    // Switch the page filter to Closed, then reopen the graph: it shows the closed result set.
    q("work-graph-close")!.click();
    await vi.waitFor(() => expect(q("work-graph-dialog")).toBeNull());
    q("work-filter-closed")!.click();
    await waitList(c, "closed");
    await vi.waitFor(() => expect(q("work-filter-closed")!.getAttribute("aria-pressed")).toBe("true"));
    expect.soft(localStorage.getItem("agent-deck.workFilter"), "localStorage.getItem(\"agent-deck.workFilter\")").toBe("closed");
    await openGraph();
    await vi.waitFor(() => expect(graphNode("github:9")).toBeTruthy());
    expect.soft(q("work-graph-filter"), "The graph has no filter toggle of its own").toBeNull();
    expect.soft(graphNode("github:9").dataset.status, "graphNode(\"github:9\").dataset.status").toBe("closed");
    expect.soft(graphNode("ticket:login/03").dataset.status, "graphNode(\"ticket:login/03\").dataset.status").toBe("closed");
    classes.set("closed", graphNode("github:9").className);
    expect.soft(new Set(classes.values()).size, "new Set(classes.values()).size").toBe(4);
    expect.soft(classes.get("blocked"), "classes.get(\"blocked\")").not.toBe(classes.get("open"));
    expect.soft(classes.get("claimed"), "classes.get(\"claimed\")").not.toBe(classes.get("blocked"));
    expect.soft(classes.get("closed"), "classes.get(\"closed\")").not.toBe(classes.get("open"));

    // Focus is trapped inside the modal: Tab on the last control wraps to the first.
    const last = graphNodes().at(-1)!;
    last.focus();
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    last.dispatchEvent(tab);
    await settle();
    expect.soft(tab.defaultPrevented, "tab.defaultPrevented").toBe(true);
    expect.soft(document.activeElement, "document.activeElement").toBe(q("work-graph-close"));

    // Escape closes the modal and returns focus to the header button.
    const esc = (target: Element = document.activeElement ?? document.body) => target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    esc();
    await vi.waitFor(() => expect(q("work-graph-dialog")).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("follows the Work list filter instead of offering its own, and reopens with the current filter", async () => {
    const c = fake();
    await mount(c.client);
    await openGraph();
    expect.soft(q("work-graph-filter"), "The graph has no filter toggle of its own").toBeNull();
    expect.soft(graphNodes().map((n) => n.dataset.nodeKey), "graphNodes().map((n) => n.dataset.nodeKey)").toEqual(["scratch:login", "ticket:login/01", "ticket:login/02", "ticket:12"]);
    q("work-graph-close")!.click();
    await vi.waitFor(() => expect(q("work-graph-dialog")).toBeNull());

    // Switch the list to Closed: its list updates, and the graph shows the closed result set.
    q("work-filter-closed")!.click();
    await waitList(c, "closed");
    await vi.waitFor(() => expect(all("spec-row").map((r) => r.dataset.specKey)).toEqual(["github:9"]));
    expect.soft(q("work-filter-closed")!.getAttribute("aria-pressed"), "q(\"work-filter-closed\")!.getAttribute(\"aria-pressed\")").toBe("true");
    expect.soft(localStorage.getItem("agent-deck.workFilter"), "localStorage.getItem(\"agent-deck.workFilter\")").toBe("closed");
    await openGraph();
    expect.soft(graphNodes().every((n) => n.dataset.status === "closed"), "graphNodes().every((n) => n.dataset.status === \"closed\")").toBe(true);
    expect.soft(graphNodes().map((n) => n.dataset.nodeKey), "graphNodes().map((n) => n.dataset.nodeKey)").toEqual(["github:9", "ticket:login/03"]);
    expect.soft(edgeRows("parent"), "edgeRows(\"parent\")").toHaveLength(0);
    q("work-graph-close")!.click();
    await vi.waitFor(() => expect(q("work-graph-dialog")).toBeNull());

    // Back to the default Open filter: the graph follows again.
    q("work-filter-open")!.click();
    await waitList(c, "open", 2);
    await openGraph();
    await vi.waitFor(() => expect(graphNodes().map((n) => n.dataset.nodeKey)).toEqual(["scratch:login", "ticket:login/01", "ticket:login/02", "ticket:12"]));
    // Result sets request each filter once (the same work.list request as the page).
    expect.soft(c.calls.filter((m) => m.type === "work.list").map((m) => m.filter), "Result sets request each filter once (the same work.list request as the page).").toEqual(expect.arrayContaining(["open", "closed"]));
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
    expect.soft(document.querySelectorAll('[aria-modal="true"]'), "document.querySelectorAll('[aria-modal=\"true\"]')").toHaveLength(1);
    expect.soft(c.calls.some((m) => m.type === "spec.read" && m.path === "/p/.scratch/login/spec.md"), "c.calls.some((m) => m.type === \"spec.read\" && m.path === \"/p/.scratch/login/spec.md\")").toBe(true);
    q("work-dialog-close")!.click();
    await vi.waitFor(() => expect(q("work-detail-dialog")).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));

    await openGraph();
    graphNode("ticket:login/01").click();
    await vi.waitFor(() => expect(q("work-graph-dialog")).toBeNull());
    await vi.waitFor(() => expect(q("work-detail-dialog")).not.toBeNull());
    await vi.waitFor(() => expect(q("ticket-dialog-meta")?.textContent).toContain("login/01"));
    expect.soft(document.querySelectorAll('[aria-modal="true"]'), "document.querySelectorAll('[aria-modal=\"true\"]')").toHaveLength(1);
    // Existing detail actions are preserved.
    expect.soft([...document.querySelectorAll<HTMLButtonElement>('[data-testid="work-detail-dialog"] button')].some((b) => b.textContent === "Claim"), "Existing detail actions are preserved.").toBe(true);
    q("work-dialog-close")!.click();
    await vi.waitFor(() => expect(q("work-detail-dialog")).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
  });
});

describe("Workflow actions and Workflow runs (ADR-0046)", () => {
  const specNoTickets: WorkSpecSummary = { source: "scratch", slug: "login", title: "Login flow", path: "/p/.scratch/login/spec.md", status: "open", progress: { done: 0, total: 0 } };
  const blankResult = (o: { specs?: WorkSpecSummary[]; tickets?: WorkTicketSummary[]; runs?: WorkflowRunSummary[] } = {}): WorkListResult => ({
    specs: o.specs ?? [specNoTickets],
    tickets: o.tickets ?? [],
    artifacts: [],
    tracker: trackerLocal,
    source: "scratch",
    fallback: false,
    ...(o.runs !== undefined && { runs: o.runs }),
  });
  const run = (id: string, status: WorkflowRunSummary["status"], extra: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary => ({
    sessionId: id,
    cwd: "/p",
    action: "to-tickets",
    target: { kind: "spec", key: "scratch:login" },
    targetKey: "scratch:login",
    status,
    expected: "new-ticket",
    actions: [],
    title: `to-tickets ${id}`,
    sessionState: status === "running" ? "running" : status === "waiting" ? "idle" : status === "exited" ? "exited" : "idle",
    ...extra,
  });

  it("offers to-tickets on an open Spec without linked Tickets in the row menu and detail dialog, sends workflow.action, opens the Session and shows the run row", async () => {
    const c = fake({ result: () => blankResult(), details: { "login/01": openTicket("login/01", "login", "Add form") } });
    const opened: string[] = [];
    await mount(c.client, { onOpenSession: (id) => opened.push(id) });
    await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
    expect.soft(q("work-spec-menu"), "open Spec without Tickets has a row action menu").not.toBeNull();
    const watch = c.calls.find((m) => m.type === "fs.watch");
    expect.soft(watch?.paths, "the Work pane watches local .scratch files/dirs for fs.changed refresh").toEqual(expect.arrayContaining(["/p/.scratch", "/p/.scratch/login/spec.md"]));
    q("work-spec-menu")!.click();
    await settle();
    expect.soft(q("work-spec-menu-popup"), "menu opens").not.toBeNull();
    const menuAction = q<HTMLButtonElement>("work-menu-action-to-tickets")!;
    expect.soft(menuAction.textContent, "menu action label").toContain("to-tickets");
    menuAction.click();
    await vi.waitFor(() => expect(c.calls.some((m) => m.type === "workflow.action")).toBe(true));
    const call = c.calls.find((m) => m.type === "workflow.action")!;
    expect.soft(call, "workflow.action request carries cwd/action/target").toMatchObject({ type: "workflow.action", cwd: "/p", action: "to-tickets", target: { kind: "spec", key: "scratch:login" } });
    await vi.waitFor(() => expect(opened).toEqual(["action-session-1"]));
    // The new run shows as a status row under the Spec, with an open-session entry while waiting.
    await vi.waitFor(() => expect(q("work-run-row")).not.toBeNull());
    expect.soft(q("work-run-row")!.dataset.runStatus, "run row status").toBe("waiting");
    expect.soft(q("work-run-status")!.textContent, "waiting label").toBe("Waiting for you");
    expect.soft(q("work-run-open"), "waiting run has an open-session entry").not.toBeNull();
    q("work-run-open")!.click();
    expect.soft(opened, "open-session entry opens the same Session").toEqual(["action-session-1", "action-session-1"]);
    // Clicking the run status row itself also opens it.
    q("work-run-row")!.click();
    expect.soft(opened.length, "clicking the run row opens the Session").toBe(3);

    // Workflow actions live only in the row ... menu, not in the detail dialog footer.
    q("spec-row")!.click();
    await vi.waitFor(() => expect(q("spec-preview")).not.toBeNull());
    expect.soft(q("spec-workflow-actions"), "no dialog footer workflow actions").toBeNull();
    expect.soft(q("work-action-to-tickets")).toBeNull();
    expect.soft(c.calls.filter((m) => m.type === "workflow.action")).toHaveLength(1);
    q<HTMLButtonElement>("work-dialog-close")!.click();
    await vi.waitFor(() => expect(q("work-detail-dialog")).toBeNull());
  });

  it("offers a subtle Close spec button in the Spec detail dialog and closes via spec.close", async () => {
    const s = { ...specNoTickets };
    const c = fake({ result: () => blankResult({ specs: [s] }) });
    await mount(c.client);
    await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
    expect.soft(q("spec-close")).toBeNull();
    q("spec-row")!.click();
    await vi.waitFor(() => expect(q("spec-preview")).not.toBeNull());
    const trigger = q<HTMLButtonElement>("spec-close")!;
    expect.soft(trigger.textContent?.trim()).toBe("Close spec");
    expect.soft(c.calls.some((m) => m.type === "spec.close")).toBe(false);
    trigger.click();
    await vi.waitFor(() => expect(q("spec-close-confirm")).not.toBeNull());
    // Cancelling does not close anything.
    q<HTMLButtonElement>("spec-close-no")!.click();
    await vi.waitFor(() => expect(q("spec-close-confirm")).toBeNull());
    expect.soft(c.calls.some((m) => m.type === "spec.close")).toBe(false);

    q<HTMLButtonElement>("spec-close")!.click();
    await vi.waitFor(() => expect(q("spec-close-confirm")).not.toBeNull());
    q<HTMLButtonElement>("spec-close-yes")!.click();
    await vi.waitFor(() => expect(c.calls.some((m) => m.type === "spec.close")).toBe(true));
    expect.soft(c.calls.find((m) => m.type === "spec.close")).toMatchObject({ type: "spec.close", cwd: "/p", path: s.path });
    await vi.waitFor(() => expect(q("work-detail-dialog")).toBeNull());
  });

  it("offers implement-spec on an open Spec with linked Tickets and hides actions on closed items and wayfinder map pseudo-rows", async () => {
    const closed = fake({ result: () => blankResult({ specs: [closedSpec] }), details: {} });
    const m1 = await mount(closed.client);
    await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
    expect.soft(q("work-spec-menu"), "closed Spec has no action menu").toBeNull();
    q("spec-row")!.click();
    await vi.waitFor(() => expect(q("spec-preview")).not.toBeNull());
    expect.soft(q("spec-workflow-actions"), "closed Spec dialog has no actions").toBeNull();
    act(() => m1.root.unmount());
    document.body.innerHTML = "";

    const withTickets: WorkSpecSummary = { ...specNoTickets, progress: { done: 1, total: 3 } };
    const c2 = fake({ result: () => blankResult({ specs: [withTickets], tickets: [withParent(openTicket("login/01", "login", "Add form"), "scratch:login")] }) });
    const m2 = await mount(c2.client);
    await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
    expect.soft(q("work-spec-menu"), "open Spec with linked Tickets offers implement-spec").not.toBeNull();
    q("work-spec-menu")!.click();
    await settle();
    const implementSpec = q<HTMLButtonElement>("work-menu-action-implement-spec")!;
    expect.soft(implementSpec.textContent, "Spec menu action label").toContain("implement-spec");
    implementSpec.click();
    await vi.waitFor(() => expect(c2.calls.some((m) => m.type === "workflow.action")).toBe(true));
    expect.soft(c2.calls.find((m) => m.type === "workflow.action"), "implement-spec sends the Spec target").toMatchObject({ type: "workflow.action", cwd: "/p", action: "implement-spec", target: { kind: "spec", key: "scratch:login" } });
    act(() => m2.root.unmount());
    document.body.innerHTML = "";

    const mapSpec: WorkSpecSummary = { source: "github", id: "20", title: "Wayfinder map", status: "open", map: true, progress: { done: 0, total: 0 } };
    const mapDetail: TicketDetail = { ...openTicket("20", "login", "Wayfinder map"), source: "github", id: "20", path: undefined, feature: undefined, body: "# Map\n", acceptance: [] };
    const c3 = fake({ result: () => blankResult({ specs: [mapSpec] }), details: { "20": mapDetail } });
    const m3 = await mount(c3.client);
    await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
    expect.soft(q("work-spec-menu"), "wayfinder map pseudo-row has no action menu").toBeNull();
    q("spec-row")!.click();
    await vi.waitFor(() => expect(q("ticket-dialog-meta")).not.toBeNull());
    expect.soft(q("ticket-workflow-actions"), "map pseudo-row dialog has no actions").toBeNull();
    act(() => m3.root.unmount());
    document.body.innerHTML = "";

    const closedTicketRow = withParent(closedTicket, "scratch:login");
    const closedSpecWithTicket: WorkSpecSummary = { ...specNoTickets, progress: { done: 1, total: 1 } };
    const c4 = fake({ result: () => blankResult({ specs: [closedSpecWithTicket], tickets: [closedTicketRow] }), details: { "login/03": closedTicket } });
    await mount(c4.client);
    await vi.waitFor(() => expect(all("ticket-row")).toHaveLength(1));
    expect.soft(q("work-ticket-menu"), "closed Ticket has no action menu").toBeNull();
    q("ticket-row")!.click();
    await vi.waitFor(() => expect(q("ticket-dialog-meta")).not.toBeNull());
    expect.soft(q("ticket-workflow-actions"), "closed Ticket dialog has no actions").toBeNull();
  });

  it("offers implement on an open Ticket in the row menu and detail dialog, sends workflow.action and shows a session-following run with an open-session entry", async () => {
    const ticket = openTicket("login/01", "login", "Add form");
    const specWithTickets: WorkSpecSummary = { ...specNoTickets, progress: { done: 0, total: 1 } };
    const c = fake({ result: () => blankResult({ specs: [specWithTickets], tickets: [withParent(ticket, "scratch:login")] }), details: { "login/01": ticket } });
    const opened: string[] = [];
    await mount(c.client, { onOpenSession: (id) => opened.push(id) });
    await vi.waitFor(() => expect(all("ticket-row")).toHaveLength(1));
    expect.soft(q("work-ticket-menu"), "open Ticket has a row action menu").not.toBeNull();
    q("work-ticket-menu")!.click();
    await settle();
    expect.soft(q("work-ticket-menu-popup"), "ticket menu opens").not.toBeNull();
    const menuAction = q<HTMLButtonElement>("work-ticket-menu-action-implement")!;
    expect.soft(menuAction.textContent, "ticket menu action label").toContain("implement");
    menuAction.click();
    await vi.waitFor(() => expect(c.calls.some((m) => m.type === "workflow.action")).toBe(true));
    expect.soft(c.calls.find((m) => m.type === "workflow.action"), "workflow.action carries the Ticket target").toMatchObject({ type: "workflow.action", cwd: "/p", action: "implement", target: { kind: "ticket", id: "login/01" } });
    await vi.waitFor(() => expect(opened).toEqual(["action-session-1"]));
    await vi.waitFor(() => expect(q("work-run-row")).not.toBeNull());
    expect.soft(q("work-run-row")!.dataset.runAction, "run action").toBe("implement");
    expect.soft(q("work-run-row")!.dataset.runStatus, "run status").toBe("waiting");
    expect.soft(q("work-run-row")!.dataset.runTarget, "run target key").toBe("login/01");
    expect.soft(q("work-run-open"), "waiting implement run has an open-session entry").not.toBeNull();
    act(() => c.emitRuns([{ sessionId: "action-session-1", cwd: "/p", action: "implement", target: { kind: "ticket", id: "login/01" }, targetKey: "login/01", status: "running", expected: "none", actions: [], title: "implement login/01", sessionState: "running" }]));
    await vi.waitFor(() => expect(q("work-run-status")!.textContent).toBe("Running"));
    expect.soft(q("work-run-open"), "running implement run keeps an open-session entry").not.toBeNull();

    q("ticket-row")!.click();
    await vi.waitFor(() => expect(q("ticket-preview")).not.toBeNull());
    expect.soft(q("ticket-workflow-actions"), "no implement button in Ticket detail dialog").toBeNull();
    expect.soft(q("work-action-implement")).toBeNull();
    expect.soft(c.calls.filter((m) => m.type === "workflow.action")).toHaveLength(1);
  });

  it("shows a readable message when the Project cwd is not allowed", async () => {
    const c = fake({ result: () => blankResult(), workflowError: { code: "cwd_not_allowed", message: "not inside the allowlisted roots" } });
    await mount(c.client);
    await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
    q("work-spec-menu")!.click();
    await settle();
    q("work-menu-action-to-tickets")!.click();
    await vi.waitFor(() => expect(q("workflow-action-error")).not.toBeNull());
    expect.soft(q("workflow-action-error")!.textContent, "cwd error is localized").toBe("That path is not allowed.");
  });

  it("renders run status labels, open-session entries for waiting/exited runs and updates rows from workflow.runs broadcasts", async () => {
    let runs = [run("s-run", "running"), run("s-wait", "waiting"), run("s-done", "complete"), run("s-exit", "exited")];
    const c = fake({ result: () => blankResult({ runs }) });
    const opened: string[] = [];
    await mount(c.client, { onOpenSession: (id) => opened.push(id) });
    await vi.waitFor(() => expect(all("work-run-row")).toHaveLength(4));
    expect.soft(all("work-run-status").map((n) => n.textContent), "status labels").toEqual(["Running", "Waiting for you", "Complete", "Exited"]);
    expect.soft(all("work-run-open").map((b) => b.closest('[data-testid="work-run-row"]')?.getAttribute("data-run-session")), "open-session entries for waiting and exited runs").toEqual(["s-wait", "s-exit"]);
    all("work-run-row").find((r) => r.dataset.runSession === "s-done")!.click();
    expect.soft(opened, "clicking a complete run row opens its Session").toEqual(["s-done"]);

    // A broadcast replaces the Project's runs; a newly complete run revalidates the list to show new Tickets.
    const listsBefore = c.calls.filter((m) => m.type === "work.list").length;
    runs = [run("s-wait", "complete")];
    act(() => c.emitRuns(runs));
    await vi.waitFor(() => expect(all("work-run-row")).toHaveLength(1));
    expect.soft(q("work-run-status")!.textContent, "broadcast status label").toBe("Complete");
    expect.soft(q("work-run-open"), "complete run hides the open-session entry").toBeNull();
    await vi.waitFor(() => expect(c.calls.filter((m) => m.type === "work.list").length).toBeGreaterThan(listsBefore));
    // Broadcasts of another Project's runs are ignored.
    act(() => c.emitRuns([], "/other"));
    await settle();
    expect.soft(all("work-run-row"), "other Project broadcast ignored").toHaveLength(1);
  });

  it("shows the reason when an action fails (closed target, CLI missing, prompt delivery gap)", async () => {
    const closed = fake({ result: () => blankResult(), workflowError: { code: "target_closed", message: "closed" } });
    const m1 = await mount(closed.client);
    await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
    q("work-spec-menu")!.click();
    await settle();
    q("work-menu-action-to-tickets")!.click();
    await vi.waitFor(() => expect(q("workflow-action-error")).not.toBeNull());
    expect.soft(q("workflow-action-error")!.textContent, "closed target error").toBe("This item is closed.");
    act(() => m1.root.unmount());
    document.body.innerHTML = "";

    const missing = fake({ result: () => blankResult(), workflowError: { code: "claude_missing", message: "Claude Code CLI is not installed" } });
    const m2 = await mount(missing.client);
    await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
    q("work-spec-menu")!.click();
    await settle();
    q("work-menu-action-to-tickets")!.click();
    await vi.waitFor(() => expect(q("workflow-action-error")).not.toBeNull());
    expect.soft(q("workflow-action-error")!.textContent, "missing CLI error includes the reason").toContain("Claude Code CLI is not installed");
    expect.soft(all("work-run-row"), "failed action adds no run row").toHaveLength(0);
    act(() => m2.root.unmount());
    document.body.innerHTML = "";

    const gap = fake({ result: () => blankResult(), workflowError: { code: "prompt_delivery_unsupported", message: "Codex has no startup readiness" } });
    await mount(gap.client);
    await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
    q("work-spec-menu")!.click();
    await settle();
    q("work-menu-action-to-tickets")!.click();
    await vi.waitFor(() => expect(q("workflow-action-error")).not.toBeNull());
    expect.soft(q("workflow-action-error")!.textContent, "prompt delivery gap error").toContain("Codex has no startup readiness");
  });

  const grillRun = (id: string, status: WorkflowRunSummary["status"], extra: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary => ({
    sessionId: id,
    cwd: "/p",
    action: "grill-with-docs",
    status,
    expected: status === "complete" ? "grilling-artifact" : "none",
    actions: [],
    title: "Login Flow",
    sessionState: status === "running" ? "running" : status === "exited" ? "exited" : "idle",
    topic: "Login Flow",
    slug: "login-flow",
    ...extra,
  });

  it("opens the Grill dialog from the header, requires a topic, sends workflow.action and opens the new Session with a top Grilling run", async () => {
    const c = fake({ result: () => blankResult() });
    const opened: string[] = [];
    await mount(c.client, { onOpenSession: (id) => opened.push(id) });
    await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
    const grill = q<HTMLButtonElement>("work-grill-open")!;
    expect.soft(grill.textContent, "header Grill action").toContain("Grill");
    grill.click();
    await vi.waitFor(() => expect(q("work-grill-dialog")).not.toBeNull());
    q<HTMLButtonElement>("work-grill-submit")!.click();
    await vi.waitFor(() => expect(q("work-grill-error")).not.toBeNull());
    expect.soft(q("work-grill-error")!.textContent, "empty topic is rejected in the modal").toBe("Enter a topic.");
    expect.soft(c.calls.some((m) => m.type === "workflow.action"), "no request for an empty topic").toBe(false);

    const input = q<HTMLInputElement>("work-grill-topic")!;
    input.value = "Login Flow";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    q<HTMLButtonElement>("work-grill-submit")!.click();
    await vi.waitFor(() => expect(c.calls.some((m) => m.type === "workflow.action")).toBe(true));
    const call = c.calls.find((m) => m.type === "workflow.action")!;
    expect.soft(call, "Grill request carries cwd/action/topic without a target").toMatchObject({ type: "workflow.action", cwd: "/p", action: "grill-with-docs", topic: "Login Flow" });
    expect.soft(call.target, "Grill is targetless").toBeUndefined();
    await vi.waitFor(() => expect(opened).toEqual(["action-session-1"]));
    await vi.waitFor(() => expect(q("work-grill-dialog")).toBeNull());
    await vi.waitFor(() => expect(q("work-grilling-runs")).not.toBeNull());
    const row = q("work-grilling-run")!;
    expect.soft(row.dataset.runSession, "top Grilling run row").toBe("action-session-1");
    expect.soft(q("work-run-action")!.textContent, "Grilling run action").toContain("grill-with-docs");
    expect.soft(q("work-run-title")!.textContent, "Grilling run topic").toContain("Login Flow");
    expect.soft(q("work-run-status")!.textContent, "idle Grilling run is waiting for you").toBe("Waiting for you");
    expect.soft(q("work-run-publish-notes"), "idle Grilling run offers Publish notes").not.toBeNull();
    expect.soft(q("work-run-open"), "Grilling run has an open-session entry").not.toBeNull();
    q<HTMLButtonElement>("work-run-open")!.click();
    expect.soft(opened, "open-session entry opens the same Session").toEqual(["action-session-1", "action-session-1"]);
  });

  it("renders multiple Grilling runs in the top active area with status labels, open-session and publish-notes only when idle", async () => {
    let runs = [
      grillRun("g-run", "running", { sessionState: "running", actions: [], topic: "Running idea", slug: "running-idea" }),
      grillRun("g-wait", "waiting", { sessionState: "idle", actions: ["publish-notes"], topic: "Billing", slug: "billing" }),
      grillRun("g-pub", "complete", { sessionState: "idle", expected: "grilling-artifact", actions: ["publish-notes"], topic: "Done", slug: "done" }),
      grillRun("g-needs", "waiting", { sessionState: "needs_input", actions: [], topic: "Needs input", slug: "needs-input" }),
      grillRun("g-exit", "exited", { sessionState: "exited", actions: [], topic: "Old", slug: "old" }),
    ];
    const c = fake({ result: () => blankResult({ runs }) });
    const opened: string[] = [];
    await mount(c.client, { onOpenSession: (id) => opened.push(id) });
    await vi.waitFor(() => expect(all("work-grilling-run")).toHaveLength(5));
    const rowFor = (id: string) => all("work-grilling-run").find((r) => r.dataset.runSession === id)!;
    expect.soft(all("work-run-status").map((n) => n.textContent), "Grilling status labels").toEqual(["Running", "Waiting for you", "Published", "Waiting for you", "Exited"]);
    expect.soft(all("work-run-open").length, "every Grilling run has an open-session entry").toBe(5);
    expect.soft(
      all("work-run-publish-notes").map((b) => b.closest('[data-testid="work-grilling-run"]')?.getAttribute("data-run-session")),
      "Publish notes only on idle runs",
    ).toEqual(["g-wait", "g-pub"]);

    rowFor("g-run").querySelector<HTMLButtonElement>('[data-testid="work-run-open"]')!.click();
    expect.soft(opened, "open-session works on a running Grilling run").toEqual(["g-run"]);

    rowFor("g-wait").querySelector<HTMLButtonElement>('[data-testid="work-run-publish-notes"]')!.click();
    await vi.waitFor(() => expect(c.calls.some((m) => m.type === "workflow.action")).toBe(true));
    const publishCall = c.calls.find((m) => m.type === "workflow.action")!;
    expect.soft(publishCall, "Publish notes targets the Grilling run Session").toMatchObject({
      type: "workflow.action",
      cwd: "/p",
      action: "publish-notes",
      target: { kind: "grilling", sessionId: "g-wait" },
    });
    expect.soft(opened, "Publish notes does not force-open the Session").toEqual(["g-run"]);

    // A workflow.runs broadcast flips the row to Published while keeping the open-session entry and the idle follow-up.
    runs = runs.map((r) => (r.sessionId === "g-wait" ? { ...r, status: "complete" as const, expected: "grilling-artifact" as const } : r));
    act(() => c.emitRuns(runs));
    await vi.waitFor(() => expect(rowFor("g-wait").querySelector('[data-testid="work-run-status"]')!.textContent).toBe("Published"));
    expect.soft(rowFor("g-wait").querySelector('[data-testid="work-run-open"]'), "published run keeps an open-session entry").not.toBeNull();
    expect.soft(rowFor("g-wait").querySelector('[data-testid="work-run-publish-notes"]'), "idle published run can republish").not.toBeNull();
  });

  it("shows clear errors for Grill dialog failures and publish-notes rejection", async () => {
    const missing = fake({ result: () => blankResult(), workflowError: { code: "claude_missing", message: "Claude Code CLI is not installed" } });
    const m1 = await mount(missing.client);
    await vi.waitFor(() => expect(q("work-grill-open")).not.toBeNull());
    q("work-grill-open")!.click();
    await vi.waitFor(() => expect(q("work-grill-dialog")).not.toBeNull());
    const input = q<HTMLInputElement>("work-grill-topic")!;
    input.value = "Login Flow";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    q("work-grill-submit")!.click();
    await vi.waitFor(() => expect(q("work-grill-error")).not.toBeNull());
    expect.soft(q("work-grill-error")!.textContent, "missing CLI error in the Grill modal").toContain("Claude Code CLI is not installed");
    expect.soft(q("work-grill-dialog"), "failed Grill keeps the modal open").not.toBeNull();
    act(() => m1.root.unmount());
    document.body.innerHTML = "";

    const busy = fake({
      result: () => blankResult({ runs: [grillRun("g-wait", "waiting", { sessionState: "idle", actions: ["publish-notes"] })] }),
      workflowAction: (m) => {
        if (m.action === "publish-notes") rejectWith({ code: "session_not_idle", message: "busy" });
        return {};
      },
    });
    await mount(busy.client);
    await vi.waitFor(() => expect(q("work-run-publish-notes")).not.toBeNull());
    q("work-run-publish-notes")!.click();
    await vi.waitFor(() => expect(q("workflow-action-error")).not.toBeNull());
    expect.soft(q("workflow-action-error")!.textContent, "non-idle publish error is explicit").toBe("The session is not idle; open it and wait until it is ready.");
  });

  it("exposes same-session to-spec and to-tickets on Grilling runs from run summary actions and sends the Grilling target", async () => {
    let runs = [
      grillRun("g-spec", "waiting", { sessionState: "idle", actions: ["to-spec", "publish-notes"], topic: "Login Flow", slug: "login-flow" }),
      grillRun("g-tickets", "waiting", { sessionState: "idle", actions: ["to-tickets", "publish-notes"], topic: "Billing", slug: "billing", linkedSpecKey: "scratch:billing", stage: "to-tickets" }),
      grillRun("g-run", "running", { sessionState: "running", actions: [], topic: "Running", slug: "running" }),
    ];
    const c = fake({
      result: () => blankResult({ runs }),
      workflowAction: (m) => {
        const target = m.target as { kind: "grilling"; sessionId: string };
        const existing = runs.find((r) => r.sessionId === target.sessionId)!;
        const run: WorkflowRunSummary = m.action === "to-spec"
          ? { ...existing, stage: "to-spec", expected: "new-spec", status: "waiting", actions: ["publish-notes"], sessionState: "idle" }
          : { ...existing, stage: "to-tickets", expected: "new-ticket", status: "waiting", actions: ["publish-notes"], sessionState: "idle" };
        runs = runs.map((r) => (r.sessionId === run.sessionId ? run : r));
        return { session: { id: run.sessionId, cwd: "/p", state: "idle", cli: "claude", capabilities: {}, title: run.title }, run, reused: false };
      },
    });
    const opened: string[] = [];
    await mount(c.client, { onOpenSession: (id) => opened.push(id) });
    await vi.waitFor(() => expect(all("work-grilling-run")).toHaveLength(3));
    const rowFor = (id: string) => all("work-grilling-run").find((r) => r.dataset.runSession === id)!;
    expect.soft(all("work-run-to-spec"), "to-spec only on idle unlinked Grilling runs").toHaveLength(1);
    expect.soft(rowFor("g-spec").querySelector('[data-testid="work-run-to-spec"]'), "idle unlinked run offers to-spec").not.toBeNull();
    expect.soft(rowFor("g-tickets").querySelector('[data-testid="work-run-to-spec"]'), "linked run hides to-spec").toBeNull();
    expect.soft(all("work-run-to-tickets"), "to-tickets only on idle linked Grilling runs").toHaveLength(1);
    expect.soft(rowFor("g-tickets").querySelector('[data-testid="work-run-to-tickets"]'), "linked idle run offers to-tickets").not.toBeNull();
    expect.soft(rowFor("g-run").querySelector('[data-testid="work-run-to-spec"]'), "running run hides idle actions").toBeNull();

    rowFor("g-spec").querySelector<HTMLButtonElement>('[data-testid="work-run-to-spec"]')!.click();
    await vi.waitFor(() => expect(c.calls.some((m) => m.type === "workflow.action")).toBe(true));
    expect.soft(c.calls.find((m) => m.type === "workflow.action"), "to-spec targets the Grilling Session").toMatchObject({
      type: "workflow.action",
      cwd: "/p",
      action: "to-spec",
      target: { kind: "grilling", sessionId: "g-spec" },
    });
    await vi.waitFor(() => expect(rowFor("g-spec").querySelector('[data-testid="work-run-to-spec"]')).toBeNull());
    expect.soft(opened, "same-session chain actions do not force-open the Session").toEqual([]);

    rowFor("g-tickets").querySelector<HTMLButtonElement>('[data-testid="work-run-to-tickets"]')!.click();
    await vi.waitFor(() => expect(c.calls.filter((m) => m.type === "workflow.action")).toHaveLength(2));
    expect.soft(c.calls.filter((m) => m.type === "workflow.action")[1], "to-tickets targets the Grilling Session").toMatchObject({
      type: "workflow.action",
      cwd: "/p",
      action: "to-tickets",
      target: { kind: "grilling", sessionId: "g-tickets" },
    });
    await vi.waitFor(() => expect(rowFor("g-tickets").querySelector('[data-testid="work-run-to-tickets"]'), "started to-tickets hides its action").toBeNull());

    // A broadcast that links the Spec flips the row to offer same-session to-tickets.
    runs = runs.map((r) => (r.sessionId === "g-spec" ? { ...r, linkedSpecKey: "scratch:login-flow", stage: "to-tickets", expected: "none", actions: ["to-tickets", "publish-notes"] } : r));
    act(() => c.emitRuns(runs));
    await vi.waitFor(() => expect(rowFor("g-spec").querySelector('[data-testid="work-run-to-tickets"]')).not.toBeNull());
  });

  it("labels a chain run completed by new Tickets as Complete rather than Published and shows localized chain errors", async () => {
    const chainDone: WorkflowRunSummary = { ...grillRun("g-chain", "complete", { sessionState: "idle", linkedSpecKey: "scratch:login", stage: "to-tickets" }), expected: "new-ticket", actions: ["publish-notes"] };
    const published: WorkflowRunSummary = grillRun("g-pub", "complete", { sessionState: "idle", expected: "grilling-artifact", actions: ["publish-notes"] });
    const c = fake({ result: () => blankResult({ runs: [chainDone, published] }) });
    const m1 = await mount(c.client);
    await vi.waitFor(() => expect(all("work-grilling-run")).toHaveLength(2));
    expect.soft(all("work-run-status").map((n) => n.textContent), "chain completion shows Complete; published notes show Published").toEqual(["Complete", "Published"]);
    act(() => m1.root.unmount());
    document.body.innerHTML = "";

    const busy = fake({
      result: () => blankResult({ runs: [grillRun("g-wait", "waiting", { sessionState: "idle", actions: ["to-spec", "publish-notes"] })] }),
      workflowAction: (m) => {
        if (m.action === "to-spec") rejectWith({ code: "session_not_idle", message: "busy" });
        return {};
      },
    });
    await mount(busy.client);
    await vi.waitFor(() => expect(q("work-run-to-spec")).not.toBeNull());
    q<HTMLButtonElement>("work-run-to-spec")!.click();
    await vi.waitFor(() => expect(q("workflow-action-error")).not.toBeNull());
    expect.soft(q("workflow-action-error")!.textContent, "chain action error is localized").toBe("The session is not idle; open it and wait until it is ready.");
  });

  it("opens the existing chain Session when the Spec row to-tickets reuses an active run without sending a new prompt", async () => {
    const chain: WorkflowRunSummary = {
      ...grillRun("g-chain", "waiting", { sessionState: "idle", actions: ["to-tickets", "publish-notes"], linkedSpecKey: "scratch:login", stage: "to-tickets" }),
      expected: "none",
    };
    const c = fake({
      result: () => blankResult({ runs: [chain] }),
      workflowAction: (m) => {
        expect(m).toMatchObject({ type: "workflow.action", cwd: "/p", action: "to-tickets", target: { kind: "spec", key: "scratch:login" } });
        return { session: { id: "g-chain", cwd: "/p", state: "idle", cli: "claude", capabilities: {}, title: "Login Flow" }, run: chain, reused: true };
      },
    });
    const opened: string[] = [];
    await mount(c.client, { onOpenSession: (id) => opened.push(id) });
    await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
    q("work-spec-menu")!.click();
    await settle();
    q<HTMLButtonElement>("work-menu-action-to-tickets")!.click();
    await vi.waitFor(() => expect(opened).toEqual(["g-chain"]));
    expect.soft(c.calls.filter((m) => m.type === "workflow.action"), "one reuse request, no duplicate prompt call").toHaveLength(1);
    expect.soft(all("work-run-status").map((n) => n.textContent), "chain run row stays visible").toContain("Waiting for you");
  });

  it("shows grilling.html in Work Artifacts, previews it through the sandboxed HTML preview and refreshes on file changes and publish broadcasts", async () => {
    const path = "/p/.scratch/login/grilling.html";
    const artifactsRef: ScratchArtifact[] = [];
    const runsRef = [grillRun("g-wait", "waiting", { sessionState: "idle", actions: ["publish-notes"], topic: "Login Flow", slug: "login" })];
    const c = fake({ result: () => ({ ...blankResult({ runs: runsRef }), artifacts: [...artifactsRef] }) });
    await mount(c.client);
    await vi.waitFor(() => expect(all("work-grilling-run")).toHaveLength(1));
    const watch = c.calls.find((m) => m.type === "fs.watch");
    expect.soft(watch?.paths, "the Work pane watches the Grilling artifact and feature directory").toEqual(
      expect.arrayContaining(["/p/.scratch", "/p/.scratch/login", path]),
    );

    q("work-view-artifacts")!.click();
    await settle();
    c.setDisk(path, "<title>Login Flow grilling</title>", 10);
    artifactsRef.push({ path, title: "Login Flow grilling", feature: "login", mtime: 10 });
    c.setArtifacts([...artifactsRef]);
    c.changed(path);
    await vi.waitFor(() => expect(all("scratch-artifact-row")).toHaveLength(1));
    expect.soft(q("work-artifact-feature")!.textContent, "grilling.html appears under its feature").toBe("login");
    expect.soft(q("scratch-artifact-row")!.textContent, "grilling.html title is listed").toContain("Login Flow grilling");

    q("scratch-artifact-row")!.click();
    await vi.waitFor(() => expect(q("artifact-preview")).not.toBeNull());
    expect.soft(q("artifact-preview")!.getAttribute("src"), "preview uses fs.htmlPreview with the current mtime").toContain("/preview/x?v=10");
    expect.soft(c.calls.some((m) => m.type === "fs.htmlPreview" && m.path === path), "preview request targets grilling.html").toBe(true);

    // Re-publish updates the HTML file: the open preview reloads with the new mtime.
    c.setDisk(path, "<title>Login Flow grilling v2</title>", 20);
    artifactsRef[0] = { ...artifactsRef[0]!, title: "Login Flow grilling v2", mtime: 20 };
    c.setArtifacts([...artifactsRef]);
    c.changed(path);
    await vi.waitFor(() => expect(q("artifact-preview")!.getAttribute("src")).toContain("/preview/x?v=20"));

    // A publish broadcast (run becomes complete) refreshes the artifact list and preview too.
    c.setDisk(path, "<title>Login Flow grilling v3</title>", 30);
    artifactsRef[0] = { ...artifactsRef[0]!, title: "Login Flow grilling v3", mtime: 30 };
    c.setArtifacts([...artifactsRef]);
    act(() => c.emitRuns([{ ...runsRef[0]!, status: "complete", expected: "grilling-artifact", actions: ["publish-notes"] }]));
    await vi.waitFor(() => expect(q("artifact-preview")!.getAttribute("src")).toContain("/preview/x?v=30"));
  });

  it("watches the Project root as an existing ancestor and resubmits fs.watch after fs.changed so newly appeared .scratch paths get armed", async () => {
    let grew = false;
    const newSpec: WorkSpecSummary = { source: "scratch", slug: "billing", title: "Billing", path: "/p/.scratch/billing/spec.md", status: "open", progress: { done: 0, total: 0 } };
    const c = fake({ result: () => blankResult({ specs: grew ? [specNoTickets, newSpec] : [specNoTickets] }) });
    await mount(c.client);
    await vi.waitFor(() => expect(c.calls.some((m) => m.type === "fs.watch")).toBe(true));
    const firstWatch = c.calls.filter((m) => m.type === "fs.watch").at(-1)!;
    expect.soft(firstWatch.paths, "the existing ancestor cwd is watched before .scratch exists").toEqual(expect.arrayContaining(["/p", "/p/.scratch"]));
    const watchesBefore = c.calls.filter((m) => m.type === "fs.watch").length;
    // A root change (e.g. `.scratch` created in a fresh project) triggers a refresh; the new `.scratch/<slug>` paths are watched.
    grew = true;
    act(() => c.changed("/p"));
    await vi.waitFor(() => expect(c.calls.filter((m) => m.type === "fs.watch").length).toBeGreaterThan(watchesBefore));
    expect.soft(c.calls.filter((m) => m.type === "fs.watch").at(-1)!.paths, "the newly appeared .scratch spec path is armed").toEqual(
      expect.arrayContaining(["/p/.scratch/billing/spec.md", "/p/.scratch/billing"]),
    );
    expect.soft(c.calls.filter((m) => m.type === "work.list").length, "root fs.changed refreshes the list").toBeGreaterThan(1);
  });

  it("restarts an exited run through tui.restart and opens its Session without double-opening on the row click", async () => {
    const c = fake({ result: () => blankResult({ runs: [run("s-exit", "exited")] }) });
    const opened: string[] = [];
    await mount(c.client, { onOpenSession: (id) => opened.push(id) });
    await vi.waitFor(() => expect(all("work-run-row")).toHaveLength(1));
    const restart = q<HTMLButtonElement>("work-run-restart");
    expect.soft(restart, "exited run offers a restart entry").not.toBeNull();
    restart!.click();
    await vi.waitFor(() => expect(c.calls.some((m) => m.type === "tui.restart")).toBe(true));
    expect.soft(c.calls.find((m) => m.type === "tui.restart"), "restart targets the run Session").toMatchObject({ type: "tui.restart", sessionId: "s-exit" });
    await vi.waitFor(() => expect(opened).toEqual(["s-exit"]));
  });

  it("shows the failure reason when restarting an exited run fails", async () => {
    const c = fake({
      result: () => blankResult({ runs: [run("s-exit", "exited")] }),
      restartError: { code: "no_transcript", message: "no transcript of this session's conversation" },
    });
    await mount(c.client);
    await vi.waitFor(() => expect(q("work-run-restart")).not.toBeNull());
    q<HTMLButtonElement>("work-run-restart")!.click();
    await vi.waitFor(() => expect(q("workflow-action-error")).not.toBeNull());
    expect.soft(q("workflow-action-error")!.textContent, "restart failure is shown with its reason").toContain("no transcript of this session's conversation");
  });
});

it("a Side work pane names the Side explicitly on Work, tracker, file and artifact requests", async () => {
  const c = fake();
  await mount(c.client, { side: "wsl:Ubuntu" });
  await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
  expect(c.calls.filter((m) => m.type === "work.list").every((m) => m.side === "wsl:Ubuntu")).toBe(true);
  q("spec-row")!.click();
  await vi.waitFor(() => expect(q("spec-preview")).not.toBeNull());
  expect(c.calls.find((m) => m.type === "spec.read")).toMatchObject({ side: "wsl:Ubuntu" });
  q("work-dialog-close")!.click();
  await vi.waitFor(() => expect(q("work-detail-dialog")).toBeNull());
  all("ticket-row")[0]!.click();
  await vi.waitFor(() => expect(q("ticket-preview")).not.toBeNull());
  expect(c.calls.find((m) => m.type === "tickets.read")).toMatchObject({ side: "wsl:Ubuntu" });
  (all("ticket-acceptance-item")[0] as HTMLInputElement).click();
  await vi.waitFor(() => expect(c.calls.some((m) => m.type === "tickets.update")).toBe(true));
  expect(c.calls.filter((m) => m.type === "tickets.update").every((m) => m.side === "wsl:Ubuntu")).toBe(true);
  q("work-dialog-close")!.click();
  await vi.waitFor(() => expect(q("work-detail-dialog")).toBeNull());
  q("work-view-artifacts")!.click();
  await settle();
  q("work-refresh")!.click();
  await vi.waitFor(() => expect(c.calls.some((m) => m.type === "artifact.list")).toBe(true));
  expect(c.calls.find((m) => m.type === "artifact.list")).toMatchObject({ side: "wsl:Ubuntu" });
  q("scratch-artifact-row")!.click();
  await vi.waitFor(() => expect(q("artifact-preview")).not.toBeNull());
  expect(c.calls.find((m) => m.type === "fs.htmlPreview")).toMatchObject({ side: "wsl:Ubuntu" });
  expect(c.calls.find((m) => m.type === "fs.read")).toMatchObject({ side: "wsl:Ubuntu" });
});

describe("fs.watch single-source lifecycle", () => {
  const watchCalls = (c: ReturnType<typeof fake>) => c.calls.filter((m) => m.type === "fs.watch");

  it("unsubscribes on hide, cwd and Side changes, and unmount; a changed path set resubscribes only when its content differs", async () => {
    const c = fake();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const render = async (p: { cwd: string; side?: string; visible?: boolean }) => {
      await act(() => root.render(WorkPanel, { client: c.client, cwd: p.cwd, side: p.side, visible: p.visible ?? true }));
    };
    await render({ cwd: "/p" });
    await vi.waitFor(() => expect(watchCalls(c).length).toBeGreaterThan(0));
    expect(watchCalls(c).at(-1)).toMatchObject({ side: "local", paths: expect.arrayContaining(["/p", "/p/.scratch", "/p/.scratch/login/spec.md"]) });
    // Re-fetching the same path set does not resend fs.watch.
    const watches = watchCalls(c).length;
    await vi.waitFor(() => expect(all("spec-row").length).toBeGreaterThan(0));
    q<HTMLButtonElement>("work-refresh")!.click();
    await act(() => root.render(WorkPanel, { client: c.client, cwd: "/p", visible: true }));
    expect(watchCalls(c)).toHaveLength(watches);

    // Hidden unsubscribes all its paths (last subscriber -> empty paths clears the server watch).
    await render({ cwd: "/p", visible: false });
    await settle();
    expect(watchCalls(c).at(-1)).toEqual({ type: "fs.watch", side: "local", paths: [] });

    // Visible again resubscribes; cwd change removes the old root and adds the new one.
    await render({ cwd: "/p", visible: true });
    await vi.waitFor(() => expect((watchCalls(c).at(-1)!.paths as string[]).length).toBeGreaterThan(0));
    await render({ cwd: "/q", side: "local" });
    await vi.waitFor(() => expect(watchCalls(c).at(-1)!.paths).toContain("/q"));
    const afterCwd = watchCalls(c).at(-1)!;
    expect(afterCwd.side).toBe("local");
    expect(afterCwd.paths).not.toContain("/p");

    // Side change clears the local Side's watch and sends the new Side explicitly.
    await render({ cwd: "/q", side: "wsl:Ubuntu" });
    await vi.waitFor(() => expect(watchCalls(c).some((m) => m.side === "wsl:Ubuntu" && (m.paths as string[]).includes("/q"))).toBe(true));
    expect(watchCalls(c)).toContainEqual(expect.objectContaining({ type: "fs.watch", side: "local", paths: [] }));

    // Unmount clears the remaining Side watch.
    await act(() => root.render(null));
    expect(watchCalls(c).at(-1)).toEqual({ type: "fs.watch", side: "wsl:Ubuntu", paths: [] });
    host.remove();
  });

  it("resets and re-syncs watches on reconnect, including cwd and Side changes made while disconnected", async () => {
    const c = fake();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const render = async (p: { cwd?: string; side?: string; status?: "connected" | "reconnecting" }) =>
      act(() => root.render(WorkPanel, { client: c.client, cwd: p.cwd ?? "/p", side: p.side, status: p.status ?? "connected", visible: true }));
    await render({});
    await vi.waitFor(() => expect(watchCalls(c).length).toBeGreaterThan(0));
    const initial = watchCalls(c).at(-1)!;
    expect(initial).toMatchObject({ side: "local", paths: expect.arrayContaining(["/p", "/p/.scratch/login/spec.md"]) });

    const before = watchCalls(c).length;
    await render({ status: "reconnecting" });
    await settle();
    expect(watchCalls(c)).toHaveLength(before);
    await render({ status: "connected" });
    await vi.waitFor(() => expect(watchCalls(c).length).toBeGreaterThan(before));
    expect(watchCalls(c).at(-1)).toMatchObject({ side: "local", paths: initial.paths });

    // Changing cwd/Side while disconnected publishes only the new target after reconnecting.
    await render({ status: "reconnecting" });
    await render({ status: "reconnecting", cwd: "/q", side: "wsl:Ubuntu" });
    await render({ status: "connected", cwd: "/q", side: "wsl:Ubuntu" });
    await vi.waitFor(() => expect(watchCalls(c).some((m) => m.side === "wsl:Ubuntu" && (m.paths as string[]).includes("/q"))).toBe(true));
    expect(watchCalls(c).at(-1)).toMatchObject({ side: "wsl:Ubuntu", paths: expect.arrayContaining(["/q"]) });
    await act(() => root.render(null));
    await settle();
    expect(watchCalls(c).at(-1)).toEqual({ type: "fs.watch", side: "wsl:Ubuntu", paths: [] });
    host.remove();
  });
});


it("a burst of fs.changed events on .scratch bounds the list revalidation requests", async () => {
  const c = fake();
  await mount(c.client);
  await vi.waitFor(() => expect(all("spec-row")).toHaveLength(1));
  const before = c.calls.filter((m) => m.type === "work.list").length;
  for (let i = 0; i < 50; i++) c.changed("/p/.scratch/login/spec.md");
  await settle();
  await vi.waitFor(() => expect(c.calls.filter((m) => m.type === "work.list").length).toBeGreaterThan(before));
  const added = c.calls.filter((m) => m.type === "work.list").length - before;
  expect(added).toBeGreaterThanOrEqual(1);
  expect(added).toBeLessThanOrEqual(2);
});
