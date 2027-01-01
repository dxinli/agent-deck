// @module-tag user-visible
import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { hostname, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { NODE_MIN, TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type PushPayload, type ServerMessage } from "@agent-deck/protocol";
import { runGit } from "../src/git-runner.ts";
import { SideGone } from "../src/wsl-git.ts";
import { createProjects } from "../src/projects.ts";
import { createSettings, DEFAULTS } from "../src/settings.ts";
import { projectFolder, transcriptFile } from "../src/transcript-reader.ts";
import { ROUTES } from "../src/side-routes.ts";
import { createDaemon } from "../src/server.ts";
import { checkMessage, checkScript, createRouter, createSides, dockerExecArgs, dockerSide, parseDistros, parseSaved, runSide, setupMessage, setupScript, wslArgs, wslSide, type SavedSide, type SideProcess } from "../src/sides.ts";

const dir = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const webRoot = dir("web-");
writeFileSync(join(webRoot, "index.html"), "<h1>app</h1>");
const winRoot = dir("win-");
const wslRoot = dir("wsl-");
const sideSession = "5d1e2f3a-4b5c-4d6e-8f70-81a2b3c4d5e6";
const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";

/** A side daemon in this process, wired like the attach server of a Hub (`agent-deck side --attach`). */
function inProcessSide(root = wslRoot, session = sideSession, onDaemon?: (d: ReturnType<typeof createDaemon>) => void): SideProcess {
  // A fixture transcript so the side's single session list has a row (the reader scans the projects folder).
  const projectsDir = dir("side-projects-");
  const tx = transcriptFile(projectsDir, root, session);
  mkdirSync(join(projectsDir, projectFolder(root)), { recursive: true });
  writeFileSync(
    tx,
    JSON.stringify({ sessionId: session, isSidechain: false, timestamp: "2026-01-01T00:00:00.000Z", cwd: root, userType: "external", type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "side work" } }) + "\n",
  );
  const side = createDaemon({
    openExternal: sideOpen,
    webRoot,
    token: "",
    roots: [root],
    projectsDir,
    appSettings: createSettings(),
    projects: createProjects(),
  });
  onDaemon?.(side);
  const stdin = new PassThrough();
  stdin.on("data", (d) => void sideFrames.push(String(d)));
  const stdout = new PassThrough();
  const exit = new EventEmitter();
  const host = runSide({ ready: { schema: [2, 2], version: "1.0.0", startedBy: "attach" }, input: stdin, output: stdout, accept: side.accept, onEnd: () => exit.emit("exit", 0) });
  sidePush = host.push;
  return { stdin, stdout, stderr: new PassThrough(), kill: () => stdin.end(), on: (e, l) => exit.on(e, l) };
}
let sidePush: (p: PushPayload) => void = () => {};
/** The side daemon's fs.openExternal option (a WSL daemon: `winPath` set); `run` records the commands. */
const sideRun = vi.fn(async (_c: { cmd: string; args: string[] }) => {});
const sideOpen = { run: sideRun, editors: () => new Map(), winPath: async (p: string) => "\\\\wsl.localhost\\Ubuntu" + p.replaceAll("/", "\\") };
/** What the hub wrote to the side's stdin. */
const sideFrames: string[] = [];

/** A side whose start script stops at a missing prerequisite. */
function failingSide(code: string): SideProcess {
  const stdout = new PassThrough();
  const exit = new EventEmitter();
  setTimeout(() => (stdout.write(`Welcome to Ubuntu\nAGENT_DECK_SETUP ${code} v20.1.0\n`), setTimeout(() => exit.emit("exit", 3), 10)), 10);
  return { stdin: new PassThrough(), stdout, stderr: new PassThrough(), kill: () => {}, on: (e, l) => exit.on(e, l) };
}

const hasSh = spawnSync("sh", ["-c", "true"]).status === 0;

const pushes: PushPayload[] = [];
let saved: SavedSide[] = [];
const sides = createSides({
  targets: [wslSide("Ubuntu"), wslSide("Old")],
  spawn: (id) => (id === "wsl:Ubuntu" ? inProcessSide() : failingSide("node_old")),
  onPush: (p) => pushes.push(p),
  save: (x) => (saved = x),
  posixLocal: true,
});
const hub = createDaemon({ webRoot, token, roots: [winRoot], projects: createProjects(), sides });
await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
const { port } = hub.address() as AddressInfo;
afterAll(() => void (hub.close(), sides.close()));

const get = (url: string, headers: Record<string, string> = {}, method = "GET") =>
  new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: url, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });

async function client(p = port) {
  const ws = new WebSocket(`ws://127.0.0.1:${p}/ws`, [WS_PROTOCOL, TOKEN_PROTOCOL_PREFIX + token], { origin: `http://127.0.0.1:${p}` });
  const inbox: ServerMessage[] = [];
  ws.on("message", (d) => inbox.push(JSON.parse(String(d))));
  await new Promise((r) => ws.once("open", r));
  const waitFor = (pred: (m: ServerMessage) => boolean) =>
    new Promise<ServerMessage>((resolve) => {
      const t = setInterval(() => {
        const m = inbox.find(pred);
        if (m) clearInterval(t), resolve(m);
      }, 5);
    });
  const request = async (msg: object): Promise<any> => {
    const reqId = Math.random().toString(36);
    ws.send(JSON.stringify({ ...msg, reqId }));
    return waitFor((m) => (m.type === "reply" || m.type === "error") && m.reqId === reqId);
  };
  return { ws, inbox, waitFor, request };
}

