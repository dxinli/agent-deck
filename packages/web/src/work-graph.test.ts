// @module-tag user-visible
import type { WorkSpecSummary, WorkTicketSummary } from "@agent-deck/protocol";
import { describe, expect, it } from "vitest";
import { ticketNodeKey, workGraphLayout } from "./work-graph.ts";

const spec = (slug: string, status: "open" | "closed" = "open"): WorkSpecSummary => ({
  source: "scratch",
  slug,
  title: `Spec ${slug}`,
  path: `/p/.scratch/${slug}/spec.md`,
  status,
});

const githubSpec = (id: string, status: "open" | "closed" = "open"): WorkSpecSummary => ({ source: "github", id, title: `Spec #${id}`, status });

const ticket = (id: string, extra: Partial<WorkTicketSummary> = {}): WorkTicketSummary => ({
  id,
  title: `Ticket ${id}`,
  source: "scratch",
  status: "ready-for-agent",
  labels: [],
  blockers: [],
  blocked: false,
  claimed: false,
  completed: false,
  frontier: true,
  feature: id.split("/")[0],
  path: `/p/.scratch/${id}.md`,
  ...extra,
});

const overlap = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

describe("workGraphLayout", () => {
  it("lays out every Spec as a parent node and every Ticket as a child or unlinked node without overlaps", () => {
    const input = {
      specs: [spec("login"), spec("search")],
      tickets: [
        ticket("login/01", { parentKey: "scratch:login" }),
        ticket("login/02", { parentKey: "scratch:login", title: "Second" }),
        ticket("search/01", { parentKey: "scratch:search" }),
        ticket("orphan/01", { title: "Loose" }),
      ],
    };
    const layout = workGraphLayout(input);
    expect(layout.nodes.map((n) => `${n.kind}:${n.key}`)).toEqual([
      "spec:scratch:login",
      "ticket:ticket:login/01",
      "ticket:ticket:login/02",
      "spec:scratch:search",
      "ticket:ticket:search/01",
      "ticket:ticket:orphan/01",
    ]);
    const byKey = new Map(layout.nodes.map((n) => [n.key, n]));
    const login = byKey.get("scratch:login")!;
    const t1 = byKey.get(ticketNodeKey("login/01"))!;
    const t2 = byKey.get(ticketNodeKey("login/02"))!;
    expect(login.kind).toBe("spec");
    expect(login.title).toBe("Spec login");
    expect(t1.kind).toBe("ticket");
    // Parent left of its children; children stacked vertically in one column.
    expect(login.x + login.width).toBeLessThan(t1.x);
    expect(t1.x).toBe(t2.x);
    expect(t1.y).toBeLessThan(t2.y);
    // Unlinked ticket sits below the Spec groups.
    const orphan = byKey.get(ticketNodeKey("orphan/01"))!;
    expect(orphan.y).toBeGreaterThan(t2.y);
    expect(orphan.kind).toBe("ticket");
    // Every node is inside the canvas and no two nodes overlap.
    for (const n of layout.nodes) {
      expect(n.x).toBeGreaterThanOrEqual(0);
      expect(n.y).toBeGreaterThanOrEqual(0);
      expect(n.x + n.width).toBeLessThanOrEqual(layout.width);
      expect(n.y + n.height).toBeLessThanOrEqual(layout.height);
    }
    for (let i = 0; i < layout.nodes.length; i++)
      for (let j = i + 1; j < layout.nodes.length; j++) expect(overlap(layout.nodes[i]!, layout.nodes[j]!), `${layout.nodes[i]!.key} / ${layout.nodes[j]!.key}`).toBe(false);
  });

  it("lays out a wayfinder map parent group with map marker and parent edges to its explicitly linked children", () => {
    const map: WorkSpecSummary = { source: "github", id: "20", title: "Map 20", status: "open", map: true, progress: { done: 1, total: 2 } };
    const layout = workGraphLayout({
      specs: [map],
      tickets: [
        ticket("21", { source: "github", feature: undefined, path: undefined, parentKey: "github:20" }),
        ticket("31", { source: "scratch", parentKey: "scratch:missing" }),
      ],
    });
    const mapNode = layout.nodes.find((n) => n.key === "github:20")!;
    expect(mapNode.kind).toBe("spec");
    expect(mapNode.map).toBe(true);
    expect(mapNode.title).toBe("Map 20");
    expect(layout.edges.filter((e) => e.kind === "parent").map((e) => `${e.from}->${e.to}`)).toEqual(["github:20->ticket:21"]);
    const unlinked = layout.nodes.find((n) => n.key === ticketNodeKey("31") && n.kind === "ticket");
    expect(unlinked?.map).toBeUndefined();
  });

  it("is deterministic for the same input and handles empty input", () => {
    const input = { specs: [githubSpec("9", "closed")], tickets: [ticket("12", { source: "github", feature: undefined, path: undefined, parentKey: "github:9" })] };
    expect(workGraphLayout(input)).toEqual(workGraphLayout(input));
    const empty = workGraphLayout({ specs: [], tickets: [] });
    expect(empty.nodes).toEqual([]);
    expect(empty.edges).toEqual([]);
    expect(empty.width).toBeGreaterThan(0);
    expect(empty.height).toBeGreaterThan(0);
  });

  it("draws parent edges from a Spec to its explicitly linked Tickets only", () => {
    const layout = workGraphLayout({
      specs: [spec("login"), githubSpec("9")],
      tickets: [
        ticket("login/01", { parentKey: "scratch:login" }),
        ticket("login/02", { parentKey: "scratch:login" }),
        ticket("12", { source: "github", feature: undefined, path: undefined, parentKey: "github:9" }),
        ticket("13", { source: "github", feature: undefined, path: undefined }),
      ],
    });
    const parent = layout.edges.filter((e) => e.kind === "parent");
    expect(parent.map((e) => `${e.from}->${e.to}`)).toEqual([
      "scratch:login->ticket:login/01",
      "scratch:login->ticket:login/02",
      "github:9->ticket:12",
    ]);
    const byKey = new Map(layout.nodes.map((n) => [n.key, n]));
    const edge = parent[0]!;
    const from = byKey.get(edge.from)!;
    const to = byKey.get(edge.to)!;
    expect(edge.x1).toBe(from.x + from.width);
    expect(edge.y1).toBe(from.y + from.height / 2);
    expect(edge.x2).toBe(to.x);
    expect(edge.y2).toBe(to.y + to.height / 2);
    expect(edge.path).toMatch(/^M /);
  });

  it("draws Ticket→Ticket blocker edges, resolving scratch short ids, GitHub numbers and exact ids", () => {
    const layout = workGraphLayout({
      specs: [spec("login")],
      tickets: [
        ticket("login/01", { parentKey: "scratch:login" }),
        ticket("login/02", { parentKey: "scratch:login", blockers: ["01"], blocked: true, frontier: false }),
        ticket("login/03", { parentKey: "scratch:login", blockers: ["login/02", "01", "missing", "03"], blocked: true, frontier: false }),
        ticket("12", { source: "github", feature: undefined, path: undefined, blockers: ["#13", "14"], blocked: true, frontier: false }),
        ticket("13", { source: "github", feature: undefined, path: undefined }),
        ticket("14", { source: "github", feature: undefined, path: undefined }),
      ],
    });
    const blocker = layout.edges.filter((e) => e.kind === "blocker").map((e) => `${e.from}->${e.to}`);
    expect(blocker).toEqual([
      "ticket:login/02->ticket:login/01",
      "ticket:login/03->ticket:login/02",
      "ticket:login/03->ticket:login/01",
      "ticket:12->ticket:13",
      "ticket:12->ticket:14",
    ]);
    for (const e of layout.edges.filter((x) => x.kind === "blocker")) {
      expect(Number.isFinite(e.x1) && Number.isFinite(e.y1) && Number.isFinite(e.x2) && Number.isFinite(e.y2)).toBe(true);
      expect(e.path).toMatch(/^M /);
    }
  });

  it("assigns node status: Spec open/closed; Ticket completed→closed, claimed→claimed, blocked→blocked, else open", () => {
    const layout = workGraphLayout({
      specs: [spec("login"), spec("old", "closed")],
      tickets: [
        ticket("login/01", { parentKey: "scratch:login" }),
        ticket("login/02", { parentKey: "scratch:login", claimed: true, blocked: true, frontier: false }),
        ticket("login/03", { parentKey: "scratch:login", blocked: true, frontier: false }),
        ticket("login/04", { parentKey: "scratch:login", completed: true, claimed: true, blocked: true, frontier: false }),
      ],
    });
    const status = Object.fromEntries(layout.nodes.map((n) => [n.key, n.status]));
    expect(status).toEqual({
      "scratch:login": "open",
      "scratch:old": "closed",
      [ticketNodeKey("login/01")]: "open",
      [ticketNodeKey("login/02")]: "claimed",
      [ticketNodeKey("login/03")]: "blocked",
      [ticketNodeKey("login/04")]: "closed",
    });
  });

  it("honors ticket frontier separately while keeping the open style", () => {
    const layout = workGraphLayout({
      specs: [],
      tickets: [
        ticket("a/01", { frontier: true }),
        ticket("a/02", { frontier: false }),
      ],
    });
    const byKey = new Map(layout.nodes.map((n) => [n.key, n]));
    expect(byKey.get(ticketNodeKey("a/01"))).toMatchObject({ status: "open", frontier: true });
    expect(byKey.get(ticketNodeKey("a/02"))).toMatchObject({ status: "open", frontier: false });
  });
});
