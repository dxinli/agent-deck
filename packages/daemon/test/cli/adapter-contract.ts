// The reusable CLI adapter contract harness (GH-49, spec GH-47): the same invariants every CliAdapter
// implementation must satisfy, exercised through the daemon Session manager integration seam (fake tmux/PTY,
// temporary state/projects folders, no real CLI or tmux, C11). A new adapter adds one test file that calls
// `runCliAdapterContract({ name, setup })` with a fixture that knows only how to populate recorded fixtures
// and build adapter-native hook payloads.
import { readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { ServerMessage } from "@agent-deck/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_CAPABILITY_KEYS, type CliAdapter } from "../../src/cli/adapter.ts";
import type { TuiManager } from "../../src/tui-session/manager.ts";

/** One semantic hook event the adapter's payload builder turns into its recorded native payload. */
export type ContractHookEvent =
  | { kind: "session-start"; cliSessionId: string; transcriptPath?: string }
  | { kind: "prompt"; cliSessionId: string; prompt?: string }
  | { kind: "permission"; cliSessionId: string; tool: string; input?: Record<string, unknown> }
  | { kind: "tool-done"; cliSessionId: string; tool: string; input?: Record<string, unknown> }
  | { kind: "needs-input"; cliSessionId: string; title?: string }
  | { kind: "needs-input-done"; cliSessionId: string }
  | { kind: "stop"; cliSessionId: string }
  | { kind: "session-end"; cliSessionId: string };

/** One isolated adapter + manager integration fixture. */
export type CliContractFixture = {
  adapter: CliAdapter;
  manager: TuiManager;
  cwd: string;
  stateDir: string;
  broadcasts: ServerMessage[];
  /** Every tmux argv the fake runner saw (new-session, pipe-pane, kill-session, ...). */
  tmuxCalls: string[][];
  /** Writes a read-only transcript fixture for a conversation and returns its file and derived title. `opts.cwd`
   *  writes it under another working directory (the transcript's own recorded cwd differs from the record's). */
  writeTranscript(cliSessionId: string, firstPrompt: string, opts?: { cwd?: string }): Promise<{ file: string; title: string }> | { file: string; title: string };
  /** Marks the conversation as held by a live CLI process (active-holder detection). */
  hold(cliSessionId: string, status?: "busy" | "waiting" | "idle"): Promise<void> | void;
  /** Builds the adapter's native hook payload for a semantic event. */
  hook(event: ContractHookEvent): unknown;
  /** Whether the adapter's per-session hook installation exists for a TUI Session. */
  hooksInstalled(sessionId: string): boolean;
  /** Whether the recorded tmux argv started a fresh conversation (`cliSessionId` when the CLI takes one at launch). */
  launchedNew(cliSessionId: string): boolean;
  /** Whether the recorded tmux argv resumed `cliSessionId`. */
  launchedResume(cliSessionId: string): boolean;
  /** Stops the manager and removes the fixture's temporary folders. */
  close(): void;
};

export type CliContractSetup = {
  /** Simulate an absent CLI binary. */
  missingBinary?: boolean;
  /** Output the CLI's --version command should answer. */
  versionOutput?: string;
};

export type CliContractScenario = {
  /** Adapter label in the test titles (e.g. "Claude"). */
  name: string;
  setup(options?: CliContractSetup): CliContractFixture;
};

/** The hook token the manager persisted for a TUI Session (manager-level, not adapter-specific). */
const hookTokenOf = (f: CliContractFixture, sessionId: string): string => {
  const file = join(f.stateDir, "tui-sessions.json");
  const data = JSON.parse(readFileSync(file, "utf8")) as { sessions: { sessionId: string; hookToken?: string }[] };
  const token = data.sessions.find((s) => s.sessionId === sessionId)?.hookToken;
  if (!token) throw new Error(`no hook token for ${sessionId}`);
  return token;
};

/** Runs the shared CLI adapter contract suite against one implementation. */
export function runCliAdapterContract(scenario: CliContractScenario): void {
  const opened: CliContractFixture[] = [];
  const make = (o?: CliContractSetup) => {
    const f = scenario.setup(o);
    opened.push(f);
    return f;
  };
  afterEach(() => {
    for (const f of opened.splice(0)) f.close();
  });

  describe(`CliAdapter contract (${scenario.name})`, () => {
    it("resolves its binary and version, and reports a typed failure when the binary is absent", async () => {
      const f = make();
      const resolved = f.adapter.resolveBinary();
      expect(resolved).toHaveProperty("bin");
      const bin = (resolved as { bin: string }).bin;
      expect(typeof bin).toBe("string");
      expect(bin.length).toBeGreaterThan(0);
      const version = await f.adapter.version(bin);
      expect(version).toMatch(/\d+\.\d+\.\d+/);
      expect(f.adapter.isSessionId(f.adapter.newSessionId())).toBe(true);
      expect(f.adapter.id.length).toBeGreaterThan(0);

      const missing = make({ missingBinary: true });
      const failure = missing.adapter.resolveBinary();
      expect(failure).toMatchObject({ code: expect.stringMatching(/_missing$/), message: expect.any(String) });
      const refused = await missing.manager.create({ cwd: missing.cwd, name: "missing" });
      expect(refused).toMatchObject({ code: expect.stringMatching(/_missing$/), message: expect.any(String) });
      expect(missing.tmuxCalls.some((c) => c.includes("new-session"))).toBe(false);
    });

    it("declares the capability/support table for every capability", () => {
      const f = make();
      expect(Object.keys(f.adapter.capabilities).sort()).toEqual([...CLI_CAPABILITY_KEYS].sort());
      for (const key of CLI_CAPABILITY_KEYS) {
        const cap = f.adapter.capabilities[key];
        expect(typeof cap.supported, key).toBe("boolean");
        if (!cap.supported) expect(typeof cap.reason, key).toBe("string");
      }
      // The contract flow needs these to be supported by the adapter under test.
      for (const key of ["create", "resume", "hooks", "transcript", "titles"] as const) {
        expect(f.adapter.capabilities[key].supported, key).toBe(true);
      }
    });

    it("declares the dedicated login terminal command (login args and title; binary from resolveBinary)", () => {
      const f = make();
      expect(f.adapter.login.title.length).toBeGreaterThan(0);
      expect(f.adapter.login.args.length).toBeGreaterThan(0);
      expect(f.adapter.login.args.every((arg) => typeof arg === "string" && arg.length > 0)).toBe(true);
    });

    it("creates a session through the manager: installs hooks, launches the CLI, and supports attach/input/resize", async () => {
      const f = make();
      const created = await f.manager.create({ cwd: f.cwd, name: "contract" });
      expect(created).not.toHaveProperty("code");
      const session = (created as { session: { id: string; cli?: string; capabilities?: Record<string, unknown>; cliSessionId?: string; state: string; terminalId?: string } }).session;
      expect(session.state).toBe("idle");
      expect(session.terminalId).toMatch(/^tui:/);
      expect(session.cli).toBe(f.adapter.id);
      expect(session.capabilities).toEqual(f.adapter.capabilities);
      expect(session.cliSessionId).toBeTruthy();
      expect(f.launchedNew(session.cliSessionId!)).toBe(true);
      expect(f.hooksInstalled(session.id)).toBe(true);
      expect(f.manager.list()).toContainEqual(expect.objectContaining({ id: session.id, state: "idle", cli: f.adapter.id, capabilities: f.adapter.capabilities }));

      const attached = await f.manager.attach(session.id, {}, { onOutput: () => {} });
      expect(attached).toHaveProperty("scrollback");
      if ("scrollback" in attached) attached.flush();
      const term = f.manager.terminal(`tui:${session.id}`);
      expect(term).toBeDefined();
      expect(term!.write("hi")).toBeUndefined();
      expect(term!.resize(100, 40)).toBeUndefined();
    });

    it("drives Session State and the Permission Card from adapter hook payloads", async () => {
      const f = make();
      const created = await f.manager.create({ cwd: f.cwd, name: "hooks" });
      const session = (created as { session: { id: string; cliSessionId?: string } }).session;
      const token = hookTokenOf(f, session.id);
      const cliId = session.cliSessionId!;

      expect(f.manager.hook(session.id, token, f.hook({ kind: "prompt", cliSessionId: cliId }))).toBe("ok");
      expect(f.manager.list().find((r) => r.id === session.id)?.state).toBe("running");

      f.broadcasts.length = 0;
      if (f.adapter.capabilities.permissionCard.supported) {
        expect(f.manager.hook(session.id, token, f.hook({ kind: "permission", cliSessionId: cliId, tool: "Bash", input: { command: "echo hi" } }))).toBe("ok");
        const open = f.broadcasts.find((m) => m.type === "permission") as { card: { cardId: string; tool: string; summary: string; input?: unknown } } | undefined;
        expect(open?.card).toMatchObject({ tool: "Bash", input: { command: "echo hi" } });
        expect(open?.card.summary.length).toBeGreaterThan(0);
        expect(f.manager.list().find((r) => r.id === session.id)?.state).toBe("needs_input");

        f.manager.hook(session.id, token, f.hook({ kind: "tool-done", cliSessionId: cliId, tool: "Bash", input: { command: "echo hi" } }));
        expect(f.broadcasts).toContainEqual({ type: "permission.resolved", sessionId: session.id, cardId: open!.card.cardId, decision: "allow" });
        expect(f.manager.list().find((r) => r.id === session.id)?.state).toBe("running");
      } else {
        // A CLI without native permission prompts still reports waiting-for-input (Pi): needs_input, no card.
        expect(f.manager.hook(session.id, token, f.hook({ kind: "needs-input", cliSessionId: cliId, title: "Confirm" }))).toBe("ok");
        expect(f.manager.list().find((r) => r.id === session.id)?.state).toBe("needs_input");
        expect(f.broadcasts.some((m) => m.type === "permission")).toBe(false);
        expect(f.manager.hook(session.id, token, f.hook({ kind: "needs-input-done", cliSessionId: cliId }))).toBe("ok");
        expect(f.manager.list().find((r) => r.id === session.id)?.state).toBe("running");
      }

      f.manager.hook(session.id, token, f.hook({ kind: "stop", cliSessionId: cliId }));
      expect(f.manager.list().find((r) => r.id === session.id)?.state).toBe("idle");
    });

    it("reads the Transcript read-only through the manager and derives its title", async () => {
      const f = make();
      const created = await f.manager.create({ cwd: f.cwd, name: basename(f.cwd) });
      const session = (created as { session: { id: string; cliSessionId?: string } }).session;
      const cliId = session.cliSessionId!;
      const { file, title } = await f.writeTranscript(cliId, "Contract transcript prompt");
      const before = statSync(file);
      const page = await f.manager.transcript(session.id);
      expect(page).toMatchObject({ parts: expect.arrayContaining([expect.objectContaining({ type: "user_text" })]) });
      expect((page as { title?: string }).title).toBe(title);
      expect(f.manager.list().find((r) => r.id === session.id)?.title).toBe(title);
      const after = statSync(file);
      expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);

      const listed = await f.adapter.transcript.list();
      expect(listed.some((t) => t.sessionId === cliId)).toBe(true);
      const found = await f.adapter.transcript.find(cliId, f.cwd);
      expect(found?.file).toBe(file);
    });

    it("locates a transcript written under another cwd by cliSessionId, while the record's own cwd wins when both exist", async () => {
      const f = make();
      const cliId = f.adapter.newSessionId();
      const oldCwd = join(f.stateDir, "previous-cwd");
      const { file: elsewhere, title } = await f.writeTranscript(cliId, "Cross-directory transcript", { cwd: oldCwd });

      // The record's cwd has no file for this conversation: every cwd-scoped lookup falls back to the transcript by id.
      expect(f.adapter.transcript.file(f.cwd, cliId)).toBe(elsewhere);
      expect(f.adapter.transcript.exists(f.cwd, cliId)).toBe(true);
      expect(f.adapter.transcript.ownsPath(elsewhere, f.cwd, cliId)).toBe(true);
      expect(await f.adapter.transcript.info(cliId, { cwd: f.cwd })).toMatchObject({ sessionId: cliId, summary: title, filePath: elsewhere });
      expect(await f.adapter.transcript.resumeTarget({ cwd: f.cwd, stored: cliId, fresh: false, createdAt: 0 })).toEqual({
        cliSessionId: cliId,
        resumed: true,
        reason: "stored",
      });

      // A transcript in the record's own cwd still takes priority over the other directory's copy.
      const { file: here } = await f.writeTranscript(cliId, "Same-directory transcript");
      expect(f.adapter.transcript.file(f.cwd, cliId)).toBe(here);
      expect(f.adapter.transcript.ownsPath(here, f.cwd, cliId)).toBe(true);
      expect(f.adapter.transcript.ownsPath(elsewhere, f.cwd, cliId)).toBe(false);
      expect(await f.adapter.transcript.info(cliId, { cwd: f.cwd })).toMatchObject({ sessionId: cliId, summary: "Same-directory transcript", filePath: here });
      expect(await f.adapter.transcript.resumeTarget({ cwd: f.cwd, stored: cliId, fresh: false, createdAt: 0 })).toMatchObject({ cliSessionId: cliId, resumed: true });
    });

    it("resumes an exited session with the adapter's resume launch command", async () => {
      const f = make();
      const created = await f.manager.create({ cwd: f.cwd, name: "resume" });
      const session = (created as { session: { id: string; cliSessionId?: string } }).session;
      const cliId = session.cliSessionId!;
      await f.writeTranscript(cliId, "Keep this conversation");
      const closed = await f.manager.closeSession(session.id);
      expect(closed).toMatchObject({ session: { id: session.id, state: "exited" } });

      const restarted = await f.manager.restart(session.id);
      expect(restarted).toMatchObject({ session: { id: session.id, state: "idle" }, resumed: true });
      expect(f.launchedResume(cliId)).toBe(true);
      expect(f.manager.list().find((r) => r.id === session.id)?.state).toBe("idle");
    });

    it("adopts a free external conversation through the adapter's resume launch command", async () => {
      const f = make();
      if (!f.adapter.capabilities.continueInTui.supported) return;
      const externalId = f.adapter.newSessionId();
      const { title } = await f.writeTranscript(externalId, "Adopt this conversation");
      const adopted = await f.manager.create({ cwd: f.cwd, name: title, resumeSessionId: externalId });
      expect(adopted).not.toHaveProperty("code");
      const session = (adopted as { session: { id: string; cli?: string; cliSessionId?: string; state: string } }).session;
      expect(session).toMatchObject({ cli: f.adapter.id, cliSessionId: externalId, state: "idle" });
      expect(f.launchedResume(externalId)).toBe(true);
      expect(f.manager.list()).toContainEqual(expect.objectContaining({ id: session.id, cli: f.adapter.id, cliSessionId: externalId, title }));

      // Once adopted, the conversation belongs to that TUI Session: another adoption is refused as owned.
      expect(await f.manager.create({ cwd: f.cwd, name: "again", resumeSessionId: externalId })).toMatchObject({ code: "session_owned" });

      // The adopted session closes and restarts through the same resume launch command.
      expect(await f.manager.closeSession(session.id)).toMatchObject({ session: { id: session.id, state: "exited" } });
      const restarted = await f.manager.restart(session.id);
      expect(restarted).toMatchObject({ session: { id: session.id, state: "idle" }, resumed: true });
      expect(f.launchedResume(externalId)).toBe(true);
    });

    it("adopts a free external conversation whose transcript is under another, deleted cwd", async () => {
      const f = make();
      if (!f.adapter.capabilities.continueInTui.supported) return;
      const externalId = f.adapter.newSessionId();
      const deletedCwd = join(f.stateDir, "deleted-worktree");
      const { title } = await f.writeTranscript(externalId, "Adopt from another cwd", { cwd: deletedCwd });
      const adopted = await f.manager.create({ cwd: f.cwd, name: title, resumeSessionId: externalId });
      expect(adopted).not.toHaveProperty("code");
      const session = (adopted as { session: { id: string; cli?: string; cliSessionId?: string; cwd: string; state: string; title?: string } }).session;
      expect(session).toMatchObject({ cli: f.adapter.id, cliSessionId: externalId, cwd: f.cwd, state: "idle", title });
      expect(f.launchedResume(externalId)).toBe(true);
      expect(await f.manager.transcript(session.id)).toMatchObject({ parts: expect.arrayContaining([expect.objectContaining({ type: "user_text" })]) });
    });

    it("enforces conversation ownership and active-holder detection", async () => {
      const f = make();
      const created = await f.manager.create({ cwd: f.cwd, name: "owned" });
      const session = (created as { session: { id: string; cliSessionId?: string } }).session;
      const ownedId = session.cliSessionId!;
      if (f.adapter.capabilities.continueInTui.supported) {
        const again = await f.manager.create({ cwd: f.cwd, name: "again", resumeSessionId: ownedId });
        expect(again).toMatchObject({ code: "session_owned" });
      } else {
        const refused = await f.manager.create({ cwd: f.cwd, name: "again", resumeSessionId: ownedId });
        expect(refused).toMatchObject({ code: "not_supported", message: expect.any(String) });
      }

      if (f.adapter.capabilities.continueInTui.supported) {
        const held = f.adapter.newSessionId();
        await f.writeTranscript(held, "Held by a terminal");
        await f.hold(held, "busy");
        expect(f.adapter.liveHolders().get(held)).toBeDefined();
        const blocked = await f.manager.create({ cwd: f.cwd, name: "adopt", resumeSessionId: held });
        expect(blocked).toMatchObject({ code: "session_running" });
      }
    });

    it("exits the session on SessionEnd and keeps its row while its transcript exists", async () => {
      const f = make();
      const created = await f.manager.create({ cwd: f.cwd, name: "exit" });
      const session = (created as { session: { id: string; cliSessionId?: string } }).session;
      const cliId = session.cliSessionId!;
      await f.writeTranscript(cliId, "Exit me");
      const token = hookTokenOf(f, session.id);
      expect(f.manager.hook(session.id, token, f.hook({ kind: "session-end", cliSessionId: cliId }))).toBe("ok");
      expect(f.manager.list().find((r) => r.id === session.id)?.state).toBe("exited");
    });
  });
}