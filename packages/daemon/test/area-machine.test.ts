// @module-tag user-visible
// @module-tag contract
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineInfo, ServerMessage } from "@agent-deck/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMachineArea } from "../src/area-machine.ts";
import type { Respond } from "../src/dispatch.ts";
import { createReplaceUndo } from "../src/replace.ts";
import { createTerminals, nodePtyRoot } from "../src/terminals.ts";
import type { FsOpsContext } from "../src/fs-ops.ts";

const fakePty = { fd: -1, _socket: { destroyed: false }, onData() {}, onExit() {}, kill() {} };
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
});

const setup = (o: { machineTrust?: boolean; home?: string | undefined; platform?: MachineInfo["platform"]; roots?: string[] } = {}) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "area-machine-")));
  const root = join(base, "root");
  const out = join(base, "outside");
  mkdirSync(root, { recursive: true });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(root, "a.txt"), "hello\n");
  writeFileSync(join(out, "secret.txt"), "secret\n");
  const spawns: { file: string; args: string[] }[] = [];
  let exit: (e: { exitCode: number }) => void = () => {};
  const spawn = vi.fn((file: string, args: string[]) => {
    spawns.push({ file, args });
    return { ...fakePty, onExit: (cb: typeof exit) => (exit = cb) };
  });
  const terminals = createTerminals(nodePtyRoot(), "linux", spawn as never);
  const machine: MachineInfo = { platform: o.platform ?? "linux", ...(o.home !== undefined || o.roots ? { home: "home" in o ? o.home : root } : { home: root }), roots: o.roots ?? [root] };
  if (o.home === undefined && "home" in o) delete machine.home;
  const sends: ServerMessage[] = [];
  const conn = { ws: { bufferedAmount: 0 }, machineTrust: o.machineTrust === true, send: (m: ServerMessage) => sends.push(m) } as never;
  const policyInside = (p: string) => o.machineTrust === true || p === root || p.startsWith(`${root}/`);
  const ops: FsOpsContext = {
    allowed: (p: unknown) => (typeof p === "string" && policyInside(p) ? p : undefined),
    refused: () => false,
    missingInRoots: () => false,
    roots: machine.roots,
    busy: () => false,
    machine: {
      wholeMachine: o.machineTrust === true,
      inside: policyInside,
      readOnly: () => false,
      protectedPath: (p) => p === "/" || p === root,
      isMount: () => false,
      mountsKnown: () => true,
    },
  };
  const history = { before: vi.fn() };
  const area = createMachineArea(
    { machine, fsOps: ops, localHistory: history, replaceUndo: createReplaceUndo(), terminals, tui: { terminal: () => undefined } } as never,
    conn,
  );
  const call = async (type: string, msg: Record<string, unknown> = {}) => {
    const out: ServerMessage[] = [];
    const r: Respond = {
      reply: (result) => out.push({ type: "reply", reqId: "1", result } as ServerMessage),
      fail: (code, message) => out.push({ type: "error", reqId: "1", code, message } as ServerMessage),
    };
    await (area.handlers[type as keyof typeof area.handlers] as (m: never, r: Respond) => unknown)({ type, reqId: "1", side: "s1", ...msg } as never, r);
    return out[0] as { type: "reply"; result: any } | { type: "error"; code: string; message: string };
  };
  cleanups.push(() => {
    area.close?.();
    for (const t of [...terminals.all()]) {
      const term = terminals.get(t.id);
      if (term) terminals.close(term);
    }
    rmSync(base, { recursive: true, force: true });
  });
  return { base, root, out, area, call, sends, spawns, history, terminals, machine };
};

