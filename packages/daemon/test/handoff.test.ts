// @module-tag user-visible
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CliCapabilities, SessionListItem } from "@agent-deck/protocol";
import { createHandoffService, type HandoffTui } from "../src/handoff.ts";

const dirs: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "agent-deck-handoff-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fakeTui() {
  const rows = new Map<string, SessionListItem>();
  const prompts: { sessionId: string; prompt: string }[] = [];
  const created: { cwd: string; name: string; cli?: string; prompt?: string }[] = [];
  let seq = 10;
  const add = (id: string, cli: "claude" | "pi" | "codex", state: SessionListItem["state"], cwd: string) => {
    rows.set(id, { id, cwd, cli, state, capabilities: {} as never, terminalId: `tui:${id}`, title: id, lastActivity: 0, transcript: true });
  };
  const tui: HandoffTui = {
    list: () => [...rows.values()],
    create: async (req) => {
      created.push(req);
      const id = `new-${++seq}`;
      const row: SessionListItem = {
        id, cwd: req.cwd, cli: (req.cli ?? "pi") as SessionListItem["cli"], state: "idle",
        capabilities: {} as never, terminalId: `tui:${id}`, title: req.name, lastActivity: 0, transcript: false,
      };
      rows.set(id, row);
      return { session: row };
    },
    sendPrompt: (sessionId, prompt) => {
      const r = rows.get(sessionId);
      if (!r || r.state !== "idle") return { code: "session_not_idle", message: `the Session is ${r?.state ?? "gone"}` };
      prompts.push({ sessionId, prompt });
      return undefined;
    },
  };
  const setState = (id: string, state: SessionListItem["state"]) => rows.set(id, { ...rows.get(id)!, state });
  return { tui, rows, prompts, created, add, setState };
}

const CAPS: Record<string, CliCapabilities> = {
  claude: { skillInvocation: { supported: true, skillInvocationPrefix: "/" }, promptDelivery: { supported: true } } as never,
  pi: { skillInvocation: { supported: true, skillInvocationPrefix: "/skill:" }, promptDelivery: { supported: true } } as never,
  codex: { skillInvocation: { supported: true, skillInvocationPrefix: "$" }, promptDelivery: { supported: false, reason: "no startup readiness" } } as never,
};

function setup() {
  let clock = Date.now();
  const f = fakeTui();
  const root = temp();
  f.add("src", "pi", "idle", root);
  f.add("dst", "claude", "idle", root);
  f.add("codex-dst", "codex", "idle", root);
  const svc = createHandoffService({
    tui: f.tui,
    allowed: (p) => (typeof p === "string" && p.startsWith(root) ? p : undefined),
    cliCapabilities: (c) => CAPS[c],
    now: () => clock,
    setInterval: () => 1,
    clearInterval: () => {},
  });
  const advance = async (ms: number) => {
    clock += ms;
    await svc.tick();
  };
  /** Simulates the model writing the handoff markdown to the pinned file path. */
  const writeHandoffFile = (path: string) => writeFileSync(path, "# Handoff\n\nContinue the work.\n", "utf8");
  return { f, root, svc, advance, writeHandoffFile, setClock: (ms: number) => { clock = ms; }, getClock: () => clock };
}