describe("sides", () => {
  it("upgrade keeps legacy sides.json / attached records as Configured Sides and hides unsaved discovered candidates", async () => {
    // sides.json used to be an array of IDs or `{sides: [...]}`; both stay saved (keys optional, old flags kept).
    expect(parseSaved(["wsl:Ubuntu", { id: "ssh:box", key: "k1", update: false, start: false }, { id: 7 }, null])).toMatchObject([
      { id: "wsl:Ubuntu" },
      { id: "ssh:box", key: "k1", update: false, start: false },
    ]);
    expect(parseSaved({ sides: ["ssh:box"] })).toMatchObject([{ id: "ssh:box" }]);
    expect(parseSaved("garbage")).toEqual([]);
    const spawns: string[] = [];
    const s = createSides({
      targets: [wslSide("Ubuntu")],
      saved: parseSaved(["wsl:Ubuntu", { id: "ssh:box" }]),
      attached: { read: () => ["ssh:box"], write: () => {} },
      discover: async () => [dockerSide("dev"), { id: "ssh:box", label: "SSH: box" }],
      discoverMs: 0,
      check: async () => ({ verdict: "installed", key: "k", facts: { reachable: true, installed: "current" } }),
      spawn: (id) => (spawns.push(id), scriptedSide(() => ({}))),
    });
    await s.refresh(true);
    await expect.poll(() => s.list().map((x) => x.id)).toEqual(["local", "wsl:Ubuntu", "ssh:box"]);
    expect(spawns.sort()).toEqual(["ssh:box", "wsl:Ubuntu"]);
    expect(s.list().find((x) => x.id === "docker:dev")).toBeUndefined();
    s.close();
  });

  it("parses wsl.exe -l -q (UTF-16LE) without Docker Desktop's distros", () => {
    expect(parseDistros(Buffer.from("Ubuntu\r\ndocker-desktop\r\nrancher-desktop-data\r\nDebian\r\n\r\n", "utf16le"))).toEqual(["Ubuntu", "Debian"]);
    expect(parseDistros(Buffer.from("Ubuntu\n"))).toEqual(["Ubuntu"]);
  });

  it("passes the setup script to wsl.exe without quotes or newlines on the command line", () => {
    const args = wslArgs("Ubuntu", setupScript("C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\agent-deck", "1.2.3-1700000000000"));
    expect(args.slice(0, 5)).toEqual(["-d", "Ubuntu", "--exec", "bash", "-lic"]);
    expect(args[5]).not.toMatch(/["\n]/);
    const script = Buffer.from(/echo (\S+) \|/.exec(args[5]!)![1]!, "base64").toString();
    expect(script).toContain("wslpath -u 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\agent-deck'");
    expect(script).toContain('dir="$root/1.2.3-1700000000000"');
    expect(script).toContain('exec "${n:-node}" "$cli" side --attach --start');
  });

  it("the setup script installs into a temp folder, checks it, and only then moves it over the old install", () => {
    for (const kind of ["wsl", "docker"] as const) {
      const s = setupScript(kind === "docker" ? "/tmp/a.tgz" : "C:\\p", "1.2.3-1", kind);
      const at = (part: string) => { const i = s.indexOf(part); expect(i, part).toBeGreaterThan(-1); return i; };
      const order = [at('npm install --prefix "$new"'), at('[ -f "$new/node_modules/agent-deck/dist/cli.js" ]'), at('node "$new/node_modules/agent-deck/dist/cli.js" --version'), at('mv "$dir" "$old"'), at('mv "$new" "$dir"')];
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(s).not.toContain('npm install --prefix "$dir"');
      expect(s).not.toMatch(/rm -rf "\$dir"; mkdir/);
      expect(s).toContain("install_failed");
      expect(s.split("\n").some((l) => /^ *\[ -e "\$dir" \]|if \[ -e "\$dir" \]/.test(l))).toBe(true);
    }
  });

  it("the docker setup script runs in plain sh: the tarball, no wslpath, roots from the working dir", () => {
    const s = setupScript("/tmp/agent-deck-side-0.2.0-1.tgz", "0.2.0-1", "docker");
    for (const part of ["src='/tmp/agent-deck-side-0.2.0-1.tgz'", 'AGENT_DECK_ROOTS="$HOME:$PWD"', "say build_tools_missing", 'exec "${n:-node}" "$cli" side --attach --start', 'rm -f "$src"']) expect(s).toContain(part);
    expect(s).not.toContain("not_logged_in");
    for (const part of ["wslpath", "<(", "[[", "--install-links", "-exec"]) expect(s).not.toContain(part);
    expect(dockerExecArgs("dev", s)).toEqual(["exec", "-i", "dev", "sh", "-c", s]);
    if (hasSh) expect(spawnSync("sh", ["-n", "-c", s]).status).toBe(0);
  });

  // node-gyp downloads the Node headers unless npm_config_nodedir names a folder with include/node (GH-260).
  describe.skipIf(!hasSh || process.platform === "win32")("the setup script and npm_config_nodedir", () => {
    const FAKE = "22.99.1";
    /** Runs the docker setup script with a fake node (prints FAKE) and a fake npm that records npm_config_nodedir; `headers`: node.h and node_version.h under <prefix>/include/node. */
    function run({ headers, version = FAKE, env = {}, symlinked, nodeH = true }: { headers?: "prefix" | "none"; version?: string; env?: Record<string, string>; symlinked?: boolean; nodeH?: boolean }) {
      const home = dir("nd-home-");
      const prefix = dir("nd-prefix-");
      const bin = join(prefix, "bin");
      mkdirSync(bin, { recursive: true });
      const tools = dir("nd-tools-");
      for (const tool of ["make", "python3", "g++"]) writeFileSync(join(tools, tool), "#!/bin/sh\n", { mode: 0o755 });
      const [maj, min, pat] = version.split(".");
      if (headers === "prefix") {
        mkdirSync(join(prefix, "include/node"), { recursive: true });
        if (nodeH) writeFileSync(join(prefix, "include/node/node.h"), "");
        writeFileSync(join(prefix, "include/node/node_version.h"), `#define NODE_MAJOR_VERSION ${maj}\n#define NODE_MINOR_VERSION ${min}\n#define NODE_PATCH_VERSION ${pat}\n`);
      }
      writeFileSync(join(bin, "node"), `#!/bin/sh\ncase "$1" in -v) echo v${FAKE};; -e) echo agent-deck-node-ok;; -p) case "$2" in *split*) echo 22;; *execPath*) echo "$(dirname "$(readlink -f "$0")")/node";; *) echo ${FAKE};; esac;; *) exec '${process.execPath}' "$@";; esac\n`, { mode: 0o755 });
      // symlinked: node reaches PATH through a link in a folder without headers (Volta, asdf, /usr/bin/node -> /opt/node/bin/node)
      let nodeBin = bin;
      if (symlinked) {
        const link = dir("nd-link-");
        mkdirSync(join(link, "bin"));
        symlinkSync(join(bin, "node"), join(link, "bin/node"));
        nodeBin = join(link, "bin");
      }
      const log = join(home, "nodedir.log");
      writeFileSync(join(tools, "npm"), `#!/bin/sh\nwhile [ "$1" != --prefix ]; do shift; done; p=$2\necho "\${npm_config_nodedir-unset}" >> '${log}'\nmkdir -p "$p/node_modules/agent-deck/dist"\necho 'console.log("side started nodedir=" + process.env.npm_config_nodedir)' > "$p/node_modules/agent-deck/dist/cli.js"\n`, { mode: 0o755 });
      const tgz = join(home, "side.tgz");
      writeFileSync(tgz, "");
      const r = spawnSync("sh", ["-c", setupScript(tgz, "0.5.0-1", "docker")], { cwd: home, encoding: "utf8", env: { PATH: `${nodeBin}:${tools}:${process.env.PATH}`, HOME: home, ANTHROPIC_API_KEY: "test", ...env } });
      return { out: r.stdout, nodedir: readFileSync(log, "utf8").trim(), prefix };
    }

    it.each([
      ["the header is missing", { headers: "none" }],
      ["the headers are another version than the node", { headers: "prefix", version: "22.98.0" }],
      ["node_version.h exists but node.h is missing", { headers: "prefix", nodeH: false }],
    ] as const)("does not set npm_config_nodedir when %s", (_n, opts) => {
      const r = run({ ...opts });
      expect(r.out).toContain("side started");
      expect(r.nodedir).toBe("unset");
    });
    it("finds the headers of the real node when node on PATH is a symlink (process.execPath)", () => {
      const r = run({ headers: "prefix", symlinked: true });
      expect(r.nodedir).toBe(r.prefix);
    });
    it("the started side process does not get npm_config_nodedir", () => {
      const r = run({ headers: "prefix" });
      expect(r.nodedir).toBe(r.prefix);
      expect(r.out).toContain("side started nodedir=undefined");
    });
    it("keeps an npm_config_nodedir the environment already has", () => {
      expect(run({ headers: "prefix", env: { npm_config_nodedir: "/custom" } }).nodedir).toBe("/custom");
    });
  });

  it("a found Node.js that does not start agent-deck: the hub starts again once with the pinned one, with the reason as a note; no error", async () => {
    const calls: { pinned?: boolean }[] = [];
    const notes: (string | undefined)[] = [];
    let list: () => { nodeNote?: string; state: string }[] = () => [];
    const spawn = vi.fn(async (_id: string, o: { pinned?: boolean }) => {
      calls.push({ pinned: o.pinned });
      notes.push(list().find((x) => x.state === "starting")?.nodeNote);
      return o.pinned ? inProcessSide() : failingSide("node_unusable");
    });
    const two = createSides({ targets: [wslSide("Ubuntu")], spawn: spawn as never, posixLocal: true });
    list = () => two.list() as never;
    await two.start("wsl:Ubuntu");
    expect(calls).toEqual([{ pinned: undefined }, { pinned: true }]);
    expect(notes[1]).toMatch(/did not start agent-deck/);
    expect(two.list().find((x) => x.id === "wsl:Ubuntu")).toMatchObject({ state: "ready" });
    // The pinned start fails too: an error, no third try.
    spawn.mockClear();
    const three = createSides({ targets: [wslSide("Ubuntu")], spawn: (async () => failingSide("node_unusable")) as never, posixLocal: true });
    await expect(three.start("wsl:Ubuntu")).rejects.toThrow();
  });

  it("the minimum Node.js comes from engines.node: messages carry it, no script hard-codes a version", () => {
    for (const m of [setupMessage("node_missing", "", "X"), setupMessage("node_old", "v18", "X", true), checkMessage("node_missing", "X"), checkMessage("node_old", "X", { docker: true, detail: "v18" })]) expect(m).toContain(NODE_MIN);
    for (const s of [setupScript("/s", "k", "docker"), setupScript("C:\\p", "k", "wsl"), checkScript("k", "docker"), checkScript("k", "wsl", "C:\\p")]) expect(s).not.toMatch(/-ge 22|>= ?22/);
    expect(setupMessage("node_changed", "", "X")).toMatch(/changed while it started/);
    // Summary on the first line, the tool output after it: the sidebar shows the summary and hides the rest behind Details.
    expect(setupMessage("install_failed", "npm ERR! 403 Forbidden", "SSH: box", "host").split("\n")).toEqual(["Installing agent-deck in SSH: box failed. Check its network and npm, then retry.", "npm ERR! 403 Forbidden"]);
    expect(setupMessage("install_failed", "", "SSH: box", "host")).not.toContain("\n");
  });

  it("setup errors in a container name the container's next step", () => {
    expect(setupMessage("node_missing", "", "Docker: dev", true)).toBe("Node.js 22 or newer is not installed in Docker: dev. Use an image with Node.js 22+ (e.g. node:22) or install it in the container, then retry.");
    expect(setupMessage("build_tools_missing", "", "WSL: Ubuntu")).toBe("WSL: Ubuntu needs make, python3 and g++ to build the terminal support (node-pty). Install them there (Debian/Ubuntu: apt-get install -y make python3 g++; Alpine: apk add make python3 g++), then retry.");
  });

  it.skipIf(process.platform === "win32")("side.list lists every side; session.list pulls one target and keeps the Hub's own list local", async () => {
    const c = await client();
    const before = await c.request({ type: "side.list" });
    expect(before.result.sides).toEqual([
      { id: "local", label: "Windows", state: "ready", hostname: hostname() },
      { id: "wsl:Ubuntu", label: "WSL: Ubuntu", state: "off" },
      { id: "wsl:Old", label: "WSL: Old", state: "off" },
    ]);
    const localBefore = await c.request({ type: "session.list" });
    expect(localBefore.result.sessions).toEqual([]);
    expect(localBefore.result).not.toHaveProperty("sides");
    expect(localBefore.result).not.toHaveProperty("docker");
    expect(localBefore.result).not.toHaveProperty("ssh");

    expect(await c.request({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
    expect(saved.map((x) => x.id)).toEqual(["wsl:Ubuntu"]);
    // The side's folders, from the picker's side chooser.
    expect((await c.request({ type: "fs.list", side: "wsl:Ubuntu" })).result.entries).toEqual([{ name: wslRoot, path: wslRoot, isDir: true }]);
    expect((await c.request({ type: "fs.list" })).result.entries).toEqual([{ name: winRoot, path: winRoot, isDir: true }]);
    expect(await c.request({ type: "project.open", cwd: wslRoot, side: "wsl:Ubuntu" })).toMatchObject({ result: { cwd: wslRoot } });

    // The Side's projects and sessions come only from that Side's list; the Hub's own list stays local.
    const after = await c.request({ type: "session.list", side: "wsl:Ubuntu" });
    expect(after.result.projects).toEqual([wslRoot]);
    expect(after.result.sessions).toMatchObject([{ id: sideSession, cwd: wslRoot, title: "side work" }]);
    expect(sides.cwdSide.get(wslRoot)).toBe("wsl:Ubuntu");
    const localAfter = await c.request({ type: "session.list" });
    expect(localAfter.result.projects).toEqual([]);
    expect(localAfter.result.sessions).toEqual([]);
    expect(localAfter.result).not.toHaveProperty("sides");
    expect(localAfter.result.cwdSides ?? {}).toEqual({});
    expect((await c.request({ type: "side.list" })).result.sides[1]).toEqual({ id: "wsl:Ubuntu", label: "WSL: Ubuntu", state: "ready", autoStart: true });
    c.ws.close();
  });

  it.skipIf(process.platform === "win32")("a clone on a side streams its progress before the reply and the new folder belongs to that side", async () => {
    const c = await client();
    await c.request({ type: "side.start", side: "wsl:Ubuntu" });
    const seed = join(wslRoot, "clone-seed");
    mkdirSync(seed);
    const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd, stdio: "ignore" });
    git(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "a.txt"), "a");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "one");
    const reqId = "clone-1";
    c.ws.send(JSON.stringify({ type: "project.clone", reqId, side: "wsl:Ubuntu", path: wslRoot, url: seed, name: "cloned", id: "k1" }));
    const reply = await c.waitFor((m) => (m.type === "reply" || m.type === "error") && m.reqId === reqId);
    expect(reply).toMatchObject({ type: "reply", result: { cwd: join(wslRoot, "cloned") } });
    const at = (m: ServerMessage) => c.inbox.indexOf(m);
    const progress = c.inbox.filter((m) => m.type === "project.clone.progress" && m.reqId === reqId);
    expect(progress.length).toBeGreaterThan(0);
    expect(at(progress[0]!)).toBeLessThan(at(reply));
    expect((await c.request({ type: "session.list", side: "wsl:Ubuntu" })).result.projects).toContain(join(wslRoot, "cloned"));
    expect(sides.cwdSide.get(join(wslRoot, "cloned"))).toBe("wsl:Ubuntu");
    expect((await c.request({ type: "session.list" })).result.projects).not.toContain(join(wslRoot, "cloned"));
    // The side daemon is shared with the next tests: the project goes again.
    await c.request({ type: "project.remove", side: "wsl:Ubuntu", cwd: join(wslRoot, "cloned") });
    c.ws.close();
  });

  it.skipIf(process.platform === "win32")("a transfer primitive with side goes to that side (GH-555)", async () => {
    const c = await client();
    await c.request({ type: "side.start", side: "wsl:Ubuntu" });
    const f = join(wslRoot, "chunk.bin");
    expect(await c.request({ type: "fs.writeChunk", side: "wsl:Ubuntu", path: f, offset: 0, data: Buffer.from("hi").toString("base64") })).toMatchObject({ type: "reply", result: { size: 2 } });
    expect(readFileSync(f, "utf8")).toBe("hi");
    // The same path on the local daemon is outside its roots.
    expect(await c.request({ type: "fs.writeChunk", side: "local", path: join(wslRoot, "other.bin"), offset: 0, data: "" })).toMatchObject({ type: "error", code: "path_not_allowed" });
    c.ws.close();
  });

  it.skipIf(process.platform === "win32")("a side project's origin stays on that Side's list without its credentials; the Hub's list keeps its own origins", async () => {
    // A folder of its own: the shared side root stays no git repository for the other tests.
    const repo = join(wslRoot, "origin-repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
    try {
      git("init", "-q", "-b", "main");
      git("remote", "add", "origin", "https://bob:tok3n-value@example.com/acme/repo.git");
      const c = await client();
      await c.request({ type: "side.start", side: "wsl:Ubuntu" });
      await c.request({ type: "project.open", cwd: repo, side: "wsl:Ubuntu" });
      const list = await c.request({ type: "session.list", side: "wsl:Ubuntu" });
      expect(list.result.origins).toEqual({ [repo]: "example.com/acme/repo" });
      expect(JSON.stringify(list)).not.toContain("tok3n-value");
      const local = await c.request({ type: "session.list" });
      expect(local.result.origins ?? {}).toEqual({});
      git("remote", "remove", "origin");
      const without = await c.request({ type: "session.list", side: "wsl:Ubuntu" });
      expect(without).toMatchObject({ type: "reply" });
      expect(without.result.origins ?? {}).toEqual({});
      c.ws.close();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // Routes by the path's form: a real WSL path is POSIX, while this test stands in for it with a native temp dir, which on a Windows host is a Windows path and so (correctly) local.
  // The in-process side needs that same path on the real filesystem, so these cannot run on Windows; they run on Linux and macOS.
  it("a side that cannot start says what to do; the error shows in the side list", async () => {
    const c = await client();
    const r = await c.request({ type: "side.start", side: "wsl:Old" });
    expect(r).toMatchObject({ type: "error", code: "side_failed" });
    expect(r.message).toBe("Node.js v20.1.0 in WSL: Old is too old: 22 or newer is needed. Update it there (e.g. nvm install 22), then retry.");
    const list = await c.request({ type: "side.list" });
    expect(list.result.sides[2]).toMatchObject({ id: "wsl:Old", state: "error", message: r.message });
    expect(await c.request({ type: "fs.list", side: "wsl:Old" })).toMatchObject({ type: "error", code: "side_not_ready" });
    c.ws.close();
  });

  it.skipIf(process.platform === "win32")("a side project's worktrees stay on that Side's list and route their paths to the side", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: wslRoot, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
    git("worktree", "add", "-q", "-b", "feat", join(wslRoot, "wt"));
    const c = await client();
    await c.request({ type: "side.start", side: "wsl:Ubuntu" });
    const list = await c.request({ type: "session.list", side: "wsl:Ubuntu" });
    expect(list.result.worktrees).toEqual({
      [wslRoot]: [
        { path: wslRoot, branch: "main", main: true },
        { path: join(wslRoot, "wt"), branch: "feat", main: false },
      ],
    });
    expect(sides.cwdSide.get(join(wslRoot, "wt"))).toBe("wsl:Ubuntu");
    expect((await c.request({ type: "session.list" })).result.worktrees ?? {}).toEqual({});
    c.ws.close();
  });

  // Routes by the path's form: a real WSL path is POSIX, while this test stands in for it with a native temp dir, which on a Windows host is a Windows path and so (correctly) local.
  // The in-process side needs that same path on the real filesystem, so these cannot run on Windows; they run on Linux and macOS.
  const win32 = process.platform === "win32";
  it.skipIf(win32)("fs.media of a side path: the hub serves the side's bytes at its own /media URL; a local path is served", async () => {
    const big = Buffer.from(Array.from({ length: (1 << 20) + 10 }, (_, i) => i % 251));
    writeFileSync(join(wslRoot, "s.png"), big);
    writeFileSync(join(winRoot, "l.png"), "png");
    const c = await client();
    await c.request({ type: "side.start", side: "wsl:Ubuntu" });
    await c.request({ type: "session.list", side: "wsl:Ubuntu" });
    const r = await c.request({ type: "fs.media", path: join(wslRoot, "s.png") });
    expect(r).toMatchObject({ type: "reply", result: { mime: "image/png", size: 1048586 } });
    expect(r.result.url).toMatch(/^\/media\/[0-9a-f]{32}\/s\.png\?v=/);
    const all = await get(r.result.url);
    expect(all.status).toBe(200);
    expect(all.body.equals(big)).toBe(true);
    expect(all.headers).toMatchObject({ "content-type": "image/png", "x-content-type-options": "nosniff" });
    const rg = await get(r.result.url, { range: "bytes=1048570-1048585" });
    expect(rg.status).toBe(206);
    expect(rg.body.equals(big.subarray(1048570, 1048586))).toBe(true);
    const h = await get(r.result.url, {}, "HEAD");
    expect(h.status).toBe(200);
    expect(h.body.length).toBe(0);
    expect(sideFrames.join("")).toContain('"media.read"');
    const ok = await c.request({ type: "fs.media", path: join(winRoot, "l.png") });
    expect(ok).toMatchObject({ type: "reply", result: { mime: "image/png", size: 3 } });
    c.ws.close();
  });

  it.skipIf(win32)("fs.openExternal of a WSL side path runs explorer.exe in the side with the converted path", async () => {
    writeFileSync(join(wslRoot, "o.txt"), "x");
    sideRun.mockClear();
    const c = await client();
    await c.request({ type: "side.start", side: "wsl:Ubuntu" });
    await c.request({ type: "session.list", side: "wsl:Ubuntu" });
    const file = join(wslRoot, "o.txt");
    expect(await c.request({ type: "fs.openExternal", path: file, cwd: wslRoot, with: "reveal" })).toMatchObject({ type: "reply" });
    expect(sideRun).toHaveBeenCalledWith({ cmd: "explorer.exe", args: ["/select," + (await sideOpen.winPath(file))], ignoreExit: true, show: true });
    expect(await c.request({ type: "fs.openExternal", path: file, cwd: wslRoot, with: "idea" })).toMatchObject({ type: "error", code: "editor_missing" });
    c.ws.close();
  });

  it("session.list local keeps version / delta through the Hub router with sides configured, for absent and explicit local", async () => {
    const c = await client();
    const first = await c.request({ type: "session.list", since: "" });
    expect(first.type).toBe("reply");
    expect(typeof first.result.version).toBe("string");
    expect(first.result.delta).toBeUndefined();
    expect(first.result).not.toHaveProperty("sides");
    expect(first.result).not.toHaveProperty("docker");
    expect(first.result).not.toHaveProperty("ssh");
    const next = await c.request({ type: "session.list", since: first.result.version });
    expect(next.type).toBe("reply");
    expect(next.result).toMatchObject({ delta: true, version: first.result.version });
    expect(Array.isArray(next.result.ids)).toBe(true);
    expect(next.result).not.toHaveProperty("sides");
    const local = await c.request({ type: "session.list", side: "local", since: first.result.version });
    expect(local.type).toBe("reply");
    expect(local.result).toMatchObject({ delta: true, version: first.result.version, ids: next.result.ids });
    expect(local.result).not.toHaveProperty("sides");
    const unknown = await c.request({ type: "session.list", side: "wsl:Nope" });
    expect(unknown).toMatchObject({ type: "error", code: "unknown_side" });
    c.ws.close();
  });

  it("session.list keeps the local project order: a just added project without sessions stays above older projects", { tags: ["regression"] }, async () => {
    const s = createSides({ targets: [], discoverMs: 0, discover: async () => [], spawn: () => scriptedSide(() => ({})) });
    await s.refresh();
    const sent: ServerMessage[] = [];
    const list = { sessions: [{ id: "a", cwd: "/old", lastActivity: 5 }, { id: "b", cwd: "/older", lastActivity: 9 }], projects: ["/new", "/old", "/older"], recentProjects: [] };
    const router = createRouter({ sides: s, send: (m) => sent.push(m), local: async () => {}, localCall: async (m) => ({ type: "reply", reqId: m.reqId, result: list }), isLocalSession: async () => false });
    await router.handle({ type: "session.list", reqId: "r" } as never);
    expect((sent[0] as any).result.projects).toEqual(["/new", "/old", "/older"]);
  });

  it("session.list: an offline saved Side has no cached list; its request is side_not_ready and the Hub's list stays local", async () => {
    const s = createSides({ targets: [], saved: [{ id: "wsl:Ubuntu", start: false }], attached: { read: () => [], write: () => {} }, discoverMs: 0, discover: async () => [], spawn: () => scriptedSide(() => ({})) });
    await s.refresh();
    const sent: ServerMessage[] = [];
    const list = { sessions: [{ id: "local-1", cwd: "/a", lastActivity: 1 }], projects: ["/a"], recentProjects: [] };
    const router = createRouter({ sides: s, send: (m) => sent.push(m), local: async () => {}, localCall: async (m) => ({ type: "reply", reqId: m.reqId, result: list }), isLocalSession: async () => false });
    await router.handle({ type: "session.list", side: "wsl:Ubuntu", reqId: "side" } as never);
    expect(sent[0]).toMatchObject({ type: "error", code: "side_not_ready" });
    await router.handle({ type: "session.list", reqId: "local" } as never);
    const reply = sent.find((m) => m.type === "reply" && m.reqId === "local") as any;
    expect(reply.result.sessions).toEqual([expect.objectContaining({ id: "local-1" })]);
    expect(reply.result).not.toHaveProperty("sides");
  });

  it("session.list: a Side list claims its Session IDs (local-first, contested kept) and learns its cwds", async () => {
    const rows = [{ id: "dup", cwd: "/dup", lastActivity: 3 }, { id: "contested", cwd: "/c", lastActivity: 2 }, { id: "local-1", cwd: "/l", lastActivity: 1 }];
    const s = createSides({ targets: [wslSide("Ubuntu")], posixLocal: true, discoverMs: 0, discover: async () => [], spawn: () => scriptedSide((m) => (m.type === "session.list" ? { sessions: rows, projects: ["/dup"], recentProjects: [] } : {})) });
    await s.refresh();
    await s.start("wsl:Ubuntu");
    s.contest("contested", ["wsl:Ubuntu"]);
    const sent: ServerMessage[] = [];
    const list = { sessions: [{ id: "local-1", cwd: "/l", lastActivity: 1 }], projects: ["/l"], recentProjects: [] };
    const router = createRouter({
      sides: s,
      send: (m) => sent.push(m),
      local: async () => {},
      localCall: async (m) => ({ type: "reply", reqId: m.reqId, result: list }),
      isLocalSession: async (id) => id === "local-1",
    });
    await router.handle({ type: "session.list", reqId: "local" } as never);
    await router.handle({ type: "session.list", side: "wsl:Ubuntu", reqId: "r" } as never);
    const reply = sent.find((m) => (m as { reqId?: string }).reqId === "r" && m.type === "reply") as any;
    expect(reply.result.sessions).toEqual([expect.objectContaining({ id: "dup" })]);
    expect(s.cwdSide.get("/dup")).toBe("wsl:Ubuntu");
    expect(s.sessionSide.get("dup")).toBe("wsl:Ubuntu");
    expect(s.sessionSide.get("contested")).toBeUndefined();
    expect(s.sessionSide.get("local-1")).toBeUndefined();
    expect(s.pathSide("/dup/x")).toBe("wsl:Ubuntu");
    expect(s.pathSide("/l")).toBe("local");
  });

  it("session.list: claiming the sessions of a side list asks the cached local scan, not one transcript lookup per ID", async () => {
    const rows = [{ id: "a", cwd: "/y", lastActivity: 0 }, ...Array.from({ length: 50 }, (_, i) => ({ id: `side-${i}`, cwd: "/y", lastActivity: i + 1 }))];
    const s = createSides({ targets: [wslSide("Ubuntu")], discoverMs: 0, discover: async () => [], spawn: () => scriptedSide((m) => (m.type === "session.list" ? { sessions: rows, projects: ["/y"], recentProjects: [] } : {})) });
    await s.refresh();
    await s.start("wsl:Ubuntu");
    const sent: ServerMessage[] = [];
    const lookups: string[] = [];
    const list = { sessions: [{ id: "a", cwd: "/a", lastActivity: 1000 }], projects: ["/a"], recentProjects: [] };
    const router = createRouter({
      sides: s,
      send: (m) => sent.push(m),
      local: async () => {},
      localCall: async (m) => ({ type: "reply", reqId: m.reqId, result: list }),
      isLocalSession: async (id) => (lookups.push(id), false),
      localSessionIds: async () => new Set(["a"]),
    });
    await router.handle({ type: "session.list", side: "wsl:Ubuntu", reqId: "r" } as never);
    const reply = sent.find((m) => m.type === "reply") as any;
    expect(reply.result.sessions).toHaveLength(50);
    expect(reply.result.sessions.map((x: { id: string }) => x.id)).not.toContain("a");
    expect(lookups).toEqual([]);
    expect(s.sessionSide.get("side-0")).toBe("wsl:Ubuntu");
    expect(s.sessionSide.get("a")).toBeUndefined();
  });

  it("session.list: claims its rows with bounded concurrency (8) while preserving row order", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ id: `par-${i}`, cwd: "/y", lastActivity: i }));
    const s = createSides({ targets: [wslSide("Ubuntu")], posixLocal: true, discoverMs: 0, discover: async () => [], spawn: () => scriptedSide((m) => (m.type === "session.list" ? { sessions: rows, projects: ["/y"], recentProjects: [] } : {})) });
    await s.refresh();
    await s.start("wsl:Ubuntu");
    const sent: ServerMessage[] = [];
    let active = 0;
    let maxActive = 0;
    const router = createRouter({
      sides: s,
      send: (m) => sent.push(m),
      local: async () => {},
      localCall: async (m) => ({ type: "reply", reqId: m.reqId, result: {} }),
      isLocalSession: async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 2));
        active--;
        return false;
      },
    });
    await router.handle({ type: "session.list", side: "wsl:Ubuntu", reqId: "r" } as never);
    const reply = sent.find((m) => m.type === "reply") as any;
    expect(reply.result.sessions.map((x: { id: string }) => x.id)).toEqual(rows.map((r) => r.id));
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(8);
    expect(s.sessionSide.get("par-19")).toBe("wsl:Ubuntu");
  });

  it("session.list is isolated per target: local keeps its order and no Side is queried; side returns only that Side", async () => {
    const frames: Record<string, { type: string; side?: string }[]> = { "wsl:Ubuntu": [], "wsl:Debian": [] };
    const spawn = (id: string) =>
      scriptedSide((m) => {
        frames[id]!.push(m as never);
        if (m.type !== "session.list") return {};
        return id === "wsl:Ubuntu"
          ? { sessions: [{ id: "u-1", cwd: "/u", lastActivity: 100 }], projects: ["/ux", "/u"], recentProjects: [] }
          : { sessions: [{ id: "d-1", cwd: "/d", lastActivity: 200 }], projects: ["/d"], recentProjects: [] };
      });
    const s = createSides({ targets: [wslSide("Ubuntu"), wslSide("Debian")], discoverMs: 0, discover: async () => [], spawn });
    await s.refresh();
    await s.start("wsl:Ubuntu");
    await s.start("wsl:Debian");
    const sent: ServerMessage[] = [];
    let localCalls = 0;
    const list = { sessions: [{ id: "a", cwd: "/a", lastActivity: 1000 }], projects: ["/new", "/a"], recentProjects: [] };
    const router = createRouter({ sides: s, send: (m) => sent.push(m), local: async () => {}, localCall: async (m) => (localCalls++, { type: "reply", reqId: m.reqId, result: list }), isLocalSession: async () => false });
    await router.handle({ type: "session.list", reqId: "local" } as never);
    const localReply = sent.find((m) => (m as { reqId?: string }).reqId === "local") as any;
    expect(localReply.result.projects).toEqual(["/new", "/a"]);
    expect(localReply.result.sessions.map((x: { id: string }) => x.id)).toEqual(["a"]);
    expect(localReply.result).not.toHaveProperty("sides");
    expect(frames["wsl:Ubuntu"]).toEqual([]);
    expect(frames["wsl:Debian"]).toEqual([]);

    await router.handle({ type: "session.list", side: "wsl:Ubuntu", reqId: "u" } as never);
    const sideReply = sent.find((m) => (m as { reqId?: string }).reqId === "u") as any;
    // The Side's own order stays; its projects/sessions are not merged into the Hub's list and the other Side is not asked.
    expect(sideReply.result.projects).toEqual(["/ux", "/u"]);
    expect(sideReply.result.sessions.map((x: { id: string }) => x.id)).toEqual(["u-1"]);
    expect(frames["wsl:Ubuntu"].filter((f) => f.type === "session.list")).toHaveLength(1);
    expect(frames["wsl:Ubuntu"][0]).not.toHaveProperty("side");
    expect(frames["wsl:Debian"]).toEqual([]);
    expect(localCalls).toBe(1);

    // An unknown Side is refused rather than answered with the Hub's list.
    await router.handle({ type: "session.list", side: "wsl:Nope", reqId: "x" } as never);
    expect(sent.find((m) => (m as { reqId?: string }).reqId === "x")).toMatchObject({ type: "error", code: "unknown_side" });
  });

  it("fs.openExternal: custom on a WSL side is side_unsupported for a Host-local browser; a Remote browser is not_local; nothing is forwarded", async () => {
    const s = createSides({ targets: [wslSide("Ubuntu")], discoverMs: 0, discover: async () => [], spawn: () => scriptedSide(() => ({})) });
    await s.refresh();
    const run = async (trust: boolean) => {
      const sent: ServerMessage[] = [];
      const router = createRouter({ sides: s, machineTrust: trust, send: (m) => sent.push(m), local: async () => {}, localCall: async (m) => ({ type: "reply", reqId: m.reqId, result: {} }), isLocalSession: async () => false });
      await router.handle({ type: "fs.openExternal", path: "/p/a", cwd: "/p", with: "custom", side: "wsl:Ubuntu", reqId: "r" } as never);
      return sent[0] as any;
    };
    expect(await run(true)).toMatchObject({ type: "error", code: "side_unsupported" });
    expect(await run(false)).toMatchObject({ type: "error", code: "not_local" });
  });

  // Hub-local data (Claude account, Jira token, launcher, updates) must never reach a Side machine, whatever routing field the message carries.
  const hubTypes = Object.entries(ROUTES).filter(([, r]) => r.by === "hub").map(([t]) => t);
  it.each(hubTypes)("a Hub-only type is answered by the Hub and never forwarded to a Side: %s", async (type) => {
    const frames: { type: string; reqId: string }[] = [];
    const s = createSides({ targets: [wslSide("Ubuntu")], discoverMs: 0, discover: async () => [], spawn: () => scriptedSide((m) => (frames.push(m as never), {})) });
    await s.refresh();
    await s.start("wsl:Ubuntu");
    s.sessionSide.set("side-session", "wsl:Ubuntu");
    s.terminalSide.set("side-terminal", "wsl:Ubuntu");
    s.claimCwd("wsl:Ubuntu", "/side/project");
    const sent: ServerMessage[] = [];
    const local: unknown[] = [];
    const router = createRouter({ sides: s, send: (m) => sent.push(m), local: async (m) => void local.push(m), localCall: async (m) => ({ type: "reply", reqId: m.reqId, result: { settings: DEFAULTS } }), isLocalSession: async () => false });
    // The router's own handlers refuse an unknown side (nothing starts, no ssh config is touched).
    const side = type.startsWith("side.") ? "nope" : "wsl:Ubuntu";
    await router.handle({ type, reqId: "browser", side, sessionId: "side-session", cwd: "/side/project", path: "/side/project/a", terminalId: "side-terminal" } as never);
    expect(frames.filter((f) => f.reqId === "browser")).toEqual([]);
    expect(local.length + sent.filter((m) => "reqId" in m && m.reqId === "browser").length).toBeGreaterThan(0);
  });

  it("fs.openExternal: a WSL side is forwarded only for a Host-local browser; a Docker side is side_unsupported; a Remote browser is not_local", async () => {
    const frames: { type: string }[] = [];
    const s = createSides({ targets: [wslSide("Ubuntu")], discoverMs: 0, discover: async () => [dockerSide("dev")], spawn: () => scriptedSide((m) => (frames.push(m), {})) });
    await s.refresh();
    await s.start("wsl:Ubuntu");
    const run = async (id: string, trust = true) => {
      const sent: ServerMessage[] = [];
      const router = createRouter({ sides: s, machineTrust: trust, send: (m) => sent.push(m), local: async () => {}, localCall: async (m) => ({ type: "reply", reqId: m.reqId, result: {} }), isLocalSession: async () => false });
      await router.handle({ type: "fs.openExternal", path: "/p/a", cwd: "/p", with: "reveal", side: id, reqId: "r" } as never);
      return sent.find((m) => "reqId" in m && m.reqId === "r") as any;
    };
    expect(await run("docker:dev")).toMatchObject({ code: "side_unsupported" });
    expect(frames.filter((f) => f.type === "fs.openExternal")).toEqual([]);
    await run("wsl:Ubuntu");
    expect(frames.filter((f) => f.type === "fs.openExternal")).toHaveLength(1);
    expect(await run("wsl:Ubuntu", false)).toMatchObject({ code: "not_local" });
    expect(frames.filter((f) => f.type === "fs.openExternal")).toHaveLength(1);
  });

  it.skipIf(win32)("fs.htmlPreview of a side file: the hub serves the page and its files by request path, each read from the side with the side's rules (GH-1020)", async () => {
    const proj = join(wslRoot, "html1020");
    mkdirSync(join(proj, "site", "css"), { recursive: true });
    mkdirSync(join(proj, "img"), { recursive: true });
    const out = dir("out1020-");
    writeFileSync(join(out, "o.css"), "SECRET");
    writeFileSync(join(proj, "site", "index.html"), "<!doctype html><p>side</p>");
    writeFileSync(join(proj, "site", "css", "a.css"), "a{x:1}");
    writeFileSync(join(proj, "img", "x.png"), "png-bytes");
    symlinkSync(join(out, "o.css"), join(proj, "site", "css", "link.css"));
    const c = await client();
    await c.request({ type: "side.start", side: "wsl:Ubuntu" });
    await c.request({ type: "session.list", side: "wsl:Ubuntu" });
    const r = await c.request({ type: "fs.htmlPreview", path: join(proj, "site", "index.html"), cwd: proj });
    expect(r, JSON.stringify(r)).toMatchObject({ type: "reply" });
    expect(r.result.url).toMatch(/^\/artifact\/[0-9a-f]{32}\/site\/index\.html\?v=\d/);
    expect(r.result).not.toHaveProperty("assets");
    expect(r.result).not.toHaveProperty("outside");
    const base = r.result.url.split("/site/index.html")[0];
    const g = await get(r.result.url, { "sec-fetch-dest": "iframe" });
    expect(g.status).toBe(200);
    expect(g.body.toString()).toContain("<p>side</p>");
    expect(String(g.headers["content-security-policy"])).toContain(`http://127.0.0.1:${port}${base}/`);
    const sub = (rest: string) => get(`${base}/${rest}`, { "sec-fetch-dest": "style", "sec-fetch-site": "cross-site" });
    const css = await sub("site/css/a.css");
    expect(css.status).toBe(200);
    expect(String(css.headers["content-type"])).toContain("text/css");
    expect(css.body.toString()).toBe("a{x:1}");
    expect((await sub("img/x.png")).body.toString()).toBe("png-bytes"); // ../img/x.png from the page
    expect((await sub("site/css/link.css")).status).toBe(404); // a link to outside the project
    expect((await sub("site/css/none.css")).status).toBe(404);
    expect(sideFrames.some((f) => f.includes('"preview.read"'))).toBe(true);
    c.ws.close();
  });

  it.skipIf(win32)("preview.read from a browser is refused: only the hub reads a side's preview (GH-336)", async () => {
    const c = await client();
    expect(await c.request({ type: "preview.read", nonce: "0".repeat(32), key: "a.html", offset: 0, length: 0 })).toMatchObject({ type: "error", code: "bad_request" });
    c.ws.close();
  });

  it.skipIf(win32)("fs.media of a side path keeps the side's rules: a symlink out of its roots path_not_allowed, .txt unsupported_type, missing not_found", async () => {
    const outside = join(dir("outside-"), "o.png");
    writeFileSync(outside, "png");
    symlinkSync(outside, join(wslRoot, "out.png"));
    writeFileSync(join(wslRoot, "n.txt"), "x");
    const c = await client();
    await c.request({ type: "side.start", side: "wsl:Ubuntu" });
    await c.request({ type: "session.list", side: "wsl:Ubuntu" });
    expect(await c.request({ type: "fs.media", path: join(wslRoot, "out.png") })).toMatchObject({ type: "error", code: "path_not_allowed" });
    expect(await c.request({ type: "fs.media", path: join(wslRoot, "sub", "..", "..", "x.png") })).toMatchObject({ type: "error" });
    expect(await c.request({ type: "fs.media", path: join(wslRoot, "n.txt") })).toMatchObject({ type: "error", code: "unsupported_type" });
    expect(await c.request({ type: "fs.media", path: join(wslRoot, "none.png") })).toMatchObject({ type: "error", code: "not_found" });
    c.ws.close();
  });

  it.skipIf(win32)("fs.media with cwd and hash of a side project is read in the side", async () => {
    const repo = join(wslRoot, "gitimg");
    mkdirSync(repo, { recursive: true });
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q");
    const committed = Buffer.from(Array.from({ length: 200 }, (_, i) => (i * 5) % 256));
    writeFileSync(join(repo, "p.png"), committed);
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    const hash = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "p.png"), "changed");
    const c = await client();
    await c.request({ type: "side.start", side: "wsl:Ubuntu" });
    await c.request({ type: "session.list", side: "wsl:Ubuntu" });
    const r = await c.request({ type: "fs.media", cwd: repo, hash, path: "p.png" });
    expect(r).toMatchObject({ type: "reply", result: { size: 200, mtime: 0 } });
    expect((await get(r.result.url)).body.equals(committed)).toBe(true);
    expect(await c.request({ type: "fs.media", cwd: repo, hash, path: "missing.png" })).toMatchObject({ type: "error", code: "not_found" });
    // `exact` reaches the side: a folder inside the repository is not its top.
    mkdirSync(join(repo, "inner"), { recursive: true });
    expect(await c.request({ type: "fs.media", cwd: join(repo, "inner"), hash, path: "p.png", exact: true })).toMatchObject({ type: "error", code: "not_git" });
    c.ws.close();
  });

  it.skipIf(win32)("a side nonce dies with the browser connection", async () => {
    writeFileSync(join(wslRoot, "d.png"), "png");
    const c = await client();
    await c.request({ type: "side.start", side: "wsl:Ubuntu" });
    await c.request({ type: "session.list", side: "wsl:Ubuntu" });
    const { url } = (await c.request({ type: "fs.media", path: join(wslRoot, "d.png") })).result;
    expect((await get(url)).status).toBe(200);
    c.ws.close();
    await vi.waitFor(async () => expect((await get(url)).status).toBe(404));
  });
});