describe("machine area: Filesystem view", () => {
  it("a Host-local browser reaches `/` and paths outside roots; trust in a message body is ignored", async () => {
    const local = setup({ machineTrust: true });
    expect(await local.call("machine.info")).toMatchObject({ type: "reply", result: { wholeMachine: true, homeUsable: true, terminalUsable: true } });
    expect(await local.call("machine.list", { path: null })).toMatchObject({ type: "reply", result: { path: "/" } });

    const remote = setup({ machineTrust: false });
    const forged = await remote.call("machine.list", { path: "/", machineTrust: true } as never);
    expect(forged).toMatchObject({ type: "error", code: expect.stringMatching(/path_not_allowed|bad_name/) });
  });

  it("a Remote browser is limited to its roots and never learns whether an outside path exists", async () => {
    const s = setup({ machineTrust: false });
    expect(await s.call("machine.info")).toMatchObject({ type: "reply", result: { wholeMachine: false, home: s.root, homeUsable: true, terminalUsable: true } });
    expect(await s.call("machine.list", { path: s.root })).toMatchObject({ type: "reply", result: { path: s.root } });
    expect(await s.call("machine.list", { path: s.out })).toMatchObject({ type: "error", code: expect.stringMatching(/path_not_allowed|bad_name/) });
    expect(await s.call("machine.list", { path: join(s.out, "missing") })).toMatchObject({ type: "error", code: expect.stringMatching(/path_not_allowed|bad_name/) });
  });

  it("reads and writes with mtime conflict detection and a history snapshot inside the roots", async () => {
    const s = setup({ machineTrust: false });
    const read = await s.call("machine.read", { path: join(s.root, "a.txt") });
    expect(read).toMatchObject({ type: "reply", result: { content: "hello\n", writable: true } });
    const mtime = (read as { result: { mtime: number } }).result.mtime;
    await new Promise((r) => setTimeout(r, 10));
    expect(await s.call("machine.write", { path: join(s.root, "a.txt"), content: "bye\n", baseMtime: mtime })).toMatchObject({ type: "reply" });
    expect(s.history.before).toHaveBeenCalledWith(join(s.root, "a.txt"), "save");
    expect(await s.call("machine.write", { path: join(s.root, "a.txt"), content: "stale\n", baseMtime: mtime })).toMatchObject({ type: "error", code: "conflict" });
  });

  it("lists and greps only inside an explicitly chosen folder and refuses `/`", async () => {
    const s = setup({ machineTrust: true });
    expect(await s.call("machine.grep", { cwd: "/", query: "hello" })).toMatchObject({ type: "error", code: "cwd_not_allowed" });
    expect(await s.call("machine.search", { cwd: "/", query: "a" })).toMatchObject({ type: "error", code: "cwd_not_allowed" });
    expect(await s.call("machine.grep", { cwd: s.root, query: "hello" })).toMatchObject({ type: "reply", result: { matches: 1, git: false } });
  });

  it("rejects malformed requests without touching the file system", async () => {
    const s = setup();
    expect(await s.call("machine.list", { path: 42 })).toMatchObject({ type: "error", code: "bad_request" });
    expect(await s.call("machine.read", { path: 42 })).toMatchObject({ type: "error", code: "bad_request" });
    expect(await s.call("machine.write", { path: join(s.root, "a.txt"), content: 5 })).toMatchObject({ type: "error", code: "bad_content" });
    expect(await s.call("machine.readChunk", { path: join(s.root, "a.txt"), offset: -1, length: 1 })).toMatchObject({ type: "error", code: "bad_request" });
    expect(await s.call("machine.grep", { cwd: s.root, query: "x", globs: ":x" })).toMatchObject({ type: "error", code: "bad_glob" });
  });
});