describe("Handoff service (ADR-0055)", () => {
  it("sends the skill prompt with pinned path, prepares ignored .scratch/handoff and is non-idempotent", async () => {
    const { f, svc } = setup();
    const target = { mode: "new" as const, cli: "pi" as const };
    const a = await svc.start({ sourceSessionId: "src", focus: "validate the state machine", target });
    const b = await svc.start({ sourceSessionId: "src", focus: "validate the state machine", target });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.result.handoff.filePath).not.toBe(b.result.handoff.filePath);
    expect(a.result.handoff.filePath).toContain(".scratch/handoff/handoff-");
    expect(existsSync(join(f.rows.get("src")!.cwd, ".scratch", "handoff", ".gitignore"))).toBe(true);
    expect(readFileSync(join(f.rows.get("src")!.cwd, ".scratch", "handoff", ".gitignore"), "utf8")).toBe("*\n");
    expect(f.prompts).toHaveLength(2);
    expect(f.prompts[0]!.sessionId).toBe("src");
    expect(f.prompts[0]!.prompt.startsWith("/skill:handoff validate the state machine")).toBe(true);
    expect(f.prompts[0]!.prompt).toContain(a.result.handoff.filePath);

    // Busy source refused without typing into its terminal.
    f.setState("src", "running");
    const busy = await svc.start({ sourceSessionId: "src", target });
    expect(busy.ok).toBe(false);
    expect(!busy.ok && busy.failure.code).toBe("session_not_idle");
    expect(f.prompts).toHaveLength(2);
  });

  it("delivers to a new Pi session with auto prompt and to a new Codex session without startup prompt", async () => {
    const { f, svc, advance, writeHandoffFile } = setup();
    const first = await svc.start({ sourceSessionId: "src", target: { mode: "new", cli: "pi" } });
    const firstPath = first.ok ? first.result.handoff.filePath : "";
    writeHandoffFile(firstPath);
    await advance(10);
    await advance(2100);
    expect(f.created).toHaveLength(1);
    expect(f.created[0]!.cli).toBe("pi");
    expect(f.created[0]!.prompt).toContain("Read the handoff document at");
    const s1 = svc.list("src").handoffs[0]!;
    expect(s1.status).toBe("done");
    expect(s1.receivingSessionId).toBe("new-11");

    const second = await svc.start({ sourceSessionId: "src", focus: "codex takes over", target: { mode: "new", cli: "codex" } });
    const secondPath = second.ok ? second.result.handoff.filePath : "";
    writeHandoffFile(secondPath);
    await advance(10);
    await advance(2100);
    expect(f.created).toHaveLength(2);
    expect(f.created[1]!.prompt).toBeUndefined();
    expect(f.created[1]!.cli).toBe("codex");
    const s2 = svc.list("src").handoffs[0]!;
    expect(s2.status).toBe("done");
    expect(s2.manualPrompt).toContain("Focus: codex takes over");
  });

  it("compacts an existing receiving Session and only then delivers the document once idle", async () => {
    const { f, svc, advance, writeHandoffFile } = setup();
    const started = await svc.start({ sourceSessionId: "src", focus: "finish prototype", target: { mode: "existing", sessionId: "dst" } });
    const path = started.ok ? started.result.handoff.filePath : "";
    writeHandoffFile(path);
    await advance(10);
    await advance(2100);
    // Compacting prompt was sent to the receiving Session, document NOT yet sent.
    expect(f.prompts.filter((p) => p.sessionId === "dst")).toEqual([
      { sessionId: "dst", prompt: "/compact 保留当前工作进度与关键决定" },
    ]);

    // Simulate compaction running then settling to idle.
    f.setState("dst", "running");
    await advance(1000);
    f.setState("dst", "idle");
    await advance(1000);
    expect(f.prompts.filter((p) => p.sessionId === "dst")).toHaveLength(1);
    await advance(1500);
    const toDst = f.prompts.filter((p) => p.sessionId === "dst");
    expect(toDst).toHaveLength(2);
    expect(toDst[1]!.prompt).toContain("Read the handoff document at");
    expect(toDst[1]!.prompt).toContain("Focus: finish prototype");
    const done = svc.list("src").handoffs[0]!;
    expect(done).toMatchObject({ status: "done", receivingSessionId: "dst" });
  });

  it("waits for a busy receiving Session up to 10 minutes then supports manual delivery", async () => {
    const { f, svc, advance, writeHandoffFile } = setup();
    f.setState("dst", "running");
    await svc.start({ sourceSessionId: "src", target: { mode: "existing", sessionId: "dst" } });
    const startedLast = svc.list("src").handoffs[0]!;
    const path = startedLast.filePath;
    writeHandoffFile(path);
    await advance(10);
    await advance(2100);
    expect(f.prompts.filter((p) => p.sessionId === "dst")).toHaveLength(0);

    await advance(10 * 60_000);
    const pending = svc.list("src").handoffs[0]!;
    expect(pending.status).toBe("needs_manual");
    expect(pending.manualPrompt).toContain(path);

    // Manual delivery while still busy returns an error and does not mark done.
    const stillBusy = await svc.deliver({ sourceSessionId: "src", handoffId: pending.id });
    expect(stillBusy.ok).toBe(false);
    f.setState("dst", "idle");
    const ok = await svc.deliver({ sourceSessionId: "src", handoffId: pending.id });
    expect(ok.ok).toBe(true);
    const toDst = f.prompts.filter((p) => p.sessionId === "dst");
    expect(toDst).toEqual([expect.objectContaining({ prompt: expect.stringContaining(path) })]);

    // Dismiss removes the track from subsequent lists.
    svc.dismiss({ sourceSessionId: "src", handoffId: pending.id });
    expect(svc.list("src").handoffs).toEqual([]);
  });

  it("excludes the source Session, exited Sessions and external conversations from candidates", () => {
    const { f, svc, root } = setup();
    f.rows.set("ext", { id: "ext", cwd: root, cli: "claude", state: "idle", external: true, capabilities: {} as never, title: "ext", lastActivity: 0, transcript: true });
    f.setState("codex-dst", "exited");
    const ids = svc.list("src").candidates.map((c) => c.id);
    expect(ids).toEqual(["dst"]);
  });
});