describe.skipIf(process.platform === "win32")("side media failures", () => {
  /** An own hub and side (the shared ones keep running): `tamper` edits the side's stdout text; `muteAfterPieces` stops the side reading after that many data pieces; `die` ends it as a crash would. */
  async function isolated(tamper: (line: string) => string = (l) => l, timeoutMs?: number, muteAfterPieces?: number) {
    let die = () => {};
    const own = createSides({
      targets: [wslSide("Ubuntu")],
      posixLocal: true,
      spawn: () => {
        const p = inProcessSide();
        const out = new PassThrough();
        let rest = "";
        let pieces = 0;
        p.stdout.on("data", (d) => {
          const lines = (rest + String(d)).split("\n");
          rest = lines.pop()!;
          for (const l of lines) {
            out.write(tamper(l) + "\n");
            // The side stops reading after this many data pieces: the next one is never answered.
            if (/"data":"[A-Za-z0-9+/=]+"/.test(l) && ++pieces === muteAfterPieces) (p.stdin as unknown as { pause(): void }).pause();
          }
        });
        const exits: ((code: number | null) => void)[] = [];
        die = () => ((p.stdin as unknown as { pause(): void }).pause(), exits.forEach((l) => l(1)));
        return { ...p, stdout: out, on: (e, l) => (exits.push(l), p.on(e, l)) };
      },
    });
    const h = createDaemon({ webRoot, token, roots: [winRoot], projects: createProjects(), sides: own, sideCallTimeoutMs: timeoutMs });
    await new Promise<void>((r) => h.listen(0, "127.0.0.1", r));
    const p = (h.address() as AddressInfo).port;
    const c = await client(p);
    await c.request({ type: "side.start", side: "wsl:Ubuntu" });
    await c.request({ type: "session.list", side: "wsl:Ubuntu" });
    const getRaw = (url: string, headers: Record<string, string> = {}, onData?: () => void) =>
      new Promise<{ status: number; body: Buffer; complete: boolean }>((resolve) => {
        const chunks: Buffer[] = [];
        let status = 0;
        let complete = false;
        const done = () => resolve({ status, body: Buffer.concat(chunks), complete });
        const req = httpRequest({ host: "127.0.0.1", port: p, path: url, headers }, (res) => {
          status = res.statusCode!;
          res.on("data", (d) => (chunks.push(d), onData?.()));
          // `complete` is true only when the whole body (content-length) arrived.
          res.on("close", () => ((complete = res.complete), done()));
          res.on("error", () => {});
        });
        req.on("error", done);
        req.end();
      });
    const media = async (name: string, size: number) => {
      const f = join(wslRoot, name);
      const bytes = Buffer.from(Array.from({ length: size }, (_, i) => i % 249));
      writeFileSync(f, bytes);
      return { bytes, reply: await c.request({ type: "fs.media", path: f }) };
    };
    return { media, getRaw, die: () => die(), close: () => (c.ws.close(), h.close(), own.close()) };
  }

  it("a side that exits while a GET is streaming ends the response", async () => {
    // The side reads one piece, then stops answering; the next piece request is pending when it exits.
    const t = await isolated(undefined, undefined, 1);
    const { bytes, reply } = await t.media("k.png", 4 << 20);
    setTimeout(() => t.die(), 200);
    const r = await t.getRaw(reply.result.url);
    expect(r.complete).toBe(false);
    expect(r.body.length).toBeLessThan(bytes.length);
    t.close();
  }, 10_000);

  it("a side that stays up but never answers ends the response after the timeout", async () => {
    const t = await isolated(undefined, 200, 1);
    const { reply } = await t.media("h.png", 3 << 20);
    const r = await t.getRaw(reply.result.url);
    expect(r.complete).toBe(false);
    t.close();
  }, 10_000);

  it("a piece shorter or longer than asked cuts the response", async () => {
    for (const edit of [(d: string) => d.slice(0, -4), (d: string) => "AAAA" + d]) {
      let tamper = false;
      const t = await isolated((l) => (tamper ? l.replace(/"data":"([A-Za-z0-9+/=]+)"/, (_m, d) => `"data":"${edit(d)}"`) : l));
      const { bytes, reply } = await t.media("p.png", 3 << 20);
      tamper = true;
      const r = await t.getRaw(reply.result.url);
      expect(r.complete).toBe(false);
      expect(r.body.length).toBeLessThan(bytes.length + 1);
      t.close();
    }
  }, 10_000);

  it("the hub takes the type from the extension, not from the side's reply", async () => {
    const t = await isolated((l) => l.replace(/"mime":"image\/png"/g, '"mime":"text/html"'));
    const { reply } = await t.media("m.png", 10);
    expect(reply.result.mime).toBe("image/png");
    expect((await t.getRaw(reply.result.url)).status).toBe(200);
    t.close();
  });

  it("a side file with an unusable Range gets the whole file, an unsatisfiable one 416", async () => {
    const t = await isolated();
    const { bytes, reply } = await t.media("r.png", 1000);
    for (const range of ["bytes=abc", "bytes=5-2", "bytes=0-1,5-6", "items=0-1"]) {
      const r = await t.getRaw(reply.result.url, { range });
      expect(r.status, range).toBe(200);
      expect(r.body.equals(bytes), range).toBe(true);
    }
    for (const range of ["bytes=1000-", "bytes=99999999-", "bytes=-0"]) expect((await t.getRaw(reply.result.url, { range })).status, range).toBe(416);
    t.close();
  });
});

