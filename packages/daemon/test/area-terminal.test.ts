// @module-tag user-visible
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliName, ServerMessage } from "@agent-deck/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTerminalArea } from "../src/area-terminal.ts";
import type { CliAdapter } from "../src/cli/adapter.ts";
import { createClaudeAdapter } from "../src/cli/claude.ts";
import { createCodexAdapter } from "../src/cli/codex.ts";
import type { Respond } from "../src/dispatch.ts";
import { createTerminals, nodePtyRoot } from "../src/terminals.ts";

const fakePty = { fd: -1, _socket: { destroyed: false }, onData() {}, onExit() {}, kill() {} };
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
});

const setup = (o: { codexMissing?: boolean; withCodex?: boolean } = {}) => {
  const cwd = mkdtempSync(join(tmpdir(), "area-terminal-"));
  const spawns: { file: string; args: string[] }[] = [];
  let exit: (e: { exitCode: number }) => void = () => {};
  const spawn = vi.fn((file: string, args: string[]) => {
    spawns.push({ file, args });
    return { ...fakePty, onExit: (cb: typeof exit) => (exit = cb) };
  });
  const terminals = createTerminals(nodePtyRoot(), "linux", spawn as never);
  const loginChanged = vi.fn();
  const claude = createClaudeAdapter({
    claudeBin: () => process.execPath,
    claudeDir: join(cwd, ".claude"),
  });
  const codex = createCodexAdapter({
    codexBin: () => (o.codexMissing ? join(cwd, "missing-codex") : process.execPath),
    codexHome: join(cwd, ".codex"),
  });
  const adapters: CliAdapter[] = o.withCodex === false ? [claude] : [claude, codex];
  const conn = { ws: { bufferedAmount: 0 }, send: () => {} } as never;
  const area = createTerminalArea(
    {
      allowed: (p: unknown) => (p === cwd ? cwd : undefined),
      isRemoving: () => false,
      terminals,
      loginChanged,
      cliFor: (id: CliName | undefined) => adapters.find((a) => a.id === id) ?? adapters[0]!,
      tui: { terminal: () => undefined } as never,
    } as never,
    conn,
  );
  const call = async (type: "terminal.create" | "terminal.list", msg: Record<string, unknown>) => {
    const out: ServerMessage[] = [];
    const r: Respond = {
      reply: (result) => out.push({ type: "reply", reqId: "1", result } as ServerMessage),
      fail: (code, message) => out.push({ type: "error", reqId: "1", code, message } as ServerMessage),
    };
    await (area.handlers[type] as (m: never, r: Respond) => unknown)({ type, reqId: "1", ...msg } as never, r);
    return out;
  };
  const terminalOf = (msgs: ServerMessage[]) => (msgs[0] as { result: { terminal: { id: string; title: string; login?: true } } }).result.terminal;
  const exitLast = (exitCode: number) => exit({ exitCode });
  cleanups.push(() => {
    for (const t of terminals.all()) {
      const term = terminals.get(t.id);
      if (term) terminals.close(term);
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, spawns, loginChanged, call, terminalOf, exitLast };
};

describe("terminal.create login terminals", () => {
  it("login: true keeps the Claude login terminal: binary, args, title, login marker and exit broadcast", async () => {
    const s = setup();
    const created = await s.call("terminal.create", { cwd: s.cwd, cols: 80, rows: 24, login: true });
    const terminal = s.terminalOf(created);
    expect(terminal).toEqual({ id: expect.any(String), title: "Claude login", login: true });
    expect(s.spawns).toEqual([{ file: process.execPath, args: ["auth", "login"] }]);
    expect(await s.call("terminal.list", { cwd: s.cwd })).toMatchObject([
      { type: "reply", result: { terminals: [{ id: terminal.id, title: "Claude login", login: true }] } },
    ]);
    s.exitLast(0);
    expect(s.loginChanged).toHaveBeenCalledTimes(1);
  });

  it("login: 'codex' opens the dedicated Codex login terminal titled 'Codex login', marked as login", async () => {
    const s = setup();
    const created = await s.call("terminal.create", { cwd: s.cwd, cols: 80, rows: 24, login: "codex" });
    const terminal = s.terminalOf(created);
    expect(terminal).toEqual({ id: expect.any(String), title: "Codex login", login: true });
    expect(s.spawns).toEqual([{ file: process.execPath, args: ["login"] }]);
    expect(await s.call("terminal.list", { cwd: s.cwd })).toMatchObject([
      { type: "reply", result: { terminals: [{ id: terminal.id, title: "Codex login", login: true }] } },
    ]);
    s.exitLast(0);
    expect(s.loginChanged).toHaveBeenCalledTimes(1);
  });

  it("a failed login exit (non-zero) does not broadcast settings", async () => {
    const s = setup();
    expect(await s.call("terminal.create", { cwd: s.cwd, cols: 80, rows: 24, login: "codex" })).toMatchObject([{ type: "reply" }]);
    s.exitLast(1);
    expect(s.loginChanged).not.toHaveBeenCalled();
  });

  it("rejects an unknown login value with bad_request and starts no terminal", async () => {
    const s = setup();
    expect(await s.call("terminal.create", { cwd: s.cwd, cols: 80, rows: 24, login: "bogus" })).toMatchObject([{ type: "error", code: "bad_request" }]);
    expect(s.spawns).toEqual([]);
  });

  it("fails clearly when the requested CLI login binary is missing or its adapter is not registered", async () => {
    const missing = setup({ codexMissing: true });
    expect(await missing.call("terminal.create", { cwd: missing.cwd, cols: 80, rows: 24, login: "codex" })).toMatchObject([
      { type: "error", code: "codex_missing", message: expect.stringContaining("Codex") },
    ]);
    expect(missing.spawns).toEqual([]);

    const unregistered = setup({ withCodex: false });
    expect(await unregistered.call("terminal.create", { cwd: unregistered.cwd, cols: 80, rows: 24, login: "codex" })).toMatchObject([
      { type: "error", code: "bad_request" },
    ]);
    expect(unregistered.spawns).toEqual([]);
  });
});