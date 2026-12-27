// @module-tag user-visible
import { act, createRoot, settle } from "@/lib/test-root.svelte.ts";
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

type Req = { type: string; cwd?: string; id?: string; action?: TicketUpdateAction; [k: string]: unknown };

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
  }
}

function fake(
  o: {
    list?: TicketsListResult;
    details?: Record<string, TicketDetail>;
    listError?: string;
    readError?: string;
    updateError?: { code: string; message: string };
  } = {},
) {
  const calls: Req[] = [];
  const details = o.details ?? { [githubDetail.id]: githubDetail, [scratchDetail.id]: scratchDetail };
  let fsChanged: ((m: { path: string }) => void) | undefined;
  const request = vi.fn(async (m: Req): Promise<unknown> => {
    calls.push(m);
    if (m.type === "tickets.list") {
      if (o.listError) throw new Error(o.listError);
      return o.list ?? defaultList();
    }
    if (m.type === "tickets.read") {
      if (o.readError) throw new Error(o.readError);
      return { ticket: details[m.id!]! } satisfies TicketDetailResult;
    }
    if (m.type === "tickets.update") {
      if (o.updateError) throw Object.assign(new Error(o.updateError.message), { code: o.updateError.code });
      const ticket = applyAction(details[m.id!]!, m.action!);
      return { ticket } satisfies TicketDetailResult;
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
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text)!;
const roots: { unmount(): void }[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

async function mount(client: Client, visible = true) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(TicketsPanel, { client, cwd: "/p", visible }));
  await settle();
}

it("shows the tracker, source, ticket list and detail; selecting a scratch ticket enables acceptance editing", async () => {
  const c = fake();
  await mount(c.client);

  const tracker = q("tickets-tracker")!.textContent!;
  expect(tracker).toContain("GitHub: acme/web");
  expect(tracker).toContain("Source: GitHub");
  expect(all("ticket-row").map((row) => row.dataset.ticketId)).toEqual(["GH-12", "T-1"]);
  expect(c.calls.filter((m) => m.type === "tickets.read")).toMatchObject([{ type: "tickets.read", cwd: "/p", id: "GH-12" }]);
  expect(q("ticket-detail")!.textContent).toContain("GitHub ticket body");
  expect(all("ticket-row")[0]!.textContent).toContain("Blocked by GH-1");
  expect(all("ticket-row")[0]!.textContent).toContain("bug");
  expect(q("ticket-detail")!.textContent).toContain("Only `.scratch` tickets can be edited here.");
  expect(q<HTMLInputElement>("ticket-acceptance-item")!.disabled).toBe(true);

  all("ticket-row")[1]!.click();
  await settle();

  expect(c.calls.filter((m) => m.type === "tickets.read").at(-1)).toMatchObject({ type: "tickets.read", cwd: "/p", id: "T-1" });
  expect(q("ticket-detail")!.textContent).toContain("Scratch ticket body");
  expect(q<HTMLInputElement>("ticket-acceptance-item")!.disabled).toBe(false);
});

it("shows the fallback message and unavailable tracker reason for scratch tickets", async () => {
  const list: TicketsListResult = {
    tickets: [summaryOf(scratchDetail)],
    tracker: { kind: "github", available: false, reason: "gh missing" },
    source: "scratch",
    fallback: true,
  };
  const c = fake({ list });
  await mount(c.client);

  const tracker = q("tickets-tracker")!.textContent!;
  expect(tracker).toContain("Tracker unavailable: gh missing");
  expect(tracker).toContain("Source: `.scratch`");
  expect(tracker).toContain("The tracker is unavailable, so these are the local `.scratch` tickets.");
  expect(q("ticket-detail")!.textContent).toContain("Scratch ticket body");
});

it.each([
  [{ kind: "local", available: true } as TrackerState, "Local tracker"],
  [{ kind: "none", available: false } as TrackerState, "No issue tracker"],
  [{ kind: "github", available: true } as TrackerState, "GitHub"],
])("names the tracker state %o", async (tracker, label) => {
  const c = fake({ list: { tickets: [], tracker, source: "scratch", fallback: false } });
  await mount(c.client);
  expect(q("tickets-tracker")!.textContent).toContain(label);
  expect(q("ticket-detail")!.textContent).toContain("Select a ticket to see its details.");
});

it("updates a ticket with claim, close, status and acceptance check actions", async () => {
  const list: TicketsListResult = { tickets: [summaryOf(scratchDetail)], tracker: { kind: "local", available: true }, source: "scratch", fallback: false };
  const c = fake({ list, details: { [scratchDetail.id]: scratchDetail } });
  await mount(c.client);

  const updates = () => c.calls.filter((m) => m.type === "tickets.update").map((m) => m.action);

  button("Claim").click();
  await settle();
  expect(updates().at(-1)).toEqual({ kind: "claim" });

  button("Close").click();
  await settle();
  expect(updates().at(-1)).toEqual({ kind: "close" });

  const status = q<HTMLInputElement>("ticket-status-input")!;
  status.value = "done";
  status.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
  q("ticket-set-status")!.click();
  await settle();
  expect(updates().at(-1)).toEqual({ kind: "status", status: "done" });

  const acceptance = q<HTMLInputElement>("ticket-acceptance-item")!;
  expect(acceptance.disabled).toBe(false);
  acceptance.checked = true;
  acceptance.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(updates().at(-1)).toEqual({ kind: "check", index: 0, checked: true });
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

  button("Claim").click();
  await settle();

  expect(q("ticket-action-error")!.textContent).toContain(text);
});

it("shows a ticket list error", async () => {
  const listed = fake({ listError: "cannot list tickets" });
  await mount(listed.client);
  expect(q("tickets-panel")!.querySelector('[role="alert"]')!.textContent).toContain("cannot list tickets");
});

it("shows a ticket read error", async () => {
  const c = fake({ readError: "cannot read ticket" });
  await mount(c.client);
  expect(q("ticket-detail")!.querySelector('[role="alert"]')!.textContent).toContain("cannot read ticket");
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