describe("docker state freshness", () => {
  it("a change of the Docker state alone (down, empty, ok) sends a change, so an open dialog updates its hint", async () => {
    let engine: "ok" | "down" | "empty" | undefined;
    let known: typeof engine;
    // main.ts keeps the state it found inside discover.
    const hub = createSides({ targets: [], discoverMs: 0, spawn: () => Promise.reject(new Error("unused")), dockerState: () => known, discover: async () => ((known = engine), []) });
    let changes = 0;
    hub.onChange(() => changes++);
    for (const s of ["down", "empty", "ok", "down"] as const) {
      engine = s;
      const before = changes;
      await hub.refresh();
      expect(changes, s).toBe(before + 1);
      expect(hub.docker()).toBe(s);
    }
    // The same state again: nothing to announce.
    const same = changes;
    await hub.refresh();
    expect(changes).toBe(same);
  });
});

const dockRoot = dir("dock-");
const dockSession = "6e2f3a4b-5c6d-4e7f-8091-92b3c4d5e6f7";

// These route by POSIX paths (the side's roots are POSIX): they run where the daemon runs, on Linux and macOS.
describe.skipIf(process.platform === "win32")("docker sides", () => {
  const localRoot = dir("dock-host-");
  let dockSaved: SavedSide[] = [];
  let containers = ["dev", "stopped"];
  let dockerState: "ok" | "down" | "empty" | undefined = "ok";
  let sideDaemon: ReturnType<typeof createDaemon>;
  const dsides = createSides({
    targets: [],
    localLabel: "Linux",
    posixLocal: true,
    restartMs: [],
    discoverMs: 0,
    discover: async () => containers.map(dockerSide),
    dockerState: () => dockerState,
    spawn: async (id) => (id === "docker:dev" ? inProcessSide(dockRoot, dockSession, (d) => (sideDaemon = d)) : Promise.reject(new Error("Docker: stopped is not running. Start it (docker start stopped), then retry."))),
    save: (x) => (dockSaved = x),
  });
  const dhub = createDaemon({ webRoot, token, roots: [localRoot], projects: createProjects(), appSettings: createSettings(), sides: dsides });
  const ready = new Promise<void>((r) => dhub.listen(0, "127.0.0.1", r));
  const dport = async () => (await ready, (dhub.address() as AddressInfo).port);
  afterAll(() => void (dhub.close(), dsides.close()));

  it("lists only configured sides; discovered but unconfigured containers stay hidden; local is Linux", async () => {
    const c = await client(await dport());
    await dsides.refresh();
    const list = await c.request({ type: "side.list" });
    expect(list.result.sides).toEqual([{ id: "local", label: "Linux", state: "ready", hostname: hostname() }]);
    // Saving configures a discovered container: it joins the list as off until started.
    expect(dsides.prefs("docker:dev", { start: true })).toBe(true);
    expect((await c.request({ type: "side.list" })).result.sides).toEqual([
      { id: "local", label: "Linux", state: "ready", hostname: hostname() },
      { id: "docker:dev", label: "Docker: dev", state: "off", autoStart: true },
    ]);
    c.ws.close();
  });

  it("session.list carries no Hub-wide discovery fields (sides, docker, ssh)", async () => {
    const c = await client(await dport());
    for (const s of ["ok", "down", "empty", undefined] as const) {
      dockerState = s;
      const r = await c.request({ type: "session.list" });
      expect(r.type).toBe("reply");
      for (const k of ["sides", "docker", "ssh"]) expect(k in r.result, `${k} at dockerState=${s}`).toBe(false);
    }
    dockerState = "ok";
    c.ws.close();
  });

  it("a container that cannot start shows its next step", async () => {
    const c = await client(await dport());
    const r = await c.request({ type: "side.start", side: "docker:stopped" });
    expect(r).toMatchObject({ type: "error", code: "side_failed", message: "Docker: stopped is not running. Start it (docker start stopped), then retry." });
    const list = await c.request({ type: "side.list" });
    expect(list.result.sides.find((s: { id: string }) => s.id === "docker:stopped")).toEqual({ id: "docker:stopped", label: "Docker: stopped", state: "error", message: r.message });
    c.ws.close();
  });

  it("a host project and a container project each route to their own side on a POSIX hub", { tags: ["regression"] }, async () => {
    const c = await client(await dport());
    expect(await c.request({ type: "side.start", side: "docker:dev" })).toMatchObject({ type: "reply" });
    await c.request({ type: "project.open", cwd: localRoot, side: "local" });
    await c.request({ type: "session.list", side: "docker:dev" });
    expect(dsides.pathSide(localRoot)).toBe("local");
    expect(dsides.pathSide(join(dockRoot, "x"))).toBe("docker:dev");
    c.ws.close();
  });

  it("a gone container leaves the list unless it failed; an unconfigured new one stays hidden", async () => {
    const c = await client(await dport());
    containers = ["dev", "new"];
    await dsides.refresh();
    const ids = (r: any) => r.result.sides.map((s: { id: string; state: string }) => `${s.id}:${s.state}`);
    expect(ids(await c.request({ type: "side.list" }))).toEqual(["local:ready", "docker:dev:ready", "docker:stopped:error"]);
    containers = ["dev"];
    await dsides.refresh();
    expect(ids(await c.request({ type: "side.list" }))).toEqual(["local:ready", "docker:dev:ready", "docker:stopped:error"]);
    c.ws.close();
  });

});