describe("machine area: HOME Terminal", () => {
  it("creates only on demand, shares across connections of a Side and keeps the shell on detach", async () => {
    const s = setup({ machineTrust: false });
    expect(await s.call("machine.terminal.list")).toMatchObject({ type: "reply", result: { terminals: [] } });
    expect(s.spawns).toHaveLength(0);
    const created = await s.call("machine.terminal.create", { cols: 80, rows: 24 });
    expect(created).toMatchObject({ type: "reply", result: { terminal: { id: expect.any(String) } } });
    expect(s.spawns).toHaveLength(1);
    const id = (created as { result: { terminal: { id: string } } }).result.terminal.id;
    expect(await s.call("machine.terminal.list")).toMatchObject({ type: "reply", result: { terminals: [{ id }] } });
    // a second connection of the same Side sees it
    const otherConn = { ws: { bufferedAmount: 0 }, machineTrust: false, send: () => {} } as never;
    const other = createMachineArea({ machine: s.machine, fsOps: {} as never, localHistory: { before: () => {} }, replaceUndo: createReplaceUndo(), terminals: s.terminals, tui: { terminal: () => undefined } } as never, otherConn);
    const out: ServerMessage[] = [];
    const res: Respond = { reply: (result) => out.push({ type: "reply", reqId: "1", result } as ServerMessage), fail: (code, message) => out.push({ type: "error", reqId: "1", code, message } as ServerMessage) };
    await (other.handlers["machine.terminal.list"] as (m: never, r: Respond) => unknown)({ type: "machine.terminal.list", reqId: "1", side: "s1" } as never, res);
    expect(out[0]).toMatchObject({ type: "reply", result: { terminals: [{ id }] } });
    other.close?.();

    // attach, then detach: the shell keeps running
    expect(await s.call("machine.terminal.attach", { terminalId: id })).toMatchObject({ type: "reply", result: { cols: 80, rows: 24 } });
    expect(await s.call("machine.terminal.detach", { terminalId: id })).toMatchObject({ type: "reply", result: {} });
    expect(await s.call("machine.terminal.list")).toMatchObject({ type: "reply", result: { terminals: [{ id }] } });
    expect(s.terminals.getHome(id)).toBeDefined();

    // explicit close ends it
    expect(await s.call("machine.terminal.close", { terminalId: id })).toMatchObject({ type: "reply" });
    expect(s.terminals.getHome(id)).toBeUndefined();
  });

  it("a Session terminal id cannot be addressed as a HOME terminal, and closing the area only detaches", async () => {
    const s = setup();
    const sessionTerm = s.terminals.create(s.root, 80, 24, {});
    expect(await s.call("machine.terminal.attach", { terminalId: sessionTerm.id })).toMatchObject({ type: "error", code: "unknown_terminal" });
    expect(await s.call("machine.terminal.list")).toMatchObject({ type: "reply", result: { terminals: [] } });
    const created = await s.call("machine.terminal.create", { cols: 80, rows: 24 });
    const id = (created as { result: { terminal: { id: string } } }).result.terminal.id;
    await s.call("machine.terminal.attach", { terminalId: id });
    s.area.close?.();
    // closing the page only detaches: the shell keeps running
    expect(s.terminals.getHome(id)).toBeDefined();
    s.terminals.close(s.terminals.getHome(id)!);
    expect(s.terminals.getHome(id)).toBeUndefined();
  });

  it("a Remote browser whose HOME is outside its roots has no HOME Terminal", async () => {
    const s = setup({ machineTrust: false, home: join(tmpdir(), "definitely-outside-home") });
    expect(await s.call("machine.info")).toMatchObject({ type: "reply", result: { homeUsable: false, terminalUsable: false, reason: "home_outside_roots" } });
    expect(await s.call("machine.terminal.create", { cols: 80, rows: 24 })).toMatchObject({ type: "error", code: "home_outside_roots" });
    expect(await s.call("machine.terminal.list")).toMatchObject({ type: "error", code: "home_outside_roots" });
    expect(s.spawns).toHaveLength(0);
  });

  it("a native Windows Side disables the HOME Terminal", async () => {
    const s = setup({ machineTrust: true, platform: "win32" });
    expect(await s.call("machine.terminal.create", { cols: 80, rows: 24 })).toMatchObject({ type: "error", code: "windows_unsupported" });
  });
});
