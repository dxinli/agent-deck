// @module-tag user-visible
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type EditorId, type ServerMessage } from "@agent-deck/protocol";
import { createDaemon } from "../src/server.ts";
import { createSettings } from "../src/settings.ts";
import { createProjects } from "../src/projects.ts";
import { createSides, runSide, type SideProcess } from "../src/sides.ts";
import type { Launcher } from "../src/open-external.ts";

const dir = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const webRoot = dir("web-");
writeFileSync(join(webRoot, "index.html"), "<h1>app</h1>");
const root = dir("ssh-root-");
const outside = dir("ssh-out-");
writeFileSync(join(root, "a.txt"), "x");
mkdirSync(join(root, "sub"));
writeFileSync(join(outside, "o.txt"), "x");
const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";

/** A side daemon in this process, wired like the attach server of a Hub (`agent-deck side --attach`). */
function sideProcess(): SideProcess {
  const side = createDaemon({ webRoot, token: "", roots: [root], projectsDir: dir("side-projects-"), appSettings: createSettings(), projects: createProjects() });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const exit = new EventEmitter();
  runSide({ ready: { schema: [2, 2], version: "1.0.0", startedBy: "attach" }, input: stdin, output: stdout, accept: side.accept, onEnd: () => exit.emit("exit", 0) });
  return { stdin, stdout, stderr: new PassThrough(), kill: () => stdin.end(), on: (e, l) => exit.on(e, l) };
}

const hubRun = vi.fn(async (_c: { cmd: string; args: string[] }) => {});
const editors = new Map<EditorId, Launcher>([
  ["code", { cli: "/bin/code" }],
  ["cursor", { cli: "/bin/cursor" }],
  ["idea", { cli: "/bin/idea" }],
  ["openidea", { cli: "/bin/openidea" }],
  ["winc", { cli: "/bin/winc" }],
]);
const sides = createSides({ targets: [{ id: "ssh:box", label: "SSH: box" }], spawn: () => sideProcess(), save: () => {} });
const hub = createDaemon({ webRoot, token, roots: [dir("hub-root-")], projects: createProjects(), sides, hostnames: ["box.tail1234.ts.net"], openExternal: { run: hubRun, editors: () => editors } });
await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
const { port } = hub.address() as AddressInfo;
afterAll(() => void (hub.close(), sides.close()));

async function client(host?: string) {
  const headers = host ? { host, origin: `http://${host}` } : { origin: `http://127.0.0.1:${port}` };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, TOKEN_PROTOCOL_PREFIX + token], { headers });
  const inbox: ServerMessage[] = [];
  ws.on("message", (d) => inbox.push(JSON.parse(String(d))));
  await new Promise((r) => ws.once("open", r));
  const request = async (msg: object): Promise<any> => {
    const reqId = Math.random().toString(36);
    ws.send(JSON.stringify({ ...msg, reqId }));
    return vi.waitFor(() => inbox.find((m) => (m.type === "reply" || m.type === "error") && m.reqId === reqId) ?? Promise.reject(new Error("no reply")), { timeout: 5000 });
  };
  return { ws, request };
}

const file = join(root, "a.txt");
const folder = join(root, "sub");
const outsideFile = join(outside, "o.txt");