describe("docker side discovery", () => {
  it("a saved container side starts when discovery lists it", async () => {
    let s2: SavedSide[] = [];
    const spawn = vi.fn(async () => inProcessSide(dockRoot, dockSession));
    const s = createSides({ targets: [], saved: [{ id: "docker:dev" }, { id: "wsl:Gone" }], discoverMs: 0, discover: async () => [dockerSide("dev")], spawn, save: (x) => (s2 = x) });
    expect(s.list().find((x) => x.id === "docker:dev")).toMatchObject({ missing: true });
    expect(spawn).not.toHaveBeenCalled();
    await s.refresh();
    await expect.poll(() => s.list().find((x) => x.id === "docker:dev")?.state).toBe("ready");
    expect(s2.map((x) => x.id)).toEqual(expect.arrayContaining(["docker:dev", "wsl:Gone"]));
    await s.refresh();
    expect(spawn).toHaveBeenCalledTimes(1);
    s.close();
  });

});

describe("a side's running frames (GH-523)", () => {
  it("drive anyRunning and onRunning; its exit clears it", async () => {
    const stdout = new PassThrough();
    const exit = new EventEmitter();
    stdout.write(JSON.stringify({ ready: true, schema: [2, 2], version: "1.0.0" }) + "\n");
    const proc: SideProcess = { stdin: new PassThrough(), stdout, stderr: new PassThrough(), kill: () => {}, on: (e, l) => exit.on(e, l) };
    const s = createSides({ targets: [wslSide("Ubuntu")], restartMs: [], spawn: async () => proc });
    const heard = vi.fn();
    s.onRunning(heard);
    await s.start("wsl:Ubuntu");
    expect(s.anyRunning()).toBe(false);
    stdout.write('{"running":true}\n');
    await vi.waitFor(() => expect(s.anyRunning()).toBe(true));
    expect(heard).toHaveBeenCalledTimes(1);
    stdout.write('{"running":true}\n');
    exit.emit("exit", 1);
    expect(s.anyRunning()).toBe(false);
    s.close();
  });
});

