// @module-tag user-visible
// Side panel workbench (Files / Changes & Git / Work) on a Side session (ADR 0046): explicit side routing goes to the owning
// Side, same-path multi-Side and repository-root-outside-session-cwd requests do not misroute, unknown / offline Sides fail
// clearly (never silently Hub), and Hub-local requests stay local.
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type ServerMessage } from "@agent-deck/protocol";
import { createProjects } from "../src/projects.ts";
import { createDaemon } from "../src/server.ts";
import { createSettings } from "../src/settings.ts";
import { createSides, runSide, wslSide, type SideProcess } from "../src/sides.ts";

const dir = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const webRoot = dir("web-");
writeFileSync(join(webRoot, "index.html"), "<h1>app</h1>");
const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";

const closeAll: (() => void)[] = [];
afterEach(() => {
  for (const f of closeAll.splice(0).reverse()) f();
});

async function client(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, TOKEN_PROTOCOL_PREFIX + token], { origin: `http://127.0.0.1:${port}` });
  const inbox: ServerMessage[] = [];
  ws.on("message", (d) => inbox.push(JSON.parse(String(d))));
  await new Promise<void>((resolve, reject) => (ws.once("open", () => resolve()), ws.once("error", reject)));
  closeAll.push(() => ws.close());
  const waitFor = (pred: (m: ServerMessage) => boolean, timeoutMs = 4000) =>
    new Promise<ServerMessage>((resolve, reject) => {
      const started = Date.now();
      const t = setInterval(() => {
        const m = inbox.find(pred) as ServerMessage | undefined;
        if (m) (clearInterval(t), resolve(m));
        else if (Date.now() - started > timeoutMs) (clearInterval(t), reject(new Error("timed out waiting for a message")));
      }, 5);
    });
  const request = async (msg: object): Promise<any> => {
    const reqId = Math.random().toString(36).slice(2);
    ws.send(JSON.stringify({ ...msg, reqId }));
    return waitFor((m) => (m.type === "reply" || m.type === "error") && "reqId" in m && m.reqId === reqId);
  };
  return { ws, inbox, waitFor, request };
}