describe("fs.openExternal on an SSH Side (Remote-SSH on the Hub machine)", () => {
  it("VS Code / Cursor / OpenIDEA / Winc open the remote path through SSH; the Side validates the path", async () => {
    const c = await client();
    expect(await c.request({ type: "side.start", side: "ssh:box" })).toMatchObject({ type: "reply" });
    await c.request({ type: "session.list" });
    sides.claimCwd("ssh:box", root);
    hubRun.mockClear();
    expect(await c.request({ type: "fs.openExternal", path: file, cwd: root, with: "code" })).toMatchObject({ type: "reply", result: {} });
    expect(hubRun.mock.calls[0]![0]).toEqual({ cmd: "/bin/code", args: ["--remote", "ssh-remote+box", root, file] });
    expect(await c.request({ type: "fs.openExternal", path: folder, cwd: root, with: "cursor" })).toMatchObject({ type: "reply", result: {} });
    expect(hubRun.mock.calls[1]![0]).toEqual({ cmd: "/bin/cursor", args: ["--remote", "ssh-remote+box", folder] });
    expect(await c.request({ type: "fs.openExternal", path: file, cwd: root, with: "openidea" })).toMatchObject({ type: "reply", result: {} });
    expect(hubRun.mock.calls[2]![0]).toEqual({ cmd: "/bin/openidea", args: [`ssh://box${root}`] });
    expect(await c.request({ type: "fs.openExternal", path: file, cwd: root, with: "winc" })).toMatchObject({ type: "reply", result: {} });
    expect(hubRun.mock.calls[3]![0]).toEqual({ cmd: "/bin/winc", args: [`ssh://box${root}`, `ssh://box${file}`] });
    c.ws.close();
  });

  it("refuses reveal, default app, custom editor, IntelliJ, paths outside the Side roots and missing files; a missing Hub editor is editor_missing; a spawn failure is open_failed", async () => {
    const c = await client();
    await c.request({ type: "side.start", side: "ssh:box" });
    await c.request({ type: "session.list" });
    sides.claimCwd("ssh:box", root);
    hubRun.mockClear();
    for (const w of ["reveal", "default", "custom", "idea"]) {
      expect(await c.request({ type: "fs.openExternal", path: file, cwd: root, with: w }), w).toMatchObject({ type: "error", code: "side_unsupported" });
    }
    expect(await c.request({ type: "fs.openExternal", path: outsideFile, cwd: root, with: "code" })).toMatchObject({ type: "error", code: "path_not_allowed" });
    expect(await c.request({ type: "fs.openExternal", path: join(root, "gone.txt"), cwd: root, with: "code" })).toMatchObject({ type: "error", code: "not_found" });
    expect(hubRun).not.toHaveBeenCalled();
    const saved = editors.get("code")!;
    editors.delete("code");
    try {
      expect(await c.request({ type: "fs.openExternal", path: file, cwd: root, with: "code" })).toMatchObject({ type: "error", code: "editor_missing" });
    } finally {
      editors.set("code", saved);
    }
    hubRun.mockRejectedValueOnce(new Error("boom"));
    expect(await c.request({ type: "fs.openExternal", path: file, cwd: root, with: "code" })).toMatchObject({ type: "error", code: "open_failed", message: "boom" });
    c.ws.close();
  });

  it("a Remote browser is refused with not_local; nothing runs on the Hub machine", async () => {
    const c = await client("box.tail1234.ts.net");
    await c.request({ type: "side.start", side: "ssh:box" });
    await c.request({ type: "session.list" });
    sides.claimCwd("ssh:box", root);
    hubRun.mockClear();
    expect(await c.request({ type: "fs.openExternal", path: file, cwd: root, with: "code" })).toMatchObject({ type: "error", code: "not_local" });
    expect(await c.request({ type: "machine.openExternal", side: "ssh:box", path: folder, with: "cursor" })).toMatchObject({ type: "error", code: "not_local" });
    expect(hubRun).not.toHaveBeenCalled();
    c.ws.close();
  });
});

describe("machine.openExternal on an SSH Side (Filesystem tab)", () => {
  it("validates under the Side's machine policy (whole machine for a Host-local browser) and opens through Remote-SSH; only remote editors", async () => {
    const c = await client();
    await c.request({ type: "side.start", side: "ssh:box" });
    await c.request({ type: "session.list" });
    hubRun.mockClear();
    expect(await c.request({ type: "machine.openExternal", side: "ssh:box", path: folder, with: "code" })).toMatchObject({ type: "reply", result: {} });
    expect(hubRun.mock.calls[0]![0]).toEqual({ cmd: "/bin/code", args: ["--remote", "ssh-remote+box", folder] });
    // Whole machine for a Host-local browser: a path outside the Side's allowlisted roots.
    expect(await c.request({ type: "machine.openExternal", side: "ssh:box", path: outsideFile, with: "cursor" })).toMatchObject({ type: "reply", result: {} });
    expect(hubRun.mock.calls[1]![0]).toEqual({ cmd: "/bin/cursor", args: ["--remote", "ssh-remote+box", dirname(outsideFile), outsideFile] });
    for (const w of ["reveal", "default", "custom", "idea"]) {
      expect(await c.request({ type: "machine.openExternal", side: "ssh:box", path: file, with: w }), w).toMatchObject({ type: "error", code: "side_unsupported" });
    }
    expect(hubRun).toHaveBeenCalledTimes(2);
    c.ws.close();
  });
});