describe("a side that crashes while starting (GH-263; a ready side that drops is reconnecting)", { tags: ["regression"] }, () => {
  /** A side that writes `stderrText` and exits with `code` once `die()` is called. */
  function dyingSide(stderrText: string | string[], code: number) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const exit = new EventEmitter();
    const proc: SideProcess = { stdin: new PassThrough(), stdout, stderr, kill: () => {}, on: (e, l) => exit.on(e, l) };
    return { proc, die: () => ([stderrText].flat().forEach((c) => stderr.write(c)), setTimeout(() => exit.emit("exit", code), 10)) };
  }

  /** Runs a ready side that dies with `stderrText`; resolves with the side's message. */
  async function messageAfter(stderrText: string | string[], code = 1) {
    const side = dyingSide(stderrText, code);
    const s = createSides({ targets: [wslSide("Ubuntu")], restartMs: [], spawn: async () => side.proc });
    const started = s.start("wsl:Ubuntu").catch(() => {});
    side.die();
    await started;
    const message = s.list().find((x) => x.id === "wsl:Ubuntu")?.message;
    s.close();
    return message;
  }

  it("a crash names the error, not the stack frames or Node's trailer (real Node output order)", async () => {
    const stderr = [
      "bash: cannot set terminal process group (1): x",
      "no job control in this shell",
      "agent-deck daemon: uncaughtException: TypeError: ws.ping is not a function",
      "    at Timeout._onTimeout (file:///home/u/cli.js:6726:12)",
      "    at listOnTimeout (node:internal/timers:585:17)",
      "agent-deck daemon: exit, code 1",
      "file:///home/u/cli.js:6726",
      "TypeError: ws.ping is not a function",
      "    at Timeout._onTimeout (file:///home/u/cli.js:6726:12)",
      "    at process.processTimers (node:internal/timers:521:7)",
      "",
      "Node.js v22.0.0",
      "",
    ].join("\n");
    expect(await messageAfter(stderr)).toBe("WSL: Ubuntu could not start (exit code 1): TypeError: ws.ping is not a function.");
  });

  it("a crash line followed by more than 2000 characters of stack frames still names the error", async () => {
    const frames = Array.from({ length: 60 }, (_, i) => `    at frame${i} (file:///home/u/cli.js:${i}:1)`).join("\n");
    expect(frames.length).toBeGreaterThan(2000);
    const stderr = ["agent-deck daemon: uncaughtException: TypeError: ws.ping is not a function", frames, "agent-deck daemon: exit, code 1", "", "Node.js v22.0.0", ""].join("\n");
    expect(await messageAfter(stderr)).toBe("WSL: Ubuntu could not start (exit code 1): TypeError: ws.ping is not a function.");
  });

  it("a crash line split across stderr chunks is found, and the latest one wins", async () => {
    const frames = "    at x (file:///home/u/cli.js:1:1)\n".repeat(80);
    const message = await messageAfter(["agent-deck daemon: unhandledRejection: first\n", "agent-deck daemon: uncaughtExc", "eption: TypeError: split in two\n", frames]);
    expect(message).toBe("WSL: Ubuntu could not start (exit code 1): TypeError: split in two.");
  });

  it("without a daemon crash line the last three non-blank lines are named, minus shell noise and the Node trailer", async () => {
    const message = await messageAfter(["bash: cannot set terminal process group (1): x", "no job control in this shell", "a", "b", "", "c", "d", "", "Node.js v22.0.0", ""].join("\n"));
    expect(message).toBe("WSL: Ubuntu could not start (exit code 1): b c d.");
  });

  it("the tail is capped at 300 characters", async () => {
    const message = (await messageAfter("x".repeat(1000)))!;
    expect(message).toBe(`WSL: Ubuntu could not start (exit code 1): ${"x".repeat(300)}.`);
  });

  it("a non-zero exit with no stderr keeps the short message", async () => {
    const side = dyingSide("", 1);
    const s = createSides({ targets: [wslSide("Ubuntu")], restartMs: [], spawn: async () => side.proc });
    const started = s.start("wsl:Ubuntu").catch(() => {});
    side.die();
    await started;
    expect(s.list().find((x) => x.id === "wsl:Ubuntu")?.message).toBe("WSL: Ubuntu could not start (exit code 1).");
    s.close();
  });
});

/** A side that speaks the frame protocol by hand: `answer` returns the result of each request. */
function scriptedSide(answer: (m: { type: string }) => unknown): SideProcess {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const exit = new EventEmitter();
  let buf = "";
  stdin.on("data", (d) => {
    buf += d;
    const parts = buf.split("\n");
    buf = parts.pop()!;
    for (const line of parts) {
      const f = JSON.parse(line) as { c: number; m?: { type: string; reqId: string } };
      if (f.m) stdout.write(JSON.stringify({ c: f.c, m: { type: "reply", reqId: f.m.reqId, result: answer(f.m) } }) + "\n");
    }
  });
  stdout.write(JSON.stringify({ ready: true, schema: [2, 2], version: "1.0.0" }) + "\n");
  return { stdin, stdout, stderr: new PassThrough(), kill: () => {}, on: (e, l) => exit.on(e, l) };
}

describe("local cwds on a POSIX hub", () => {
  const hostCwd = "/work/host";
  const list = (cwd: string) => ({ sessions: [{ id: "s1", cwd, lastActivity: 1 }], projects: [cwd], recentProjects: [] });
  async function setup(answer: (m: { type: string }) => unknown, local: (m: unknown) => Promise<void> = async () => {}) {
    const s = createSides({ targets: [], localLabel: "Linux", posixLocal: true, discoverMs: 0, discover: async () => [dockerSide("dev")], spawn: () => scriptedSide(answer) });
    await s.refresh();
    await s.start("docker:dev");
    const sent: ServerMessage[] = [];
    const router = createRouter({
      sides: s,
      send: (m) => sent.push(m),
      local,
      localCall: async (msg) => ({ type: "reply", reqId: msg.reqId, result: msg.type === "session.list" ? list(hostCwd) : {} }),
      isLocalSession: async (id) => id === "s1",
    });
    const request = async (msg: object) => {
      const before = sent.length;
      await router.handle({ ...msg, reqId: "r" + before } as never);
      return sent.slice(before).find((m) => m.type === "reply" || m.type === "error") as any;
    };
    return { s, router, request };
  }

  it("a side whose session.list claims a local cwd or a local Session ID leaves both out", async () => {
    const { s, router, request } = await setup((m) => (m.type === "session.list" ? list(hostCwd) : {}));
    // The Hub's own list marks hostCwd local first (GH-320); then the Side's list cannot claim it or the local Session ID.
    const local = await request({ type: "session.list" });
    expect(local.result.projects).toEqual([hostCwd]);
    const r = await request({ type: "session.list", side: "docker:dev" });
    expect(s.cwdSide.get(hostCwd)).toBe("local");
    expect(r.result.sessions).toEqual([]);
    expect(s.sessionSide.get("s1")).toBeUndefined();
    expect(s.pathSide(hostCwd)).toBe("local");
    expect(s.pathSide(hostCwd + "/sub")).toBe("local");
    router.close();
    s.close();
  });

  it("closing the router settles a pending side call at once (not after the piece timeout)", async () => {
    const s = createSides({ targets: [], localLabel: "Linux", posixLocal: true, discoverMs: 0, discover: async () => [dockerSide("dev")], spawn: () => {
      // A side that is ready and never answers.
      const stdout = new PassThrough();
      stdout.write(JSON.stringify({ ready: true, schema: [2, 2], version: "1.0.0" }) + "\n");
      return { stdin: new PassThrough(), stdout, stderr: new PassThrough(), kill: () => {}, on: () => {} } as unknown as SideProcess;
    } });
    await s.refresh();
    await s.start("docker:dev");
    const sent: ServerMessage[] = [];
    let answered: ServerMessage | undefined;
    const router = createRouter({
      sides: s,
      send: (m) => sent.push(m),
      local: async () => {},
      localCall: async (msg) => ({ type: "reply", reqId: msg.reqId, result: {} }),
      isLocalSession: async () => false,
      media: async (_id, _msg, call) => (answered = await call({ type: "media.read", reqId: "", path: "/x/a.png", offset: 0, length: 0 } as never)),
    });
    await router.handle({ type: "side.start", reqId: "s1", side: "docker:dev" } as never);
    const done = router.handle({ type: "fs.media", reqId: "m1", path: "/x/a.png", side: "docker:dev" } as never);
    await new Promise((r) => setTimeout(r, 50));
    expect(answered).toBeUndefined();
    router.close();
    await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error("call still pending")), 2000))]);
    expect(answered).toMatchObject({ type: "error", code: "side_not_ready" });
    s.close();
  });

  it("a spawn failure names the side", async () => {
    const s = createSides({ targets: [dockerSide("gone")], localLabel: "Linux", posixLocal: true, spawn: () => Promise.reject(new Error("docker exited")) });
    await expect(s.start("docker:gone")).rejects.toThrow("Docker: gone: docker exited");
    expect(s.list().find((x) => x.id === "docker:gone")?.message).toBe("Docker: gone: docker exited");
    const named = createSides({ targets: [dockerSide("gone")], spawn: () => Promise.reject(new Error("Docker: gone is not running.")) });
    await expect(named.start("docker:gone")).rejects.toThrow(/^Docker: gone is not running\.$/);
    s.close();
    named.close();
  });
});

describe("git frames", () => {
  /** A side that answers git frames only (stdio, no daemon). */
  const gitSide = (git?: (o: never) => Promise<{ stdout: Buffer; stderr: string }>) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const exit = new EventEmitter();
    runSide({ ready: { schema: [2, 2], version: "1.0.0" },  input: stdin, output: stdout, accept: () => {}, ...(git && { git: git as never }) });
    return { proc: { stdin, stdout, stderr: new PassThrough(), kill: () => exit.emit("exit", 0), on: (e: "exit", l: (c: number | null) => void) => exit.on(e, l) } satisfies SideProcess, exit };
  };

  it("the side's own GIT_* environment never reaches git, only what the hub sent", async () => {
    vi.stubEnv("GIT_DIR", "/elsewhere/.git");
    vi.stubEnv("GIT_WORK_TREE", "/elsewhere");
    try {
      const input = new PassThrough();
      const output = new PassThrough();
      const git = vi.fn(async () => ({ stdout: Buffer.from(""), stderr: "" }));
      runSide({ input, output, accept: () => {}, git });
      input.write(JSON.stringify({ g: 1, git: { cwd: "/r", args: ["status"], env: { GIT_TERMINAL_PROMPT: "0" } } }) + "\n");
      await vi.waitFor(() => expect(git).toHaveBeenCalled());
      const env = (git.mock.calls[0] as unknown as [{ env: Record<string, string> }])[0].env;
      expect(env.GIT_DIR).toBeUndefined();
      expect(env.GIT_WORK_TREE).toBeUndefined();
      expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a ready side runs git for the hub: stdout bytes, stdin input, git errors", { tags: ["regression"] }, async () => {
    const repo = dir("gitframe-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@x.test", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
    const side = gitSide(runGit);
    const s = createSides({ targets: [wslSide("Ubuntu")], restartMs: [], spawn: async () => side.proc });
    await s.start("wsl:Ubuntu");
    expect(s.wslReady("ubuntu")).toBe("wsl:Ubuntu");
    const r = await s.git("wsl:Ubuntu", { cwd: repo, args: ["cat-file", "--batch"], env: { GIT_TERMINAL_PROMPT: "0" }, input: "HEAD\n" });
    expect(r.stdout.toString()).toMatch(/^[0-9a-f]{40} commit \d+\n/);
    await expect(s.git("wsl:Ubuntu", { cwd: repo, args: ["no-such-cmd"], env: {} })).rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/\S/) });
    s.close();
  });

  it("the side appends the hub's WSLENV to its own", async () => {
    const seen: { env: Record<string, string> }[] = [];
    const side = gitSide(((o: { env: Record<string, string> }) => (seen.push(o), Promise.resolve({ stdout: Buffer.alloc(0), stderr: "" }))) as never);
    const s = createSides({ targets: [wslSide("Ubuntu")], restartMs: [], spawn: async () => side.proc });
    await s.start("wsl:Ubuntu");
    const old = process.env.WSLENV;
    process.env.WSLENV = "FOO/u";
    try {
      await s.git("wsl:Ubuntu", { cwd: "/", args: ["version"], env: { WSLENV: "GCM_INTERACTIVE" } });
    } finally {
      if (old === undefined) delete process.env.WSLENV;
      else process.env.WSLENV = old;
    }
    expect(seen[0]!.env.WSLENV).toBe("GCM_INTERACTIVE:FOO/u");
    s.close();
  });

  it("killTree crosses to the side", async () => {
    const seen: unknown[] = [];
    const side = gitSide(((o: unknown) => (seen.push(o), Promise.resolve({ stdout: Buffer.alloc(0), stderr: "" }))) as never);
    const s = createSides({ targets: [wslSide("Ubuntu")], restartMs: [], spawn: async () => side.proc });
    await s.start("wsl:Ubuntu");
    await s.git("wsl:Ubuntu", { cwd: "/", args: ["version"], env: {}, killTree: true, timeout: 5000 });
    expect(seen[0]).toMatchObject({ killTree: true, timeout: 5000 });
    s.close();
  });

  it("a side that did not say killTree in its ready frame is refused a killTree git, never run", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const exit = new EventEmitter();
    const proc = { stdin, stdout, stderr: new PassThrough(), kill: () => exit.emit("exit", 0), on: (e: "exit", l: (c: number | null) => void) => exit.on(e, l) } satisfies SideProcess;
    const s = createSides({ targets: [wslSide("Ubuntu")], restartMs: [], spawn: async () => proc });
    const started = s.start("wsl:Ubuntu");
    stdout.write(JSON.stringify({ ready: true, schema: [2, 2], version: "1.0.0" }) + "\n");
    await started;
    await expect(s.git("wsl:Ubuntu", { cwd: "/", args: ["fetch"], env: {}, killTree: true })).rejects.toMatchObject({ message: expect.stringMatching(/older version/) });
    s.close();
  });

  it("git to a side that is not ready rejects SideGone; a side that exits fails its pending git with SideGone", { tags: ["regression"] }, async () => {
    const side = gitSide(() => new Promise(() => {}));
    const s = createSides({ targets: [wslSide("Ubuntu")], restartMs: [], spawn: async () => side.proc });
    expect(s.wslReady("Ubuntu")).toBeUndefined();
    const notReady = s.git("wsl:Ubuntu", { cwd: "/", args: [], env: {} });
    await expect(notReady).rejects.toBeInstanceOf(SideGone);
    await expect(notReady).rejects.toMatchObject({ sent: false });
    await s.start("wsl:Ubuntu");
    const pending = s.git("wsl:Ubuntu", { cwd: "/", args: [], env: {} });
    side.exit.emit("exit", 1);
    await expect(pending).rejects.toBeInstanceOf(SideGone);
    await expect(pending).rejects.toMatchObject({ sent: true });
    expect(s.wslReady("Ubuntu")).toBeUndefined();
  });

  it("returns a small too_large error frame for git stdout over 16 MiB while exactly 16 MiB still forwards", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const exit = new EventEmitter();
    runSide({
      ready: { schema: [2, 2], version: "1.0.0" },
      input: stdin,
      output: stdout,
      accept: () => {},
      git: (async (o: { args: string[] }) => ({ stdout: Buffer.alloc((o.args[0] === "big" ? 17 : 16) * 1024 * 1024, "z"), stderr: "" })) as never,
    });
    const proc: SideProcess = { stdin, stdout, stderr: new PassThrough(), kill: () => exit.emit("exit", 0), on: (e, l) => exit.on(e, l) };
    const s = createSides({ targets: [wslSide("Ubuntu")], restartMs: [], spawn: async () => proc });
    await s.start("wsl:Ubuntu");
    const output: string[] = [];
    stdout.on("data", (d) => output.push(String(d)));
    try {
      output.length = 0;
      const exact = await s.git("wsl:Ubuntu", { cwd: "/", args: ["exact"], env: {} });
      expect(exact.stdout.length).toBe(16 * 1024 * 1024);
      await vi.waitFor(() => expect(output.join("")).toContain('"g":'));
      expect(output.join("").length).toBeGreaterThan(16 * 1024 * 1024);
      output.length = 0;
      const err = await s.git("wsl:Ubuntu", { cwd: "/", args: ["big"], env: {} }).then(
        () => undefined,
        (e: Error & { code?: string; stdout?: Buffer }) => e,
      );
      expect(err).toMatchObject({ code: "too_large" });
      expect(err?.stdout?.length).toBe(0);
      await vi.waitFor(() => expect(output.join("")).toContain('"code":"too_large"'));
      expect(output.join("").length).toBeLessThan(10_000);
      expect(output.join("")).not.toContain("zzzz");
    } finally {
      s.close();
    }
  });

  it("a side without a git runner answers an error instead of hanging", { tags: ["regression"] }, async () => {
    const side = gitSide();
    const s = createSides({ targets: [wslSide("Ubuntu")], restartMs: [], spawn: async () => side.proc });
    await s.start("wsl:Ubuntu");
    await expect(s.git("wsl:Ubuntu", { cwd: "/", args: [], env: {} })).rejects.toThrow("no git");
    s.close();
  });
});