/** A Side daemon in this process with real files / git / work on its own root, wired like the attach server. */
async function startRealSide(prepare: (sideRoot: string) => void, extra: { localRoot?: string } = {}) {
  const hubRoot = extra.localRoot ?? dir("hub-root-");
  const sideRoot = dir("side-root-");
  prepare(sideRoot);
  const sideRun = vi.fn(async (_c: { cmd: string; args: string[] }) => {});
  const sideOpen = { run: sideRun, editors: () => new Map(), winPath: async (p: string) => "\\\\wsl.localhost\\Ubuntu" + p.replaceAll("/", "\\") };
  const side = createDaemon({
    openExternal: sideOpen,
    webRoot,
    token: "",
    roots: [sideRoot],
    projectsDir: dir("side-projects-"),
    privateDir: dir("side-state-"),
    historyDir: dir("side-history-"),
    appSettings: createSettings(),
    projects: createProjects(),
  });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const exit = new EventEmitter();
  runSide({ ready: { schema: [2, 2], version: "1.0.0", startedBy: "attach" }, input: stdin, output: stdout, accept: side.accept, onEnd: () => exit.emit("exit", 0) });
  const proc: SideProcess = { stdin, stdout, stderr: new PassThrough(), kill: () => stdin.end(), on: (e, l) => exit.on(e, l) };
  const sides = createSides({ targets: [wslSide("Ubuntu")], spawn: () => proc, posixLocal: true, discoverMs: 0, discover: async () => [] });
  closeAll.push(() => sides.close());
  const hub = createDaemon({ webRoot, token, roots: [hubRoot], projects: createProjects(), appSettings: createSettings(), sides });
  await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
  closeAll.push(() => void hub.close(), () => void side.close());
  const port = (hub.address() as AddressInfo).port;
  const c = await client(port);
  expect(await c.request({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
  expect(await c.request({ type: "project.open", cwd: sideRoot, side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
  expect(await c.request({ type: "session.list", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
  return { c, port, sideRoot, hubRoot, sideRun, sideOpen, sides };
}

const SIDE = "wsl:Ubuntu";

describe.skipIf(process.platform === "win32")("Side panel Files on a Side (daemon WebSocket + in-process Side)", () => {
  it("reads and writes files, history, media, HTML preview, copy/download and Open in app on the owning Side with explicit side", async () => {
    const png = Buffer.from(Array.from({ length: 80 }, (_, i) => (i * 3) % 256));
    const { c, port, sideRoot, sideRun, sideOpen } = await startRealSide((root) => {
      writeFileSync(join(root, "hello.txt"), "one\n");
      writeFileSync(join(root, "img.png"), png);
      writeFileSync(join(root, "conflict.txt"), "base\n");
      mkdirSync(join(root, "site"), { recursive: true });
      writeFileSync(join(root, "site", "index.html"), '<!doctype html><p>side page</p><link rel="stylesheet" href="a.css">');
      writeFileSync(join(root, "site", "a.css"), "p{color:red}");
    });
    const file = join(sideRoot, "hello.txt");

    // Tree, create, write, read, copy, duplicate, rename, walk/chunks, delete.
    const listed = await c.request({ type: "fs.list", side: SIDE, path: sideRoot });
    expect(listed.result.entries.map((e: { name: string }) => e.name)).toEqual(expect.arrayContaining(["hello.txt", "img.png", "site"]));
    const created = join(sideRoot, "created.txt");
    expect(await c.request({ type: "fs.create", side: SIDE, path: created })).toMatchObject({ type: "reply", result: { path: created } });
    expect(await c.request({ type: "fs.write", side: SIDE, path: created, content: "hello side\n" })).toMatchObject({ type: "reply" });
    expect(await c.request({ type: "fs.read", side: SIDE, path: created })).toMatchObject({ type: "reply", result: { content: "hello side\n" } });
    expect(readFileSync(created, "utf8")).toBe("hello side\n");

    const copied = join(sideRoot, "copied.txt");
    expect(await c.request({ type: "fs.copy", side: SIDE, from: created, to: copied })).toMatchObject({ type: "reply", result: { path: copied } });
    expect(readFileSync(copied, "utf8")).toBe("hello side\n");
    const dup = await c.request({ type: "fs.duplicate", side: SIDE, path: copied });
    expect(existsSync(dup.result.path)).toBe(true);
    const renamed = join(sideRoot, "renamed.txt");
    expect(await c.request({ type: "fs.rename", side: SIDE, path: created, name: "renamed.txt" })).toMatchObject({ type: "reply", result: { path: renamed } });
    expect(existsSync(renamed)).toBe(true);
    expect(existsSync(created)).toBe(false);
    const walked = await c.request({ type: "fs.walk", side: SIDE, path: sideRoot });
    expect(walked.result.entries.map((e: { rel: string }) => e.rel)).toContain("renamed.txt");
    const chunk = await c.request({ type: "fs.readChunk", side: SIDE, path: renamed, offset: 0, length: 5 });
    expect(Buffer.from(chunk.result.data, "base64").toString()).toBe("hello");
    const chunked = join(sideRoot, "chunked.txt");
    expect(await c.request({ type: "fs.writeChunk", side: SIDE, path: chunked, offset: 0, data: Buffer.from("chunk").toString("base64") })).toMatchObject({ type: "reply", result: { size: 5 } });
    expect(readFileSync(chunked, "utf8")).toBe("chunk");
    expect(await c.request({ type: "fs.delete", side: SIDE, path: copied })).toMatchObject({ type: "reply" });
    expect(existsSync(copied)).toBe(false);

    // Local history: an overwrite snapshots the old content; list/read/create/rename/restore/delete stay on the Side.
    expect(await c.request({ type: "fs.write", side: SIDE, path: file, content: "two\n" })).toMatchObject({ type: "reply" });
    expect(readFileSync(file, "utf8")).toBe("two\n");
    const hist = await c.request({ type: "history.list", side: SIDE, path: file });
    expect(hist.result.entries.length).toBeGreaterThan(0);
    const entry = hist.result.entries.find((e: { reason: string }) => e.reason === "save") ?? hist.result.entries[0];
    expect(await c.request({ type: "history.read", side: SIDE, path: file, id: entry.id })).toMatchObject({ type: "reply", result: { content: "one\n" } });
    const made = await c.request({ type: "history.create", side: SIDE, path: file, label: "mark" });
    expect(made.result.entry).toMatchObject({ label: "mark" });
    expect(await c.request({ type: "history.rename", side: SIDE, path: file, id: made.result.entry.id, label: "renamed mark" })).toMatchObject({ type: "reply" });
    const read = await c.request({ type: "fs.read", side: SIDE, path: file });
    expect(await c.request({ type: "history.restore", side: SIDE, path: file, id: entry.id, baseMtime: read.result.mtime })).toMatchObject({ type: "reply" });
    expect(readFileSync(file, "utf8")).toBe("one\n");
    expect(await c.request({ type: "history.delete", side: SIDE, path: file, id: made.result.entry.id })).toMatchObject({ type: "reply" });

    // Media is served by the Hub at its own /media URL (bytes read from the Side).
    const media = await c.request({ type: "fs.media", side: SIDE, path: join(sideRoot, "img.png") });
    expect(media).toMatchObject({ type: "reply", result: { mime: "image/png", size: png.length } });
    const mediaRes = await fetch(`http://127.0.0.1:${port}${media.result.url}`);
    expect(mediaRes.status).toBe(200);
    expect(Buffer.from(await mediaRes.arrayBuffer()).equals(png)).toBe(true);

    // HTML preview is built on the Side and served by the Hub at its own /artifact URL.
    const page = await c.request({ type: "fs.htmlPreview", side: SIDE, path: join(sideRoot, "site", "index.html"), cwd: join(sideRoot, "site") });
    expect(page).toMatchObject({ type: "reply" });
    expect(page.result.url).toMatch(/^\/artifact\/[0-9a-f]{32}\/index\.html\?v=\d/);
    const pageRes = await fetch(`http://127.0.0.1:${port}${page.result.url}`, { headers: { "sec-fetch-dest": "iframe" } });
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain("side page");

    // Open in app runs on the Side (WSL: explorer.exe with the converted Windows path).
    sideRun.mockClear();
    expect(await c.request({ type: "fs.openExternal", side: SIDE, path: file, cwd: sideRoot, with: "reveal" })).toMatchObject({ type: "reply" });
    expect(sideRun).toHaveBeenCalledWith({ cmd: "explorer.exe", args: ["/select," + (await sideOpen.winPath(file))], ignoreExit: true, show: true });
  });
});

describe.skipIf(process.platform === "win32")("Side panel Changes / Git on a Side", () => {
  it("runs status, diff, commit, branch, stash, conflict and worktree operations on the owning Side with explicit side", async () => {
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8", stdio: "ignore" });
    const { c, sideRoot } = await startRealSide((root) => {
      const run = (...a: string[]) => git(root, ...a);
      run("init", "-q", "-b", "main");
      writeFileSync(join(root, "base.txt"), "base\n");
      writeFileSync(join(root, "conflict.txt"), "base\n");
      run("add", "-A");
      run("commit", "-q", "-m", "initial");
      run("branch", "other");
      run("checkout", "-q", "other");
      writeFileSync(join(root, "conflict.txt"), "other\n");
      run("add", "-A");
      run("commit", "-q", "-m", "other change");
      run("checkout", "-q", "main");
      writeFileSync(join(root, "conflict.txt"), "main\n");
      run("add", "-A");
      run("commit", "-q", "-m", "main change");
    });

    expect(await c.request({ type: "git.status", side: SIDE, cwd: sideRoot })).toMatchObject({ type: "reply", result: { status: { branch: "main" } } });
    writeFileSync(join(sideRoot, "base.txt"), "changed\n");
    const diff = await c.request({ type: "git.diff", side: SIDE, cwd: sideRoot, base: "head" });
    expect(diff.result.diff.files.map((f: { path: string }) => f.path)).toContain("base.txt");
    expect((await c.request({ type: "git.log", side: SIDE, cwd: sideRoot, limit: 5 })).result.log.commits.length).toBeGreaterThanOrEqual(2);

    // Commit a new file created on the Side.
    expect(await c.request({ type: "fs.create", side: SIDE, path: join(sideRoot, "added.txt") })).toMatchObject({ type: "reply" });
    expect(await c.request({ type: "fs.write", side: SIDE, path: join(sideRoot, "added.txt"), content: "added\n" })).toMatchObject({ type: "reply" });
    const committed = await c.request({ type: "git.commitFiles", side: SIDE, cwd: sideRoot, paths: ["added.txt"], message: "add file" });
    expect(committed).toMatchObject({ type: "reply" });
    expect((await c.request({ type: "git.log", side: SIDE, cwd: sideRoot, limit: 1 })).result.log.commits[0].subject).toBe("add file");

    // Branch switch.
    expect(await c.request({ type: "git.branchCreate", side: SIDE, cwd: sideRoot, name: "feature/side", checkout: true })).toMatchObject({ type: "reply" });
    expect(await c.request({ type: "git.status", side: SIDE, cwd: sideRoot })).toMatchObject({ type: "reply", result: { status: { branch: "feature/side" } } });
    expect(await c.request({ type: "git.checkout", side: SIDE, cwd: sideRoot, ref: "refs/heads/main" })).toMatchObject({ type: "reply" });
    expect(await c.request({ type: "git.status", side: SIDE, cwd: sideRoot })).toMatchObject({ type: "reply", result: { status: { branch: "main" } } });

    // Stash push / list / pop.
    writeFileSync(join(sideRoot, "base.txt"), "stash me\n");
    expect(await c.request({ type: "git.stashPush", side: SIDE, cwd: sideRoot, includeUntracked: true })).toMatchObject({ type: "reply" });
    const stashes = await c.request({ type: "git.stashList", side: SIDE, cwd: sideRoot });
    expect(stashes.result.stashes.length).toBe(1);
    expect(await c.request({ type: "git.stashPop", side: SIDE, cwd: sideRoot, index: 0, hash: stashes.result.stashes[0].hash })).toMatchObject({ type: "reply" });
    expect(readFileSync(join(sideRoot, "base.txt"), "utf8")).toBe("stash me\n");

    // Worktree create / branches / status / remove on the Side.
    const wt = await c.request({ type: "worktree.create", side: SIDE, cwd: sideRoot, branch: "feat/wt" });
    expect(wt).toMatchObject({ type: "reply" });
    expect(wt.result.path).toBe(join(sideRoot, ".claude", "worktrees", "feat-wt"));
    expect(existsSync(wt.result.path)).toBe(true);
    expect((await c.request({ type: "worktree.branches", side: SIDE, cwd: sideRoot })).result.branches.map((b: { name: string }) => b.name)).toContain("feat/wt");
    expect(await c.request({ type: "worktree.status", side: SIDE, cwd: sideRoot, path: wt.result.path })).toMatchObject({ type: "reply" });
    expect(await c.request({ type: "worktree.remove", side: SIDE, cwd: sideRoot, path: wt.result.path, deleteBranch: true })).toMatchObject({ type: "reply" });
    expect(existsSync(wt.result.path)).toBe(false);

    // Conflict: the repository has a real merge conflict; git.operation reports it and git.abort resolves it on the Side.
    try {
      git(sideRoot, "merge", "other");
    } catch {
      // Expected conflict exit.
    }
    const op = await c.request({ type: "git.operation", side: SIDE, cwd: sideRoot });
    expect(op).toMatchObject({ type: "reply", result: { operation: { kind: "merge" } } });
    expect(op.result.operation.conflicted).toContain("conflict.txt");
    expect(await c.request({ type: "git.abort", side: SIDE, cwd: sideRoot, kind: "merge" })).toMatchObject({ type: "reply" });
    expect((await c.request({ type: "git.operation", side: SIDE, cwd: sideRoot })).result.operation).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("Side panel Work (Spec / Ticket / Artifact) on a Side", () => {
  it("reads and updates Specs, Tickets and Artifacts on the owning Side with explicit side", async () => {
    const { c, sideRoot } = await startRealSide((root) => {
      mkdirSync(join(root, ".scratch", "login", "issues"), { recursive: true });
      writeFileSync(join(root, ".scratch", "login", "spec.md"), "# Login flow\n\n## Problem Statement\n\nOld\n");
      writeFileSync(join(root, ".scratch", "login", "issues", "01-add-form.md"), "# 01: Add form\n\nBody\n\n- [ ] Check\n\nStatus: ready-for-agent\n");
      writeFileSync(join(root, ".scratch", "login", "report.html"), "<h1>Login report</h1>");
    });

    const list = await c.request({ type: "work.list", side: SIDE, cwd: sideRoot, filter: "all" });
    expect(list).toMatchObject({ type: "reply", result: { source: "scratch" } });
    expect(list.result.specs.map((s: { slug?: string }) => s.slug)).toContain("login");
    expect(list.result.artifacts.map((a: { path: string }) => a.path)).toContain(join(sideRoot, ".scratch", "login", "report.html"));
    expect(await c.request({ type: "spec.list", side: SIDE, cwd: sideRoot })).toMatchObject({ type: "reply", result: { specs: expect.arrayContaining([expect.objectContaining({ slug: "login" })]) } });
    const spec = await c.request({ type: "spec.read", side: SIDE, cwd: sideRoot, path: join(sideRoot, ".scratch", "login", "spec.md") });
    expect(spec.result.markdown).toContain("# Login flow");
    const tickets = await c.request({ type: "tickets.list", side: SIDE, cwd: sideRoot });
    expect(tickets.result.tickets.map((t: { id: string }) => t.id)).toContain("login/01");
    const ticket = await c.request({ type: "tickets.read", side: SIDE, cwd: sideRoot, id: "login/01" });
    expect(ticket.result.ticket).toMatchObject({ title: "Add form", source: "scratch" });
    expect(await c.request({ type: "tickets.update", side: SIDE, cwd: sideRoot, id: "login/01", action: { kind: "claim" } })).toMatchObject({ type: "reply", result: { ticket: { claimed: true } } });
    const checked = await c.request({ type: "tickets.update", side: SIDE, cwd: sideRoot, id: "login/01", action: { kind: "check", index: 0, checked: true } });
    expect(checked.result.ticket.acceptance[0]).toMatchObject({ checked: true });
    expect(readFileSync(join(sideRoot, ".scratch", "login", "issues", "01-add-form.md"), "utf8")).toContain("- [x] Check");
    expect((await c.request({ type: "artifact.list", side: SIDE, cwd: sideRoot })).result.artifacts.map((a: { path: string }) => a.path)).toContain(join(sideRoot, ".scratch", "login", "report.html"));
    // Editing a scratch spec/ticket goes through fs.write on the same Side.
    const write = await c.request({ type: "fs.write", side: SIDE, path: join(sideRoot, ".scratch", "login", "spec.md"), content: "# Login flow\n\nNew\n" });
    expect(write).toMatchObject({ type: "reply" });
    expect((await c.request({ type: "spec.read", side: SIDE, cwd: sideRoot, path: join(sideRoot, ".scratch", "login", "spec.md") })).result.markdown).toContain("New");
  });
});

/** One scripted Side: records every forwarded message and replies with `{watching: paths}` for fs.watch, else `{}`. */
function scriptedSide(id: string, log: { id: string; m: Record<string, unknown> }[]) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const exit = new EventEmitter();
  let buf = "";
  let c = 0;
  stdout.write(JSON.stringify({ ready: true, schema: [2, 2], version: "1.0.0" }) + "\n");
  stdin.on("data", (d) => {
    buf += d;
    const parts = buf.split("\n");
    buf = parts.pop()!;
    for (const line of parts) {
      if (!line) continue;
      const f = JSON.parse(line) as { c?: number; o?: unknown; m?: { type: string; reqId: string; [k: string]: unknown } };
      if (f.m) {
        log.push({ id, m: f.m });
        const result = f.m.type === "fs.watch" ? { watching: f.m.paths ?? [] } : {};
        stdout.write(JSON.stringify({ c, m: { type: "reply", reqId: f.m.reqId, result } }) + "\n");
      } else if (typeof f.c === "number" && f.o) c = f.c;
      else if (typeof f.c === "number") c = f.c;
    }
  });
  const proc: SideProcess = { stdin, stdout, stderr: new PassThrough(), kill: () => {}, on: (e, l) => exit.on(e, l) };
  return proc;
}

describe("Side panel routing: explicit side wins; ambiguity and unknown / offline Sides fail clearly (daemon WebSocket)", () => {
  it("routes every Files / Git / Work request to the named Side, fixes same-path multi-Side and repo-root-outside-cwd, and never silently falls back to the Hub", async () => {
    const hubRoot = dir("hub-local-");
    writeFileSync(join(hubRoot, "local.txt"), "hub local\n");
    const log: { id: string; m: Record<string, unknown> }[] = [];
    const sides = createSides({
      targets: [wslSide("Ubuntu"), wslSide("Debian"), wslSide("Old")],
      posixLocal: true,
      discoverMs: 0,
      discover: async () => [],
      spawn: (id) => scriptedSide(id, log),
    });
    closeAll.push(() => sides.close());
    const hub = createDaemon({ webRoot, token, roots: [hubRoot], projects: createProjects(), appSettings: createSettings(), sides });
    await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
    closeAll.push(() => void hub.close());
    const port = (hub.address() as AddressInfo).port;
    const c = await client(port);
    for (const id of ["wsl:Ubuntu", "wsl:Debian"]) expect(await c.request({ type: "side.start", side: id })).toMatchObject({ type: "reply" });

    // Two Sides own the same POSIX path; one Side also owns a subfolder of a repository whose root is above it.
    expect(sides.claimCwd("wsl:Ubuntu", "/shared/proj")).toBe(true);
    expect(sides.claimCwd("wsl:Debian", "/shared/proj")).toBe(true);
    expect(sides.claimCwd("wsl:Ubuntu", "/repo/sub")).toBe(true);
    expect(sides.pathSide("/shared/proj/a.txt")).toBeUndefined();
    expect(sides.pathConflict("/shared/proj/a.txt")).toBe(true);
    log.length = 0;

    // Explicit side is authoritative for the same path: Ubuntu then Debian each get exactly their own request (without a forwarded side field).
    expect(await c.request({ type: "fs.read", side: "wsl:Ubuntu", path: "/shared/proj/a.txt" })).toMatchObject({ type: "reply" });
    expect(await c.request({ type: "fs.read", side: "wsl:Debian", path: "/shared/proj/a.txt" })).toMatchObject({ type: "reply" });
    expect(log.filter((x) => x.m.type === "fs.read").map((x) => x.id)).toEqual(["wsl:Ubuntu", "wsl:Debian"]);
    expect(log.filter((x) => x.m.type === "fs.read").every((x) => !("side" in x.m))).toBe(true);

    // Same path with Git and Work requests (and history) also goes by the explicit side.
    expect(await c.request({ type: "git.status", side: "wsl:Debian", cwd: "/shared/proj" })).toMatchObject({ type: "reply" });
    expect(await c.request({ type: "work.list", side: "wsl:Ubuntu", cwd: "/shared/proj" })).toMatchObject({ type: "reply" });
    expect(await c.request({ type: "history.list", side: "wsl:Debian", path: "/shared/proj/a.txt" })).toMatchObject({ type: "reply" });
    expect(log.filter((x) => ["git.status", "work.list", "history.list"].includes(String(x.m.type))).map((x) => `${x.m.type}:${x.id}`)).toEqual(["git.status:wsl:Debian", "work.list:wsl:Ubuntu", "history.list:wsl:Debian"]);

    // fs.watch and fs.copy honour an explicit side too (fs.watch no longer relies only on path splitting).
    expect(await c.request({ type: "fs.watch", side: "wsl:Debian", paths: ["/shared/proj/a.txt"] })).toMatchObject({ type: "reply", result: { watching: ["/shared/proj/a.txt"] } });
    expect(await c.request({ type: "fs.copy", side: "wsl:Ubuntu", from: "/shared/proj/a", to: "/shared/proj/b" })).toMatchObject({ type: "reply" });
    expect(log.filter((x) => x.m.type === "fs.watch").map((x) => x.id)).toEqual(["wsl:Debian"]);
    expect(log.filter((x) => x.m.type === "fs.copy").map((x) => x.id)).toEqual(["wsl:Ubuntu"]);
    expect(log.filter((x) => x.m.type === "fs.watch" || x.m.type === "fs.copy").every((x) => !("side" in x.m))).toBe(true);

    const before = log.length;
    // No explicit side on an ambiguous path: side_conflict, not the last learned Side or the Hub.
    const ambiguous = await c.request({ type: "fs.read", path: "/shared/proj/a.txt" });
    expect(ambiguous).toMatchObject({ type: "error", code: "side_conflict" });
    expect(log.length).toBe(before);

    // Repository root above the session cwd: explicit side wins, and the legacy path fallback still finds the side that owns the subfolder.
    expect(await c.request({ type: "git.status", side: "wsl:Debian", cwd: "/repo" })).toMatchObject({ type: "reply" });
    expect(log.at(-1)).toMatchObject({ id: "wsl:Debian", m: { type: "git.status" } });
    expect(await c.request({ type: "git.status", cwd: "/repo" })).toMatchObject({ type: "reply" });
    expect(log.at(-1)).toMatchObject({ id: "wsl:Ubuntu", m: { type: "git.status" } });
    expect(await c.request({ type: "git.diff", cwd: "/repo", base: "head" })).toMatchObject({ type: "reply" });
    expect(log.at(-1)).toMatchObject({ id: "wsl:Ubuntu", m: { type: "git.diff" } });

    // Unknown side: unknown_side in every forwardable class; no fallback, no frame, no local call.
    for (const msg of [
      { type: "fs.read", side: "wsl:Nope", path: "/shared/proj/a.txt" },
      { type: "git.status", side: "wsl:Nope", cwd: "/repo" },
      { type: "work.list", side: "wsl:Nope", cwd: "/repo" },
      { type: "history.list", side: "wsl:Nope", path: "/shared/proj/a.txt" },
      { type: "fs.openExternal", side: "wsl:Nope", path: "/shared/proj/a.txt", cwd: "/shared/proj", with: "reveal" },
      { type: "fs.watch", side: "wsl:Nope", paths: ["/shared/proj/a.txt"] },
    ]) {
      expect(await c.request(msg), msg.type).toMatchObject({ type: "error", code: "unknown_side" });
    }
    expect(log.length).toBe(before + 3);

    // Configured but offline Side: side_not_ready (never silently the Hub) for path, media, git and work requests.
    for (const msg of [
      { type: "fs.read", side: "wsl:Old", path: "/shared/proj/a.txt" },
      { type: "fs.media", side: "wsl:Old", path: "/shared/proj/a.png" },
      { type: "fs.htmlPreview", side: "wsl:Old", path: "/shared/proj/a.html", cwd: "/shared/proj" },
      { type: "git.status", side: "wsl:Old", cwd: "/shared/proj" },
      { type: "work.list", side: "wsl:Old", cwd: "/shared/proj" },
      { type: "history.list", side: "wsl:Old", path: "/shared/proj/a.txt" },
      { type: "fs.openExternal", side: "wsl:Old", path: "/shared/proj/a.txt", cwd: "/shared/proj", with: "reveal" },
      { type: "fs.watch", side: "wsl:Old", paths: ["/shared/proj/a.txt"] },
    ]) {
      expect(await c.request(msg), msg.type).toMatchObject({ type: "error", code: "side_not_ready" });
    }
    expect(log.some((x) => x.id === "wsl:Old")).toBe(false);
    expect(log.length).toBe(before + 3);

    // Hub-local requests stay local and return real Hub data with no side field.
    const local = await c.request({ type: "fs.read", path: join(hubRoot, "local.txt") });
    expect(local).toMatchObject({ type: "reply", result: { content: "hub local\n" } });
    expect(local).not.toHaveProperty("side");
    expect(log.length).toBe(before + 3);
  });
});