/** A ready Side whose answers a test controls one by one (requests stay pending until it replies). */
function manualSide() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const exit = new EventEmitter();
  const frames: { c?: number; m?: { type: string; reqId: string; [key: string]: unknown } }[] = [];
  let buf = "";
  stdout.write(JSON.stringify({ ready: true, schema: [2, 2], version: "1.0.0" }) + "\n");
  stdin.on("data", (d) => {
    buf += d;
    const lines = buf.split("\n");
    buf = lines.pop()!;
    for (const line of lines) if (line) frames.push(JSON.parse(line));
  });
  const proc: SideProcess = { stdin, stdout, stderr: new PassThrough(), kill: () => exit.emit("exit", 0), on: (e, l) => exit.on(e, l) };
  const sentToSide = (type: string) => [...frames].reverse().find((f) => f.m?.type === type);
  const reply = (reqId: string, result: unknown = {}) => {
    const frame = [...frames].reverse().find((f) => f.m?.reqId === reqId);
    stdout.write(JSON.stringify({ c: frame?.c ?? 1, m: { type: "reply", reqId, result } }) + "\n");
  };
  const error = (reqId: string, code: string, message: string) => {
    const frame = [...frames].reverse().find((f) => f.m?.reqId === reqId);
    stdout.write(JSON.stringify({ c: frame?.c ?? 1, m: { type: "error", reqId, code, message } }) + "\n");
  };
  return { proc, frames, sentToSide, reply, error, exit };
}

describe("side request timeouts and error receipts", () => {
  async function setup(ids: string[], options: { mediaTimeoutMs?: number; localCall?: (m: { reqId: string; type: string; [key: string]: unknown }) => Promise<ServerMessage>; media?: Parameters<typeof createRouter>[0]["media"] } = {}) {
    const sideMap = new Map(ids.map((id) => [id, manualSide()]));
    const s = createSides({ targets: ids.map((id) => wslSide(id.replace(/^wsl:/, ""))), posixLocal: true, discoverMs: 0, discover: async () => [], spawn: (id) => sideMap.get(id)!.proc });
    for (const id of ids) await s.start(id);
    const sent: ServerMessage[] = [];
    const router = createRouter({
      sides: s,
      send: (m) => sent.push(m),
      local: async () => {},
      localCall: options.localCall ?? (async (m) => ({ type: "reply", reqId: m.reqId, result: {} })),
      isLocalSession: async () => false,
      ...(options.mediaTimeoutMs !== undefined && { mediaTimeoutMs: options.mediaTimeoutMs }),
      ...(options.media && { media: options.media }),
    });
    return { sides: s, side: (id: string) => sideMap.get(id)!, sidesMap: sideMap, sent, router, close: () => (router.close(), s.close()) };
  }

  it("keeps a Side online and returns internal_error with the original reqId after a 12s read timeout", async () => {
    vi.useFakeTimers();
    const t = await setup(["wsl:Ubuntu"]);
    try {
      // One forwarded read (forwarded ledger) and one sideCall read (session.list) stay unanswered.
      await t.router.handle({ type: "fs.read", side: "wsl:Ubuntu", path: "/p/a.txt", reqId: "read-fwd" } as never);
      const listRequest = t.router.handle({ type: "session.list", side: "wsl:Ubuntu", reqId: "read-list" } as never);
      await vi.advanceTimersByTimeAsync(11_999);
      expect(t.sent.filter((m) => m.type === "error")).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      const errors = t.sent.filter((m) => m.type === "error");
      expect(errors).toHaveLength(2);
      await listRequest;
      expect(errors).toEqual([
        expect.objectContaining({ reqId: "read-fwd", code: "internal_error" }),
        expect.objectContaining({ reqId: "read-list", code: "internal_error" }),
      ]);
      for (const e of errors) expect((e as { message: string }).message).toMatch(/timed out/);
      expect(t.sides.list().find((x) => x.id === "wsl:Ubuntu")?.state).toBe("ready");
      // A late reply after the timeout is dropped; no duplicate error or reply reaches the browser.
      const before = t.sent.length;
      t.side("wsl:Ubuntu").reply("read-fwd", { content: "late" });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.sent.length).toBe(before);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.sent.filter((m) => m.type === "error")).toHaveLength(2);
    } finally {
      t.close();
      vi.useRealTimers();
    }
  });

  it("lets an explicit timeoutMs win over the 12s read default", async () => {
    vi.useFakeTimers();
    const t = await setup(["wsl:Ubuntu"], {
      mediaTimeoutMs: 25,
      media: async (_id, msg, call) => {
        const r = await call({ type: "media.read", reqId: "", path: "/p/a.png", offset: 0, length: 0 } as never);
        return r.type === "error" ? { ...r, reqId: msg.reqId } : r;
      },
    });
    try {
      const pending = t.router.handle({ type: "fs.media", side: "wsl:Ubuntu", path: "/p/a.png", reqId: "media-1" } as never);
      await vi.advanceTimersByTimeAsync(24);
      expect(t.sent.filter((m) => m.type === "error")).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(t.sent.filter((m) => m.type === "error")).toEqual([expect.objectContaining({ reqId: "media-1", code: "internal_error" })]);
    } finally {
      t.close();
      vi.useRealTimers();
    }
  });

  it("fails in-flight forwarded and hub requests with side_not_ready when the pipe disconnects and clears all deadlines", async () => {
    vi.useFakeTimers();
    const t = await setup(["wsl:Ubuntu"], {
      media: async (_id, msg, call) => {
        const r = await call({ type: "media.read", reqId: "", path: "/x/a.png", offset: 0, length: 0 } as never);
        return r.type === "error" ? { ...r, reqId: msg.reqId } : r;
      },
    });
    try {
      await t.router.handle({ type: "fs.read", side: "wsl:Ubuntu", path: "/p/a.txt", reqId: "fwd-1" } as never);
      const listRequest = t.router.handle({ type: "session.list", side: "wsl:Ubuntu", reqId: "list-1" } as never);
      const mediaRequest = t.router.handle({ type: "fs.media", side: "wsl:Ubuntu", path: "/x/a.png", reqId: "media-1" } as never);
      t.side("wsl:Ubuntu").exit.emit("exit", 1);
      await listRequest;
      await mediaRequest;
      const errors = t.sent.filter((m) => m.type === "error");
      expect(errors).toEqual([
        expect.objectContaining({ reqId: "fwd-1", code: "side_not_ready" }),
        expect.objectContaining({ reqId: "list-1", code: "side_not_ready" }),
        expect.objectContaining({ reqId: "media-1", code: "side_not_ready" }),
      ]);
      expect(t.sides.list().find((x) => x.id === "wsl:Ubuntu")?.state).not.toBe("ready");
      // The ledger was cleared: no timeout error arrives later.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.sent.filter((m) => m.type === "error")).toHaveLength(3);
      // Unknown Sides keep the existing unknown_side code.
      await t.router.handle({ type: "session.list", side: "wsl:Nope", reqId: "u-1" } as never);
      expect(t.sent.find((m) => m.type === "error" && m.reqId === "u-1")).toMatchObject({ code: "unknown_side" });
    } finally {
      t.close();
      vi.useRealTimers();
    }
  });

  it("cleans forwarded, pending and own bookkeeping on router close with side_not_ready", async () => {
    vi.useFakeTimers();
    const t = await setup(["wsl:Ubuntu"]);
    try {
      await t.router.handle({ type: "fs.read", side: "wsl:Ubuntu", path: "/p/a.txt", reqId: "close-fwd" } as never);
      const listRequest = t.router.handle({ type: "session.list", side: "wsl:Ubuntu", reqId: "close-list" } as never);
      t.router.close();
      await listRequest;
      expect(t.sent.filter((m) => m.type === "error")).toEqual([
        expect.objectContaining({ reqId: "close-fwd", code: "side_not_ready" }),
        expect.objectContaining({ reqId: "close-list", code: "side_not_ready" }),
      ]);
      const count = t.sent.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.sent.length).toBe(count);
    } finally {
      t.sides.close();
      vi.useRealTimers();
    }
  });

  it("does not kill start/install/update and progress requests with the 12s read default", async () => {
    vi.useFakeTimers();
    const t = await setup(["wsl:Ubuntu"]);
    const types = ["plugins.install", "plugins.update", "tui.create", "tui.restart", "project.clone", "project.cloneCancel", "marketplace.add", "marketplace.update"];
    try {
      for (const [i, type] of types.entries()) {
        const reqId = `long-${i}`;
        await t.router.handle({ type, side: "wsl:Ubuntu", cwd: "/p", sessionId: "s1", path: "/p", reqId } as never);
        await vi.advanceTimersByTimeAsync(12_000);
        expect(t.sent.filter((m) => (m.type === "error" || m.type === "reply") && m.reqId === reqId), `${type} stayed pending past 12s`).toEqual([]);
        t.side("wsl:Ubuntu").reply(reqId, {});
        await vi.advanceTimersByTimeAsync(0);
        expect(t.sent.find((m) => m.type === "reply" && m.reqId === reqId), `${type} reply still forwarded`).toBeDefined();
      }
      expect(t.sides.list().find((x) => x.id === "wsl:Ubuntu")?.state).toBe("ready");
    } finally {
      t.close();
      vi.useRealTimers();
    }
  });

  it("keeps a slow side.start waiting past 12s on its existing startup path", async () => {
    vi.useFakeTimers();
    const stdout = new PassThrough();
    const stdin = new PassThrough();
    const exit = new EventEmitter();
    const proc: SideProcess = { stdin, stdout, stderr: new PassThrough(), kill: () => exit.emit("exit", 0), on: (e, l) => exit.on(e, l) };
    setTimeout(() => stdout.write(JSON.stringify({ ready: true, schema: [2, 2], version: "1.0.0" }) + "\n"), 13_000);
    const s = createSides({ targets: [wslSide("Ubuntu")], posixLocal: true, discoverMs: 0, discover: async () => [], spawn: () => proc });
    const sent: ServerMessage[] = [];
    const router = createRouter({ sides: s, send: (m) => sent.push(m), local: async () => {}, localCall: async (m) => ({ type: "reply", reqId: m.reqId, result: {} }), isLocalSession: async () => false });
    try {
      const started = router.handle({ type: "side.start", side: "wsl:Ubuntu", reqId: "start-1" } as never);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(sent.filter((m) => m.type === "error")).toEqual([]);
      expect(s.list().find((x) => x.id === "wsl:Ubuntu")?.state).toBe("starting");
      await vi.advanceTimersByTimeAsync(1_000);
      await started;
      expect(sent.find((m) => m.type === "reply" && m.reqId === "start-1")).toBeDefined();
      expect(s.list().find((x) => x.id === "wsl:Ubuntu")?.state).toBe("ready");
    } finally {
      router.close();
      s.close();
      vi.useRealTimers();
    }
  });

  it("isolates a timed-out or failing no-side fs.watch fanOut branch and keeps the reply shape", async () => {
    vi.useFakeTimers();
    const normal = manualSide();
    const silent = manualSide();
    const s = createSides({ targets: [wslSide("Ubuntu"), wslSide("Debian")], posixLocal: true, discoverMs: 0, discover: async () => [], spawn: (id) => (id === "wsl:Ubuntu" ? normal.proc : silent.proc) });
    await s.start("wsl:Ubuntu");
    await s.start("wsl:Debian");
    s.claimCwd("wsl:Ubuntu", "/u");
    s.claimCwd("wsl:Debian", "/d");
    const sent: ServerMessage[] = [];
    const router = createRouter({
      sides: s,
      send: (m) => sent.push(m),
      local: async () => {},
      // The local branch fails immediately; the normal Side still registers its watch and the silent Side times out.
      localCall: async () => {
        throw new Error("local branch failed");
      },
      isLocalSession: async () => false,
    });
    try {
      const pending = router.handle({ type: "fs.watch", paths: ["/u/a", "/d/b", "/local/c"], reqId: "watch-1" } as never);
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 5 && !normal.sentToSide("fs.watch"); i++) await vi.advanceTimersByTimeAsync(0);
      const frame = normal.sentToSide("fs.watch");
      expect(frame?.m).toBeDefined();
      normal.reply(frame!.m!.reqId, { watching: ["/u/a"] });
      await vi.advanceTimersByTimeAsync(11_999);
      expect(sent.filter((m) => m.type === "reply" || m.type === "error")).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(sent.filter((m) => m.type === "error")).toEqual([]);
      expect(sent.filter((m) => m.type === "reply" || m.type === "error")).toEqual([{ type: "reply", reqId: "watch-1", result: { watching: ["/u/a"] } }]);
      expect(s.list().find((x) => x.id === "wsl:Debian")?.state).toBe("ready");
      expect(s.list().find((x) => x.id === "wsl:Ubuntu")?.state).toBe("ready");
    } finally {
      router.close();
      s.close();
      vi.useRealTimers();
    }
  });

  it("keeps the normal Side watching when another Side branch fails immediately", async () => {
    vi.useFakeTimers();
    const normal = manualSide();
    const failing = manualSide();
    const s = createSides({ targets: [wslSide("Ubuntu"), wslSide("Debian")], posixLocal: true, discoverMs: 0, discover: async () => [], spawn: (id) => (id === "wsl:Ubuntu" ? normal.proc : failing.proc) });
    await s.start("wsl:Ubuntu");
    await s.start("wsl:Debian");
    s.claimCwd("wsl:Ubuntu", "/u");
    s.claimCwd("wsl:Debian", "/d");
    const sent: ServerMessage[] = [];
    const router = createRouter({
      sides: s,
      send: (m) => sent.push(m),
      local: async () => {},
      localCall: async (m) => ({ type: "reply", reqId: m.reqId, result: { watching: [] } }),
      isLocalSession: async () => false,
    });
    try {
      const pending = router.handle({ type: "fs.watch", paths: ["/u/a", "/d/b"], reqId: "watch-err" } as never);
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 5 && !(normal.sentToSide("fs.watch") && failing.sentToSide("fs.watch")); i++) await vi.advanceTimersByTimeAsync(0);
      failing.error(failing.sentToSide("fs.watch")!.m!.reqId, "not_found", "no such folder");
      normal.reply(normal.sentToSide("fs.watch")!.m!.reqId, { watching: ["/u/a"] });
      await pending;
      expect(sent.filter((m) => m.type === "error")).toEqual([]);
      expect(sent.filter((m) => m.type === "reply")).toEqual([{ type: "reply", reqId: "watch-err", result: { watching: ["/u/a"] } }]);
    } finally {
      router.close();
      s.close();
      vi.useRealTimers();
    }
  });

  it("disconnects and settles every pending request when a Side writes a line over maxLineChars", { tags: ["regression"] }, async () => {
    const side = manualSide();
    const s = createSides({ targets: [wslSide("Ubuntu")], posixLocal: true, discoverMs: 0, discover: async () => [], spawn: () => side.proc, maxLineChars: 300 });
    await s.start("wsl:Ubuntu");
    const sent: ServerMessage[] = [];
    const router = createRouter({
      sides: s,
      send: (m) => sent.push(m),
      local: async () => {},
      localCall: async (m) => ({ type: "reply", reqId: m.reqId, result: {} }),
      isLocalSession: async () => false,
    });
    try {
      await router.handle({ type: "fs.read", side: "wsl:Ubuntu", path: "/p/a", reqId: "fwd-big" } as never);
      const listRequest = router.handle({ type: "session.list", side: "wsl:Ubuntu", reqId: "list-big" } as never);
      const gitRequest = s.git("wsl:Ubuntu", { cwd: "/", args: ["status"], env: {} });
      (side.proc.stdout as PassThrough).write("x".repeat(1000) + "\n");
      await listRequest;
      await expect(gitRequest).rejects.toBeInstanceOf(SideGone);
      expect(sent.filter((m) => m.type === "error")).toEqual([
        expect.objectContaining({ reqId: "fwd-big", code: "side_not_ready" }),
        expect.objectContaining({ reqId: "list-big", code: "side_not_ready" }),
      ]);
      expect(s.list().find((x) => x.id === "wsl:Ubuntu")?.state).not.toBe("ready");
    } finally {
      router.close();
      s.close();
    }
  });

  it("uses 60s for writes, 15s for receipt controls, no deadline for fire-and-forget, and clears replaced deadlines", async () => {
    vi.useFakeTimers();
    const t = await setup(["wsl:Ubuntu"]);
    try {
      await t.router.handle({ type: "fs.write", side: "wsl:Ubuntu", path: "/p/a.txt", content: "x", reqId: "write-1" } as never);
      await t.router.handle({ type: "fs.write", side: "wsl:Ubuntu", path: "/p/b.txt", content: "y", reqId: "write-answered" } as never);
      await t.router.handle({ type: "terminal.attach", side: "wsl:Ubuntu", terminalId: "t1", cols: 80, rows: 24, reqId: "ctl-1" } as never);
      await t.router.handle({ type: "terminal.input", side: "wsl:Ubuntu", terminalId: "t1", data: "x", reqId: "ff-1" } as never);
      t.side("wsl:Ubuntu").reply("write-answered", { size: 1 });
      await vi.advanceTimersByTimeAsync(12_000);
      expect(t.sent.filter((m) => m.type === "error")).toEqual([]);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(t.sent.filter((m) => m.type === "error")).toEqual([expect.objectContaining({ reqId: "ctl-1", code: "internal_error" })]);
      await vi.advanceTimersByTimeAsync(45_000);
      const errors = t.sent.filter((m) => m.type === "error");
      expect(errors).toEqual([
        expect.objectContaining({ reqId: "ctl-1", code: "internal_error" }),
        expect.objectContaining({ reqId: "write-1", code: "internal_error" }),
      ]);
      expect(errors.some((m) => m.reqId === "ff-1" || m.reqId === "write-answered")).toBe(false);
      expect(t.sent.find((m) => m.type === "reply" && m.reqId === "write-answered")).toBeDefined();
      expect(t.sides.list().find((x) => x.id === "wsl:Ubuntu")?.state).toBe("ready");
    } finally {
      t.close();
      vi.useRealTimers();
    }
  });
});


describe("Side pipe backpressure", () => {
  function gatedStream() {
    const chunks: string[] = [];
    const pending: (() => void)[] = [];
    let auto = true;
    const stream = new Writable({
      highWaterMark: 64,
      write(chunk, _enc, cb) {
        chunks.push(String(chunk));
        if (auto) cb();
        else pending.push(() => cb());
      },
    });
    return {
      stream,
      chunks,
      hold() {
        auto = false;
      },
      release() {
        auto = true;
        for (const cb of pending.splice(0)) cb();
      },
    };
  }

  it("bounds buffered stdin, lets small control frames pass and resumes data frames in order on drain", async () => {
    const gated = gatedStream();
    const stdout = new PassThrough();
    const exit = new EventEmitter();
    const proc: SideProcess = { stdin: gated.stream, stdout, stderr: new PassThrough(), kill: () => exit.emit("exit", 0), on: (e, l) => exit.on(e, l) };
    const s = createSides({ targets: [wslSide("Ubuntu")], restartMs: [], spawn: async () => proc, pipeMaxBufferedBytes: 2048, pipeNoDrainMs: 60_000 });
    try {
      stdout.write(JSON.stringify({ ready: true, schema: [2, 2], version: "1.0.0" }) + "\n");
      await s.start("wsl:Ubuntu");
      const conn = s.open("wsl:Ubuntu", () => {})!;
      gated.hold();
      const messages = Array.from({ length: 5 }, (_, i) => ({ type: "fs.write", path: `/f${i}`, content: "a".repeat(160), reqId: `r${i}` }));
      for (const m of messages) conn.send(m as never);
      conn.close(); // a small control frame after the queued data
      expect(gated.stream.writableLength).toBeLessThanOrEqual(2048);
      expect(gated.chunks.length).toBeLessThan(6);
      gated.release();
      await vi.waitFor(() => {
        const parsed = gated.chunks.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l));
        expect(parsed.filter((f) => f.m?.type === "fs.write").map((f) => f.m.reqId)).toEqual(["r0", "r1", "r2", "r3", "r4"]);
        const closeAt = parsed.findIndex((f) => f.x === 1);
        const lastDataAt = parsed.map((f) => f.m?.type).lastIndexOf("fs.write");
        expect(closeAt).toBeGreaterThanOrEqual(0);
        expect(closeAt).toBeLessThan(lastDataAt);
      });
    } finally {
      s.close();
    }
  });

  it("fails a slow Side pipe after the no-drain timeout and settles pending requests", async () => {
    vi.useFakeTimers();
    const gated = gatedStream();
    const stdout = new PassThrough();
    const exit = new EventEmitter();
    const proc: SideProcess = { stdin: gated.stream, stdout, stderr: new PassThrough(), kill: () => exit.emit("exit", 0), on: (e, l) => exit.on(e, l) };
    const s = createSides({ targets: [wslSide("Ubuntu")], restartMs: [], spawn: async () => proc, pipeMaxBufferedBytes: 512, pipeNoDrainMs: 100 });
    const sent: ServerMessage[] = [];
    const router = createRouter({ sides: s, send: (m) => sent.push(m), local: async () => {}, localCall: async (m) => ({ type: "reply", reqId: m.reqId, result: {} }), isLocalSession: async () => false });
    try {
      stdout.write(JSON.stringify({ ready: true, schema: [2, 2], version: "1.0.0" }) + "\n");
      await s.start("wsl:Ubuntu");
      gated.hold();
      const pending = router.handle({ type: "fs.write", side: "wsl:Ubuntu", path: "/p", content: "x".repeat(500), reqId: "slow-1" } as never);
      await vi.advanceTimersByTimeAsync(50);
      expect(s.list().find((x) => x.id === "wsl:Ubuntu")?.state).toBe("ready");
      await vi.advanceTimersByTimeAsync(70);
      await pending;
      expect(sent.find((m) => m.type === "error" && m.reqId === "slow-1")).toMatchObject({ code: "side_not_ready" });
      expect(s.list().find((x) => x.id === "wsl:Ubuntu")?.state).not.toBe("ready");
    } finally {
      router.close();
      s.close();
      vi.useRealTimers();
    }
  });
});
