// @module-tag user-visible
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type DatabasesListResult, type ServerMessage } from "@agent-deck/protocol";
import { createDaemon } from "../src/server.ts";
import { createSettings } from "../src/settings.ts";
import { createProjects } from "../src/projects.ts";
import { createSides, runSide, wslSide, type SideProcess } from "../src/sides.ts";
import { defaultHostProbe, parseProcNetTcp, type RelayTarget } from "../src/databases.ts";

const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";
const dir = mkdtempSync(join(tmpdir(), "databases-"));

function daemon(
  databases: Parameters<typeof createDaemon>[0]["databases"],
  opts: { roots?: string[]; projects?: ReturnType<typeof createProjects> } = {},
) {
  return createDaemon({
    webRoot: dir,
    roots: opts.roots ?? [dir],
    token,
    projects: opts.projects,
    appSettings: createSettings({ file: join(dir, `s${Math.random()}.json`) }),
    databases: { dockerExec: async () => ({ stdout: "" }), endpointFile: join(dir, `data-endpoints-${Math.random()}.json`), ...databases },
  });
}

function projectDir(files: Record<string, string>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "databases-project-")));
  for (const [rel, content] of Object.entries(files)) {
    const file = join(root, rel);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

type DockerContainerFixture = {
  name: string;
  image?: string;
  ports?: Record<string, { HostIp?: string; HostPort?: string }[] | null>;
  env?: string[];
  labels?: Record<string, string>;
  running?: boolean;
};

function fakeDocker(containers: DockerContainerFixture[]) {
  const exec = async (args: string[]) => {
    if (args[0] === "ps") return { stdout: containers.map((c) => c.name).join("\n") + (containers.length ? "\n" : "") };
    if (args[0] === "inspect") {
      const container = containers.find((c) => c.name === args[1]);
      if (!container) throw new Error(`No such object: ${args[1]}`);
      return {
        stdout: JSON.stringify([
          {
            Name: `/${container.name}`,
            State: { Running: container.running ?? true },
            Config: { Image: container.image ?? "", Env: container.env ?? [], Labels: container.labels ?? {} },
            NetworkSettings: { Ports: container.ports ?? {} },
          },
        ]),
      };
    }
    throw new Error(`unexpected docker args: ${args.join(" ")}`);
  };
  return { exec };
}

/** A real Side daemon in this process wired like the attach server: its databases requests use its own env and target resolver. */
function inProcessDatabaseSide(databases: Parameters<typeof createDaemon>[0]["databases"], opts: { roots?: string[]; projects?: ReturnType<typeof createProjects> } = {}) {
  const side = createDaemon({
    webRoot: dir,
    token: "",
    roots: opts.roots ?? [dir],
    projects: opts.projects,
    appSettings: createSettings({ file: join(dir, `side-s-${Math.random()}.json`) }),
    databases: {
      endpointFile: join(dir, `side-ep-${Math.random()}.json`),
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
      dockerExec: async () => ({ stdout: "" }),
      ...databases,
    },
  });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const exit = new EventEmitter();
  const frames: string[] = [];
  stdin.on("data", (d) => frames.push(String(d)));
  runSide({
    ready: { schema: [2, 2], version: "1.0.0", startedBy: "attach" },
    input: stdin,
    output: stdout,
    accept: side.accept,
    databaseTarget: side.databaseTarget,
    onEnd: () => exit.emit("exit", 0),
  });
  const proc: SideProcess = { stdin, stdout, stderr: new PassThrough(), kill: () => stdin.end(), on: (event, listener) => exit.on(event, listener) };
  return { side, proc, frames };
}

async function client(d: ReturnType<typeof createDaemon>, opts: { host?: string } = {}) {
  if (!d.listening) await new Promise<void>((resolve) => d.listen(0, "127.0.0.1", resolve));
  const port = (d.address() as AddressInfo).port;
  const headers = opts.host ? { host: opts.host, origin: `http://${opts.host}` } : { origin: `http://127.0.0.1:${port}` };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { headers });
  const inbox: ServerMessage[] = [];
  ws.on("message", (x) => inbox.push(JSON.parse(String(x))));
  await new Promise((resolve) => ws.once("open", resolve));
  return async (msg: object) => {
    const reqId = Math.random().toString(36);
    ws.send(JSON.stringify({ ...msg, reqId }));
    return (await vi.waitFor(() => inbox.find((m) => (m.type === "reply" || m.type === "error") && m.reqId === reqId) ?? Promise.reject(new Error("no reply")), { timeout: 5000 })) as Extract<ServerMessage, { type: "reply" }>;
  };
}

/** A rejected WebSocket upgrade exposes its status through `unexpected-response`; `open` is the accepted case. */
function upgradeAttempt(
  d: ReturnType<typeof createDaemon>,
  opts: { headers: Record<string, string>; protocols?: string[] },
): Promise<number | "open"> {
  if (!d.listening) return new Promise<void>((resolve) => d.listen(0, "127.0.0.1", () => resolve())).then(() => upgradeAttempt(d, opts));
  const port = (d.address() as AddressInfo).port;
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, opts.protocols ?? [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { headers: opts.headers });
    ws.on("open", () => (resolve("open"), ws.close()));
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    ws.on("error", () => {});
  });
}

describe("databases.list", () => {
  it("returns the Machine and Projects sections from the injected host probe", async () => {
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }) });
    const req = await client(d);
    expect(await req({ type: "databases.list" })).toMatchObject({
      type: "reply",
      result: {
        machine: { status: "ok", sources: [] },
        projects: { status: "ok", sources: [] },
      },
    });
    await d.close();
  });

  it("scans Hub-local Projects recursively and lists compose services with Project keys", async () => {
    const project = projectDir({
      "docker-compose.yml": [
        "services:",
        "  db:",
        "    image: postgres:16",
        "    ports:",
        '      - "5432:5432"',
        "  cache:",
        "    image: redis:7",
        "    ports:",
        '      - "16379:6379"',
      ].join("\n"),
      "deploy/compose.yaml": [
        "services:",
        "  queue:",
        "    image: rabbitmq:3",
        "    ports:",
        '      - "25672:5672"',
      ].join("\n"),
    });
    const projects = createProjects();
    projects.open(project);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }) }, { roots: [project], projects });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    const sources = (reply.result as DatabasesListResult).projects.sources;
    expect(sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: `project:${project}:docker-compose.yml:db`,
          kind: "postgres",
          status: "not_running",
          projectCwd: project,
          composeRel: "docker-compose.yml",
          service: "db",
        }),
        expect.objectContaining({ key: `project:${project}:docker-compose.yml:cache`, kind: "redis", status: "not_running" }),
        expect.objectContaining({ key: `project:${project}:deploy/compose.yaml:queue`, kind: "rabbitmq", status: "not_running" }),
      ]),
    );
    await d.close();
  });

  it("scans to depth 4, skips ignored folders and does not follow symlinks", async () => {
    const files: Record<string, string> = {};
    const compose = (image: string) => ["services:", "  db:", `    image: ${image}`, "    ports:", '      - "5432:5432"'].join("\n");
    files["docker-compose.yml"] = compose("postgres:16");
    files["a/b/c/compose.yml"] = compose("postgres:16");
    files["a/b/c/d/compose.yml"] = compose("postgres:16");
    files["a/b/c/d/e/compose.yml"] = compose("postgres:16");
    for (const dir of [".git", "node_modules", ".venv", "vendor", "dist", "build", ".cache", ".claude/worktrees"]) files[`${dir}/docker-compose.yml`] = compose("postgres:16");
    const project = projectDir(files);
    const outside = projectDir({ "compose.yml": compose("postgres:16") });
    symlinkSync(outside, join(project, "linked"));
    const projects = createProjects();
    projects.open(project);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }) }, { roots: [project], projects });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    const sources = (reply.result as DatabasesListResult).projects.sources;
    const composeRels = sources.map((s) => s.composeRel);
    expect(composeRels).toContain("docker-compose.yml");
    expect(composeRels).toContain("a/b/c/compose.yml");
    expect(composeRels).toContain("a/b/c/d/compose.yml");
    expect(composeRels).not.toContain("a/b/c/d/e/compose.yml");
    for (const dir of [".git", "node_modules", ".venv", "vendor", "dist", "build", ".cache", ".claude/worktrees", "linked"]) {
      expect(composeRels.some((rel) => rel?.startsWith(`${dir}/`)), dir).toBe(false);
    }
    await d.close();
  });

  it("caps each Project at 100 compose files", async () => {
    const files: Record<string, string> = {};
    const compose = ["services:", "  db:", "    image: postgres:16", "    ports:", '      - "5432:5432"'].join("\n");
    for (let i = 0; i < 120; i++) files[`svc${String(i).padStart(3, "0")}/compose.yml`] = compose;
    const project = projectDir(files);
    const projects = createProjects();
    projects.open(project);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }) }, { roots: [project], projects });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    expect((reply.result as DatabasesListResult).projects.sources).toHaveLength(100);
    await d.close();
  });

  it("interpolates only from compose-dir .env, declared env_file and the Project root .env fallback", async () => {
    process.env.DATABASES_TEST_SECRET = "from-daemon-shell";
    try {
      const project = projectDir({
        ".env": ["ROOT_ONLY=root-value", "SHARED=root-wins", "APPDB_PORT=15432"].join("\n"),
        "docker-compose.yml": [
          "services:",
          "  db:",
          "    image: postgres:${TAG:-16}",
          "    env_file:",
          "      - ./env/db.env",
          "    environment:",
          "      POSTGRES_PASSWORD: ${ROOT_ONLY}",
          "      POSTGRES_USER: ${SHELL_SECRET:-fallback-user}",
          "    ports:",
          '      - "${APPDB_PORT}:5432"',
        ].join("\n"),
        "env/db.env": ["TAG=17-alpine", "APPDB_PORT=25432"].join("\n"),
      });
      const projects = createProjects();
      projects.open(project);
      const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }) }, { roots: [project], projects });
      const req = await client(d);
      const reply = await req({ type: "databases.list" });
      if (reply.type !== "reply") throw new Error("expected a reply");
      const source = (reply.result as DatabasesListResult).projects.sources.find((s) => s.composeRel === "docker-compose.yml");
      expect(source).toMatchObject({
        key: `project:${project}:docker-compose.yml:db`,
        kind: "postgres",
        port: 25432,
        status: "not_running",
        hasPassword: true,
        credentialSource: "POSTGRES_PASSWORD",
      });
    } finally {
      delete process.env.DATABASES_TEST_SECRET;
    }
  });

  it("prefers compose-dir .env over env_file and Project root .env, and uses sed-style defaults without daemon shell env", async () => {
    process.env.DATABASES_PORT = "9999";
    process.env.DATABASES_TAG = "from-daemon-shell";
    try {
      const project = projectDir({
        ".env": ["SHARED=root", "ROOT_TOKEN=root-token", "ONLY_ROOT=present"].join("\n"),
        "deploy/.env": ["SHARED=compose", "DEPLOY_ONLY=yes"].join("\n"),
        "deploy/docker-compose.yaml": [
          "services:",
          "  db:",
          "    image: postgres:${DATABASES_TAG:-16}",
          "    env_file: ./db.env",
          "    environment:",
          "      POSTGRES_PASSWORD: ${SHARED}",
          "      POSTGRES_USER: ${ROOT_TOKEN}",
          "      POSTGRES_DB: ${ONLY_ROOT:-${SHARED}}",
          "    ports:",
          '      - "${DATABASES_PORT:-25432}:5432"',
        ].join("\n"),
        "deploy/db.env": ["SHARED=envfile", "ROOT_TOKEN=envfile-token", "POSTGRES_PASSWORD=from-envfile"].join("\n"),
      });
      const projects = createProjects();
      projects.open(project);
      const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }) }, { roots: [project], projects });
      const req = await client(d);
      const reply = await req({ type: "databases.list" });
      if (reply.type !== "reply") throw new Error("expected a reply");
      const source = (reply.result as DatabasesListResult).projects.sources.find((s) => s.composeRel === "deploy/docker-compose.yaml");
      expect(source).toMatchObject({
        key: `project:${project}:deploy/docker-compose.yaml:db`,
        kind: "postgres",
        port: 25432,
        status: "not_running",
        hasPassword: true,
        credentialSource: "POSTGRES_PASSWORD",
      });
      // The compose-dir .env wins over the Project root .env ("SHARED=root") for service interpolation.
      const sourceFile = (reply.result as DatabasesListResult).projects.sources.find((s) => s.composeRel === "deploy/docker-compose.yaml");
      expect(sourceFile?.port).toBe(25432);
      expect(sourceFile?.hasPassword).toBe(true);
    } finally {
      delete process.env.DATABASES_PORT;
      delete process.env.DATABASES_TAG;
    }
  });

  it("ignores env_file paths outside the Project root", async () => {
    const outside = projectDir({ "secret.env": ["POSTGRES_PASSWORD=outside"].join("\n") });
    const project = projectDir({
      "docker-compose.yml": [
        "services:",
        "  db:",
        "    image: postgres:16",
        "    env_file:",
        `      - ${join(outside, "secret.env")}`,
        "    ports:",
        '      - "15432:5432"',
      ].join("\n"),
    });
    const projects = createProjects();
    projects.open(project);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }) }, { roots: [project], projects });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    const source = (reply.result as DatabasesListResult).projects.sources.find((s) => s.composeRel === "docker-compose.yml");
    expect(source).toMatchObject({ kind: "postgres", status: "not_running" });
    expect(source).not.toHaveProperty("credentialSource");
    await d.close();
  });

  it("marks not-running, unpublished, unsupported and omits ordinary app services", async () => {
    const project = projectDir({
      "docker-compose.yml": [
        "services:",
        "  db:",
        "    image: postgres:16",
        "    ports:",
        '      - "15432:5432"',
        "  cache:",
        "    image: redis:7",
        "  events:",
        "    image: bitnami/kafka:3",
        "    ports:",
        '      - "19092:9092"',
        "  web:",
        "    image: nginx:alpine",
        "    ports:",
        '      - "8080:80"',
      ].join("\n"),
    });
    const projects = createProjects();
    projects.open(project);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }) }, { roots: [project], projects });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    const sources = (reply.result as DatabasesListResult).projects.sources;
    expect(sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: `project:${project}:docker-compose.yml:db`, kind: "postgres", status: "not_running", port: 15432 }),
        expect.objectContaining({ key: `project:${project}:docker-compose.yml:cache`, kind: "redis", status: "unreachable", reason: "no_published_port" }),
        expect.objectContaining({ key: `project:${project}:docker-compose.yml:events`, kind: "other", engine: "kafka", status: "unsupported" }),
      ]),
    );
    expect(sources.some((s) => s.service === "web")).toBe(false);
    await d.close();
  });

  it("shares a running compose container identity between Machine and Projects and hints host credentials only on a unique match", async () => {
    const project = projectDir({
      "docker-compose.yml": [
        "name: shop",
        "services:",
        "  db:",
        "    image: postgres:16",
        "    environment:",
        "      POSTGRES_PASSWORD: secret",
        "    ports:",
        '      - "15432:5432"',
      ].join("\n"),
      "deploy/compose.yaml": [
        "services:",
        "  db2:",
        "    image: postgres:16",
        "    environment:",
        "      POSTGRES_PASSWORD: secret",
        "    ports:",
        '      - "25432:5432"',
      ].join("\n"),
    });
    const redisA = projectDir({ "docker-compose.yml": "services:\n  cacheA:\n    image: redis:7\n    environment:\n      REDIS_PASSWORD: secret\n    ports: [\"16379:6379\"]\n" });
    const redisB = projectDir({ "docker-compose.yml": "services:\n  cacheB:\n    image: redis:7\n    environment:\n      REDIS_PASSWORD: secret\n    ports: [\"16379:6379\"]\n" });
    const projects = createProjects();
    for (const cwd of [project, redisA, redisB]) projects.open(cwd);
    const docker = fakeDocker([
      {
        name: "shop-db-1",
        image: "postgres:16",
        ports: { "5432/tcp": [{ HostPort: "15432" }] },
        labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "db" },
      },
    ]);
    const d = daemon(
      {
        hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [{ host: "127.0.0.1", port: 15432 }, { host: "127.0.0.1", port: 25432 }, { host: "127.0.0.1", port: 16379 }] }),
        probe: async (host, port) => (port === 16379 ? "redis" : "postgres"),
        dockerExec: docker.exec,
      },
      { roots: [project, redisA, redisB], projects },
    );
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    const result = reply.result as DatabasesListResult;
    const machine = result.machine.sources;
    const projectSources = result.projects.sources;
    expect(machine.find((s) => s.key === "compose:shop:db")).toMatchObject({ kind: "postgres", port: 15432 });
    expect(projectSources.find((s) => s.key === "compose:shop:db")).toMatchObject({ projectCwd: project, composeRel: "docker-compose.yml", service: "db" });
    expect(projectSources.some((s) => s.key === `project:${project}:docker-compose.yml:db`)).toBe(false);
    // A single Project config matching kind + port supplies the host credential hint.
    expect(machine.find((s) => s.key === "host:postgres:25432")).toMatchObject({ hasPassword: true, credentialSource: "POSTGRES_PASSWORD" });
    // Two Project configs match Redis on 16379: no credential hint is guessed.
    expect(machine.find((s) => s.key === "host:redis:16379")).not.toHaveProperty("credentialSource");
    await d.close();
  });

  it("uses a running compose config for a unique host credential hint", async () => {
    const project = projectDir({
      "docker-compose.yml": [
        "name: live",
        "services:",
        "  db:",
        "    image: postgres:16",
        "    environment:",
        "      POSTGRES_PASSWORD: secret",
        "    ports:",
        '      - "15432:5432"',
      ].join("\n"),
    });
    const projects = createProjects();
    projects.open(project);
    const docker = fakeDocker([
      {
        name: "live-db-1",
        image: "postgres:16",
        ports: { "5432/tcp": [{ HostPort: "25432" }] },
        env: ["POSTGRES_PASSWORD=secret"],
        labels: { "com.docker.compose.project": "live", "com.docker.compose.service": "db" },
      },
    ]);
    const d = daemon(
      {
        hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [{ host: "127.0.0.1", port: 15432 }] }),
        probe: async () => "postgres",
        dockerExec: docker.exec,
      },
      { roots: [project], projects },
    );
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    const result = reply.result as DatabasesListResult;
    expect(result.machine.sources.find((s) => s.key === "host:postgres:15432")).toMatchObject({ hasPassword: true, credentialSource: "POSTGRES_PASSWORD" });
    expect(result.projects.sources.find((s) => s.key === "compose:live:db")).toMatchObject({ kind: "postgres", hasPassword: true });
    await d.close();
  });

  it("does not guess a host credential hint when a running and a config-only Project config share the port", async () => {
    const live = projectDir({
      "docker-compose.yml": [
        "name: live",
        "services:",
        "  db:",
        "    image: postgres:16",
        "    environment:",
        "      POSTGRES_PASSWORD: secret",
        "    ports:",
        '      - "15432:5432"',
      ].join("\n"),
    });
    const extra = projectDir({
      "docker-compose.yml": "services:\n  db2:\n    image: postgres:16\n    environment:\n      POSTGRES_PASSWORD: secret\n    ports: [\"15432:5432\"]\n",
    });
    const projects = createProjects();
    projects.open(live);
    projects.open(extra);
    const docker = fakeDocker([
      {
        name: "live-db-1",
        image: "postgres:16",
        ports: { "5432/tcp": [{ HostPort: "25432" }] },
        labels: { "com.docker.compose.project": "live", "com.docker.compose.service": "db" },
      },
    ]);
    const d = daemon(
      {
        hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [{ host: "127.0.0.1", port: 15432 }] }),
        probe: async () => "postgres",
        dockerExec: docker.exec,
      },
      { roots: [live, extra], projects },
    );
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    const result = reply.result as DatabasesListResult;
    expect(result.machine.sources.find((s) => s.key === "host:postgres:15432")).not.toHaveProperty("credentialSource");
    await d.close();
  });

  it("lists unsupported compose services even when they publish no host port", async () => {
    const project = projectDir({
      "docker-compose.yml": [
        "services:",
        "  events:",
        "    image: bitnami/kafka:3",
        "  web:",
        "    image: nginx:alpine",
        "    ports:",
        '      - "8080:80"',
      ].join("\n"),
    });
    const projects = createProjects();
    projects.open(project);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }) }, { roots: [project], projects });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    const sources = (reply.result as DatabasesListResult).projects.sources;
    expect(sources).toContainEqual(
      expect.objectContaining({ key: `project:${project}:docker-compose.yml:events`, kind: "other", engine: "kafka", status: "unsupported", reason: "no_published_port" }),
    );
    expect(sources.some((s) => s.service === "web")).toBe(false);
    await d.close();
  });

  it("filters Projects to the daemon's allowed roots", async () => {
    const allowedProject = projectDir({ "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n    ports: [\"5432:5432\"]\n" });
    const outsideProject = projectDir({ "docker-compose.yml": "services:\n  db:\n    image: redis:7\n    ports: [\"6379:6379\"]\n" });
    const projects = createProjects();
    projects.open(allowedProject);
    projects.open(outsideProject);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }) }, { roots: [allowedProject], projects });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    const sources = (reply.result as DatabasesListResult).projects.sources;
    expect(sources.every((s) => s.projectCwd === allowedProject)).toBe(true);
    expect(sources.some((s) => s.projectCwd === outsideProject)).toBe(false);
    await d.close();
  });

  it("uses the compose project name, lists each compose file independently and marks NATS unsupported", async () => {
    const project = projectDir({
      "docker-compose.yml": [
        "name: Shop_Prod",
        "services:",
        "  db:",
        "    image: postgres:16",
        "    ports:",
        '      - "15432:5432"',
        "  events:",
        "    image: nats:2",
        "    ports:",
        '      - "24222:4222"',
      ].join("\n"),
      "docker-compose.override.yml": [
        "name: Shop_Prod",
        "services:",
        "  cache:",
        "    image: redis:7",
        "    ports:",
        '      - "16379:6379"',
      ].join("\n"),
    });
    const projects = createProjects();
    projects.open(project);
    const docker = fakeDocker([
      {
        name: "shop_prod-db-1",
        image: "postgres:16",
        ports: { "5432/tcp": [{ HostPort: "15432" }] },
        labels: { "com.docker.compose.project": "shop_prod", "com.docker.compose.service": "db" },
      },
    ]);
    const d = daemon(
      { hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }), dockerExec: docker.exec },
      { roots: [project], projects },
    );
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    const result = reply.result as DatabasesListResult;
    // The running container's compose identity matches the overridden project name, not the folder name.
    expect(result.machine.sources.find((s) => s.key === "compose:shop_prod:db")).toMatchObject({ kind: "postgres", port: 15432 });
    expect(result.projects.sources.find((s) => s.key === "compose:shop_prod:db")).toMatchObject({ composeRel: "docker-compose.yml", service: "db" });
    // Each compose file is listed independently: the override's own service is not merged into the base file.
    expect(result.projects.sources.find((s) => s.key === `project:${project}:docker-compose.override.yml:cache`)).toMatchObject({ kind: "redis", status: "not_running", port: 16379 });
    expect(result.projects.sources.find((s) => s.key === `project:${project}:docker-compose.yml:events`)).toMatchObject({ kind: "other", engine: "nats", status: "unsupported" });
    await d.close();
  });

  it("parses the common compose layout with zero-indent port and environment lists", async () => {
    const project = projectDir({
      "compose.yml": [
        "services:",
        "  db:",
        "    image: postgres:16",
        "    ports:",
        '    - "15432:5432"',
        "    environment:",
        "    - POSTGRES_PASSWORD=secret",
        "    - POSTGRES_USER=alice",
      ].join("\n"),
    });
    const projects = createProjects();
    projects.open(project);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }) }, { roots: [project], projects });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    expect((reply.result as DatabasesListResult).projects.sources).toEqual([
      expect.objectContaining({
        key: `project:${project}:compose.yml:db`,
        kind: "postgres",
        status: "not_running",
        port: 15432,
        hasPassword: true,
        credentialSource: "POSTGRES_PASSWORD",
      }),
    ]);
    await d.close();
  });

  it("discovers running Docker containers by image and published port and merges them with host services", async () => {
    const docker = fakeDocker([
      { name: "app-postgres", image: "postgres:16-alpine", ports: { "5432/tcp": [{ HostIp: "0.0.0.0", HostPort: "15432" }] } },
    ]);
    const d = daemon({
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [{ host: "127.0.0.1", port: 6379 }] }),
      probe: async () => "redis",
      dockerExec: docker.exec,
    });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    expect(reply.type).toBe("reply");
    if (reply.type !== "reply") throw new Error("expected a reply");
    const machine = (reply.result as DatabasesListResult).machine;
    expect(machine.status).toBe("ok");
    expect(machine.sources).toContainEqual({
      key: "docker:app-postgres",
      kind: "postgres",
      status: "reachable",
      host: "127.0.0.1",
      port: 15432,
      address: "127.0.0.1:15432",
      name: "app-postgres",
    });
    expect(machine.sources).toContainEqual({ key: "host:redis:6379", kind: "redis", status: "reachable", host: "127.0.0.1", port: 6379, address: "127.0.0.1:6379" });
    await d.close();
  });

  it("sets credential hints from known env names, marks password files missing, and never returns password values", async () => {
    const docker = fakeDocker([
      {
        name: "app-pg",
        image: "postgres:16",
        ports: { "5432/tcp": [{ HostPort: "55432" }] },
        env: ["POSTGRES_PASSWORD=pg-secret-value", "POSTGRES_USER=alice", "UNRELATED_SECRET=do-not-read"],
      },
      {
        name: "app-mysql",
        image: "mysql:8",
        ports: { "3306/tcp": [{ HostPort: "53306" }] },
        env: ["MYSQL_ROOT_PASSWORD_FILE=/run/secrets/mysql-root"],
      },
    ]);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }), dockerExec: docker.exec });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    expect(reply.type).toBe("reply");
    if (reply.type !== "reply") throw new Error("expected a reply");
    const result = reply.result as DatabasesListResult;
    expect(result.machine.sources).toContainEqual(
      expect.objectContaining({ key: "docker:app-pg", kind: "postgres", status: "reachable", hasPassword: true, credentialSource: "POSTGRES_PASSWORD" }),
    );
    expect(result.machine.sources).toContainEqual(
      expect.objectContaining({ key: "docker:app-mysql", kind: "mysql", status: "missing_credentials", hasPassword: false, credentialSource: "MYSQL_ROOT_PASSWORD_FILE" }),
    );
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("pg-secret-value");
    expect(serialized).not.toContain("do-not-read");
    expect(serialized).not.toContain("run/secrets/mysql-root");
    await d.close();
  });

  it("recognizes all five engines from image, compose labels, env and ports, and picks RabbitMQ 5672 over 15672", async () => {
    const docker = fakeDocker([
      {
        name: "pg",
        image: "postgres:16",
        ports: { "5432/tcp": [{ HostPort: "15432" }] },
        labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "db" },
      },
      { name: "mysql", image: "mariadb:11", ports: { "3306/tcp": [{ HostPort: "13306" }], "8080/tcp": [{ HostPort: "18080" }] } },
      { name: "redis", image: "redis:7", ports: { "6379/tcp": [{ HostPort: "16379" }] } },
      { name: "mongo", image: "bitnami/mongodb:7", ports: { "27017/tcp": [{ HostPort: "27017" }] } },
      {
        name: "rabbit",
        image: "rabbitmq:3-management",
        ports: { "15672/tcp": [{ HostPort: "25672" }], "5672/tcp": [{ HostPort: "25673" }] },
        labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "queue" },
      },
      { name: "custom-redis", image: "example/unknown:1", ports: { "6379/tcp": [{ HostIp: "::1", HostPort: "16380" }] }, env: ["REDIS_PASSWORD=secret"] },
    ]);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }), dockerExec: docker.exec });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    const sources = (reply.result as DatabasesListResult).machine.sources;
    expect(sources.map((s) => [s.key, s.kind, s.port])).toEqual([
      ["compose:shop:db", "postgres", 15432],
      ["compose:shop:queue", "rabbitmq", 25673],
      ["docker:custom-redis", "redis", 16380],
      ["docker:mongo", "mongodb", 27017],
      ["docker:mysql", "mysql", 13306],
      ["docker:redis", "redis", 16379],
    ]);
    expect(sources.find((s) => s.key === "compose:shop:queue")).toMatchObject({ kind: "rabbitmq", port: 25673, address: "127.0.0.1:25673" });
    expect(sources.find((s) => s.key === "docker:custom-redis")).toMatchObject({ host: "::1", address: "[::1]:16380" });
    expect(sources.some((s) => s.port === 25672)).toBe(false);
    await d.close();
  });

  it("marks containers without a published host port as unreachable and dedupes duplicate source keys", async () => {
    const docker = fakeDocker([
      { name: "private-pg", image: "postgres:16", ports: { "5432/tcp": null } },
      {
        name: "shop-api-1",
        image: "postgres:16",
        ports: { "5432/tcp": [{ HostPort: "15432" }] },
        labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "db" },
      },
      {
        name: "shop-api-2",
        image: "postgres:16",
        ports: { "5432/tcp": [{ HostPort: "25432" }] },
        labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "db" },
      },
    ]);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }), dockerExec: docker.exec });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    const sources = (reply.result as DatabasesListResult).machine.sources;
    expect(sources).toContainEqual(
      expect.objectContaining({ key: "docker:private-pg", kind: "postgres", status: "unreachable", reason: "no_published_port" }),
    );
    expect(sources.filter((s) => s.key === "compose:shop:db")).toHaveLength(1);
    expect(sources.map((s) => s.key).filter((k, i, a) => a.indexOf(k) !== i)).toEqual([]);
    await d.close();
  });

  it("prefers a reachable duplicate compose source over an unreachable one", async () => {
    const docker = fakeDocker([
      {
        name: "shop-db-a",
        image: "postgres:16",
        ports: { "5432/tcp": null },
        labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "db" },
      },
      {
        name: "shop-db-b",
        image: "postgres:16",
        ports: { "5432/tcp": [{ HostPort: "25432" }] },
        labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "db" },
      },
    ]);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }), dockerExec: docker.exec });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    expect((reply.result as DatabasesListResult).machine.sources).toEqual([
      expect.objectContaining({ key: "compose:shop:db", kind: "postgres", status: "reachable", port: 25432 }),
    ]);
    await d.close();
  });

  it("isolates Docker failures while keeping host-service results and reports Docker status", async () => {
    const cases = [
      { error: Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" }), status: "not_installed", text: /install/i },
      { error: new Error("permission denied while trying to connect to the Docker daemon socket"), status: "permission", text: /docker group|permission/i },
      {
        error: new Error("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"),
        status: "not_running",
        text: /start docker|not running/i,
      },
    ] as const;
    for (const c of cases) {
      const d = daemon({
        hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [{ host: "127.0.0.1", port: 6379 }] }),
        probe: async () => "redis",
        dockerExec: async () => {
          throw c.error;
        },
      });
      const req = await client(d);
      const reply = await req({ type: "databases.list" });
      if (reply.type !== "reply") throw new Error("expected a reply");
      const machine = (reply.result as DatabasesListResult).machine;
      expect(machine.status).toBe("ok");
      expect(machine.docker).toMatchObject({ status: c.status, error: expect.stringMatching(c.text) });
      expect(machine.sources).toContainEqual({ key: "host:redis:6379", kind: "redis", status: "reachable", host: "127.0.0.1", port: 6379, address: "127.0.0.1:6379" });
      await d.close();
    }
  });

  it("ignores a malformed or failed inspect for one container and still returns the rest", async () => {
    const docker = fakeDocker([
      { name: "bad", image: "postgres:16", ports: { "5432/tcp": [{ HostPort: "15432" }] } },
      { name: "good", image: "redis:7", ports: { "6379/tcp": [{ HostPort: "16379" }] } },
    ]);
    const exec = async (args: string[]) => {
      if (args[0] === "inspect" && args[1] === "bad") return { stdout: "not json" };
      if (args[0] === "inspect" && args[1] === "good") return docker.exec(args);
      return docker.exec(args);
    };
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }), dockerExec: exec });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    const machine = (reply.result as DatabasesListResult).machine;
    expect(machine.sources).toEqual([expect.objectContaining({ key: "docker:good", kind: "redis", status: "reachable" })]);
    expect(machine.docker).toMatchObject({ status: "ok", warnings: [expect.stringMatching(/bad.*Refresh/i)] });
    await d.close();
  });

  it("confirms an ambiguous published container port with the protocol probe before listing it", async () => {
    const docker = fakeDocker([
      { name: "mystery", image: "example/custom-db:1", ports: { "9999/tcp": [{ HostPort: "19999" }] } },
      { name: "unrelated", image: "example/web:1", ports: { "8080/tcp": [{ HostPort: "18080" }] } },
    ]);
    const probe = vi.fn(async (_host: string, port: number) => {
      if (port === 19999) return "postgres" as const;
      throw new Error("probe failed");
    });
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }), probe, dockerExec: docker.exec });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    const sources = (reply.result as DatabasesListResult).machine.sources;
    expect(sources).toEqual([expect.objectContaining({ key: "docker:mystery", kind: "postgres", status: "reachable", port: 19999 })]);
    await d.close();
  });

  it("does not guess a kind when multiple known service ports are published", async () => {
    const docker = fakeDocker([
      { name: "two-engines", image: "example/unknown:1", ports: { "5432/tcp": [{ HostPort: "25432" }], "6379/tcp": [{ HostPort: "26379" }] } },
    ]);
    const probe = vi.fn(async () => undefined);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }), probe, dockerExec: docker.exec });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    expect((reply.result as DatabasesListResult).machine.sources).toEqual([]);
    await d.close();
  });

  it("identifies a container from env hints alone and uses the MySQL default port when multiple are published", async () => {
    const docker = fakeDocker([
      {
        name: "env-only",
        image: "example/custom:1",
        ports: { "3306/tcp": [{ HostPort: "13306" }], "80/tcp": [{ HostPort: "18080" }] },
        env: ["MYSQL_DATABASE=app"],
      },
    ]);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }), dockerExec: docker.exec });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    expect((reply.result as DatabasesListResult).machine.sources).toEqual([
      expect.objectContaining({ key: "docker:env-only", kind: "mysql", status: "reachable", port: 13306, address: "127.0.0.1:13306" }),
    ]);
    await d.close();
  });

  it("uses compose labels as an identification clue when image and env are silent", async () => {
    const docker = fakeDocker([
      {
        name: "custom-cache",
        image: "example/custom:1",
        ports: { "1234/tcp": [{ HostPort: "11234" }] },
        labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "redis" },
      },
    ]);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }), dockerExec: docker.exec });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    expect((reply.result as DatabasesListResult).machine.sources).toEqual([
      expect.objectContaining({ key: "compose:shop:redis", kind: "redis", status: "reachable", port: 11234 }),
    ]);
    await d.close();
  });

  it("recognizes credential env prefixes and *_FILE variants without reading file contents", async () => {
    const docker = fakeDocker([
      {
        name: "pg-file",
        image: "postgres:16",
        ports: { "5432/tcp": [{ HostPort: "5432" }] },
        env: ["POSTGRES_PASSWORD_FILE=/run/secrets/pg"],
      },
      { name: "mysql-custom", image: "mysql:8", ports: { "3306/tcp": [{ HostPort: "3306" }] }, env: ["MYSQL_ROOT_PASSWORD=secret"] },
    ]);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }), dockerExec: docker.exec });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    expect((reply.result as DatabasesListResult).machine.sources).toEqual([
      expect.objectContaining({ key: "docker:mysql-custom", status: "reachable", hasPassword: true, credentialSource: "MYSQL_ROOT_PASSWORD" }),
      expect.objectContaining({ key: "docker:pg-file", status: "missing_credentials", hasPassword: false, credentialSource: "POSTGRES_PASSWORD_FILE" }),
    ]);
    await d.close();
  });

  it("recognizes MariaDB credential env names and avoids duplicate host entries for Docker-published ports", async () => {
    const docker = fakeDocker([
      {
        name: "mariadb",
        image: "mariadb:11",
        ports: { "3306/tcp": [{ HostIp: "0.0.0.0", HostPort: "3306" }] },
        env: ["MARIADB_ROOT_PASSWORD=secret"],
      },
    ]);
    const d = daemon({
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [{ host: "127.0.0.1", port: 3306 }] }),
      probe: async () => "mysql",
      dockerExec: docker.exec,
    });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    expect((reply.result as DatabasesListResult).machine.sources).toEqual([
      expect.objectContaining({
        key: "docker:mariadb",
        kind: "mysql",
        status: "reachable",
        port: 3306,
        hasPassword: true,
        credentialSource: "MARIADB_ROOT_PASSWORD",
      }),
    ]);
    await d.close();
  });

  it("avoids duplicate host entries when Docker publishes on IPv6 loopback and the host probe sees ::1", async () => {
    const docker = fakeDocker([
      {
        name: "mariadb",
        image: "mariadb:11",
        ports: { "3306/tcp": [{ HostIp: "0.0.0.0", HostPort: "3306" }, { HostIp: "::", HostPort: "3306" }] },
        env: ["MARIADB_ROOT_PASSWORD=secret"],
      },
    ]);
    const d = daemon({
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [{ host: "::1", port: 3306 }] }),
      probe: async () => "mysql",
      dockerExec: docker.exec,
    });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    expect((reply.result as DatabasesListResult).machine.sources).toEqual([
      expect.objectContaining({
        key: "docker:mariadb",
        kind: "mysql",
        status: "reachable",
        host: "127.0.0.1",
        port: 3306,
        address: "127.0.0.1:3306",
        hasPassword: true,
        credentialSource: "MARIADB_ROOT_PASSWORD",
      }),
    ]);
    await d.close();
  });

  it("uses the documented env prefixes to identify a container and its password", async () => {
    for (const [env, kind] of [
      [["POSTGRES_HOST_AUTH_METHOD=scram-sha-256"], "postgres"],
      [["MONGO_INITDB_DATABASE=app"], "mongodb"],
      [["RABBITMQ_DEFAULT_USER=alice"], "rabbitmq"],
      [["REDIS_ARGS=--appendonly yes"], "redis"],
    ] as const) {
      const docker = fakeDocker([{ name: `custom-${kind}`, image: "example/unknown", ports: { "9999/tcp": [{ HostPort: "19999" }] }, env: [...env] }]);
      const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }), dockerExec: docker.exec });
      const req = await client(d);
      const reply = await req({ type: "databases.list" });
      if (reply.type !== "reply") throw new Error("expected a reply");
      expect((reply.result as DatabasesListResult).machine.sources, kind).toEqual([expect.objectContaining({ key: `docker:custom-${kind}`, kind })]);
      await d.close();
    }
  });

  it("never treats a *_FILE variable as a password value", async () => {
    const docker = fakeDocker([
      {
        name: "pg-custom-file",
        image: "postgres:16",
        ports: { "5432/tcp": [{ HostPort: "5432" }] },
        env: ["POSTGRES_FOO_PASSWORD_FILE=/run/secrets/pg"],
      },
    ]);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }), dockerExec: docker.exec });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    expect((reply.result as DatabasesListResult).machine.sources).toEqual([
      expect.objectContaining({
        key: "docker:pg-custom-file",
        status: "missing_credentials",
        hasPassword: false,
        credentialSource: "POSTGRES_FOO_PASSWORD_FILE",
      }),
    ]);
    await d.close();
  });

  it("keeps the unpublished-port reason when a container also uses a password file", async () => {
    const docker = fakeDocker([{ name: "file-private", image: "redis:7", ports: { "6379/tcp": null }, env: ["REDIS_PASSWORD_FILE=/run/secrets/redis"] }]);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }), dockerExec: docker.exec });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    expect((reply.result as DatabasesListResult).machine.sources).toEqual([
      expect.objectContaining({
        key: "docker:file-private",
        kind: "redis",
        status: "unreachable",
        reason: "no_published_port",
        hasPassword: false,
        credentialSource: "REDIS_PASSWORD_FILE",
      }),
    ]);
    await d.close();
  });

  it("does not expose the RabbitMQ management port as a usable connection", async () => {
    const docker = fakeDocker([
      { name: "rabbit-admin", image: "rabbitmq:3-management", ports: { "15672/tcp": [{ HostPort: "25672" }] } },
    ]);
    const probe = vi.fn(async () => undefined);
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }), probe, dockerExec: docker.exec });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    expect((reply.result as DatabasesListResult).machine.sources).toEqual([
      expect.objectContaining({ key: "docker:rabbit-admin", kind: "rabbitmq", status: "unreachable", reason: "no_published_port" }),
    ]);
    await d.close();
  });

  it("identifies PostgreSQL, MySQL, Redis, MongoDB and RabbitMQ listeners by protocol handshake and omits non-databases including SSH", async () => {
    const servers: Server[] = [];
    const listen = async (onConnect: (socket: Socket) => void) => {
      const server = createServer((socket) => {
        socket.on("error", () => {});
        onConnect(socket);
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return (server.address() as AddressInfo).port;
    };
    const pg = await listen((socket) => {
      socket.once("data", () => socket.write("S"));
    });
    const mysql = await listen((socket) => {
      const greeting = Buffer.from([0x0a, 0x38, 0x2e, 0x30, 0x00]);
      const packet = Buffer.concat([Buffer.from([greeting.length, 0, 0, 0]), greeting]);
      socket.write(packet);
    });
    const redis = await listen((socket) => {
      socket.once("data", () => socket.write("+PONG\r\n"));
    });
    const mongo = await listen((socket) => {
      let buf = Buffer.alloc(0);
      socket.on("data", (data) => {
        buf = Buffer.concat([buf, typeof data === "string" ? Buffer.from(data) : data]);
        if (buf.length < 16 || buf.readInt32LE(12) !== 2013) return;
        const body = Buffer.from([0x0d, 0x00, 0x00, 0x00, 0x10, 0x6f, 0x6b, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]);
        const msg = Buffer.alloc(21 + body.length);
        msg.writeInt32LE(msg.length, 0);
        msg.writeInt32LE(1, 4);
        msg.writeInt32LE(0, 8);
        msg.writeInt32LE(2013, 12);
        msg.writeInt32LE(0, 16);
        msg[20] = 0;
        body.copy(msg, 21);
        socket.write(msg);
        buf = Buffer.alloc(0);
      });
    });
    const rabbit = await listen((socket) => socket.write(Buffer.from([0x41, 0x4d, 0x51, 0x50, 0x00, 0x00, 0x09, 0x01])));
    const http = await listen((socket) => socket.once("data", () => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n")));
    const ssh = await listen((socket) => socket.write("SSH-2.0-OpenSSH_9.6\r\n"));
    const silent = await listen(() => {});
    const ports = [pg, mysql, redis, mongo, rabbit, http, silent, ssh];
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: ports.map((port) => ({ host: "127.0.0.1", port })) }) });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    expect(reply.type).toBe("reply");
    if (reply.type !== "reply") throw new Error("expected a reply");
    const result = reply.result as { machine: { status: string; sources: { key: string; kind: string; status: string; host: string; port: number; address: string }[] }; projects: { status: string; sources: unknown[] } };
    expect(result.machine.status).toBe("ok");
    expect(result.machine.sources.map((s) => s.kind).sort()).toEqual(["mongodb", "mysql", "postgres", "rabbitmq", "redis"]);
    expect(result.machine.sources.some((s) => s.port === ssh)).toBe(false);
    for (const [kind, port] of [["postgres", pg], ["mysql", mysql], ["redis", redis], ["mongodb", mongo], ["rabbitmq", rabbit]] as const) {
      expect(result.machine.sources).toContainEqual({ key: `host:${kind}:${port}`, kind, status: "reachable", host: "127.0.0.1", port, address: `127.0.0.1:${port}` });
    }
    expect(JSON.stringify(result)).not.toMatch(/password|secret|credential/i);
    expect(result.projects).toEqual({ status: "ok", sources: [] });
    await d.close();
    for (const s of servers) s.close();
  });

  it("times out an unresponsive listener without delaying or dropping a healthy one", async () => {
    const silent = createServer(() => {});
    const redis = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => socket.write("+PONG\r\n"));
    });
    for (const s of [silent, redis]) await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
    const hangPort = (silent.address() as AddressInfo).port;
    const redisPort = (redis.address() as AddressInfo).port;
    const d = daemon({
      hostProbe: async () => ({
        status: "supported",
        platform: "linux",
        listeners: [
          { host: "127.0.0.1", port: hangPort },
          { host: "127.0.0.1", port: redisPort },
        ],
      }),
    });
    const req = await client(d);
    const started = Date.now();
    const reply = await req({ type: "databases.list" });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(reply).toMatchObject({ type: "reply", result: { machine: { status: "ok", sources: [{ kind: "redis", port: redisPort, status: "reachable" }] } } });
    await d.close();
    silent.close();
    redis.close();
  });

  it("bounds probe concurrency and keeps going when one probe fails", async () => {
    let active = 0;
    let peak = 0;
    const d = daemon({
      hostProbe: async () => ({
        status: "supported",
        platform: "linux",
        listeners: Array.from({ length: 20 }, (_, i) => ({ host: "127.0.0.1", port: 40000 + i })),
      }),
      probe: async (_host, port) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        if (port === 40005) throw new Error("probe failed");
        return port % 2 === 0 ? "postgres" : "redis";
      },
    });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    expect(peak).toBeLessThanOrEqual(8);
    expect(reply).toMatchObject({ type: "reply" });
    if (reply.type !== "reply") throw new Error("expected a reply");
    const sources = (reply.result as { machine: { sources: unknown[] } }).machine.sources;
    expect(sources).toHaveLength(19);
    await d.close();
  });

  it("reports a readable scan failure while keeping Projects empty", async () => {
    const d = daemon({
      hostProbe: async () => {
        throw new Error("cannot read listening sockets");
      },
    });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    expect(reply).toMatchObject({ type: "reply", result: { machine: { status: "error", error: "cannot read listening sockets", sources: [] }, projects: { status: "ok", sources: [] } } });
    await d.close();
  });

  it("reports unsupported for macOS and Windows without probing listeners", async () => {
    for (const platform of ["darwin", "win32"] as const) {
      const probe = vi.fn(async () => "redis" as const);
      const d = daemon({ hostProbe: async () => ({ status: "unsupported", platform }), probe });
      const req = await client(d);
      expect(await req({ type: "databases.list" })).toMatchObject({ type: "reply", result: { machine: { status: "unsupported", platform, sources: [] }, projects: { status: "ok", sources: [] } } });
      expect(probe).not.toHaveBeenCalled();
      await d.close();
    }
  });
});

describe("Linux /proc/net/tcp host probe", () => {
  it("keeps only LISTEN sockets, maps wildcard binds to loopback and skips Unix-only services", () => {
    const tcp = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:1538 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 0 100 0",
      "   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2 1 0 100 0",
      "   2: 00000000:0016 00000000:0000 01 00000000:00000000 00:00000000 00000000  1000        0 3 1 0 100 0",
    ].join("\n");
    const tcp6 = [
      "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 00000000000000000000000000000000:0CEA 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 0 100 0",
    ].join("\n");
    expect(parseProcNetTcp(tcp, tcp6)).toEqual([
      { host: "127.0.0.1", port: 5432 },
      { host: "127.0.0.1", port: 8080 },
      { host: "::1", port: 3306 },
    ]);
  });

  it("reports unsupported on macOS and Windows and ignores unreadable proc files", async () => {
    await expect(defaultHostProbe("darwin")).resolves.toEqual({ status: "unsupported", platform: "darwin" });
    await expect(defaultHostProbe("win32")).resolves.toEqual({ status: "unsupported", platform: "win32" });
    await expect(defaultHostProbe("linux", async () => Promise.reject(new Error("missing")))).resolves.toEqual({ status: "supported", platform: "linux", listeners: [] });
  });
});

describe("databases.connection and databases.forget", () => {
  const tailscale = (enabled = true) => ({
    tailscaleEnabled: enabled,
    tailscaleHostname: "hub.example.ts.net",
  });

  function fakeTailscale() {
    const started: { port: number; targetPort: number; stopped: boolean }[] = [];
    const tailscaleTcp = (port: number, targetPort: number) => {
      const entry = { port, targetPort, stopped: false };
      started.push(entry);
      return {
        stop: async () => {
          entry.stopped = true;
        },
      };
    };
    return { started, tailscaleTcp };
  }

  function fakeRelay() {
    const started: { port: number; closed: boolean; target: () => Promise<RelayTarget | undefined> }[] = [];
    const relay = async (port: number, target: () => Promise<RelayTarget | undefined>) => {
      const entry = { port, closed: false, target };
      started.push(entry);
      return {
        close: async () => {
          entry.closed = true;
        },
      };
    };
    return { started, relay };
  }

  const dockerPg = (hostPort: string, extra: { image?: string; env?: string[] } = {}) =>
    fakeDocker([
      {
        name: "app-pg",
        image: extra.image ?? "postgres:16",
        ports: { "5432/tcp": [{ HostIp: "0.0.0.0", HostPort: hostPort }] },
        env: extra.env ?? ["POSTGRES_USER=alice", "POSTGRES_PASSWORD=secret-value", "POSTGRES_DB=shop"],
      },
    ]);

  it("allocates a persistent endpoint only on connection, returns password only when requested, and persists 0600 JSON", async () => {
    const endpointFile = join(dir, `ep-${Math.random()}.json`);
    const ts = fakeTailscale();
    const rl = fakeRelay();
    const docker = dockerPg("15432");
    const d = daemon({
      ...tailscale(),
      endpointFile,
      tailscaleTcp: ts.tailscaleTcp,
      relay: rl.relay,
      dockerExec: docker.exec,
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
    });
    const req = await client(d);
    const connection = await req({ type: "databases.connection", sourceKey: "docker:app-pg" });
    expect(connection).toMatchObject({
      type: "reply",
      result: {
        descriptor: {
          sourceKey: "docker:app-pg",
          kind: "postgres",
          host: "127.0.0.1",
          port: 15432,
          user: "alice",
          database: "shop",
          endpoint: { host: "hub.example.ts.net", port: 15432, address: "hub.example.ts.net:15432" },
        },
      },
    });
    expect(JSON.stringify(connection)).not.toContain("secret-value");
    expect(ts.started).toEqual([{ port: 15432, targetPort: 15432, stopped: false }]);

    const withPassword = await req({ type: "databases.connection", sourceKey: "docker:app-pg", includePassword: true });
    expect(withPassword).toMatchObject({ type: "reply", result: { descriptor: { password: "secret-value", endpoint: { port: 15432 } } } });

    expect(JSON.parse(readFileSync(endpointFile, "utf8"))).toEqual({ version: 1, nextPort: 15433, endpoints: { "docker:app-pg": { port: 15432 } }, retired: [] });
    if (process.platform !== "win32") expect(statSync(endpointFile).mode & 0o777).toBe(0o600);
    const listed = await req({ type: "databases.list" });
    expect(listed).toMatchObject({
      type: "reply",
      result: {
        endpoints: [{ sourceKey: "docker:app-pg", state: { status: "allocated", port: 15432, address: "hub.example.ts.net:15432" } }],
        tailscale: { enabled: true, hostname: "hub.example.ts.net" },
      },
    });
    await d.stopAll();
    await d.close();
    expect(rl.started[0]!.closed).toBe(true);
    expect(ts.started[0]!.stopped).toBe(true);
  });

  it("returns distinct errors for unknown, unreachable, Tailscale disabled, and port range exhaustion", async () => {
    const docker = dockerPg("15432");
    const disabled = daemon({ ...tailscale(false), dockerExec: docker.exec, hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }) });
    const reqDisabled = await client(disabled);
    expect(await reqDisabled({ type: "databases.connection", sourceKey: "docker:app-pg" })).toMatchObject({ type: "error", code: "tailscale_disabled" });
    expect(await reqDisabled({ type: "databases.list" })).toMatchObject({
      type: "reply",
      result: { endpoints: [{ sourceKey: "docker:app-pg", state: { status: "unavailable", reason: "tailscale_disabled" } }] },
    });
    await disabled.close();

    const d = daemon({
      ...tailscale(),
      tailscaleTcp: () => ({ stop: async () => {} }),
      relay: async () => ({ close: async () => {} }),
      dockerExec: docker.exec,
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
    });
    const req = await client(d);
    expect(await req({ type: "databases.connection", sourceKey: "docker:nope" })).toMatchObject({ type: "error", code: "unknown_source" });
    const unreachableDocker = fakeDocker([
      { name: "app-pg", image: "postgres:16", ports: { "5432/tcp": null } },
    ]);
    await d.close();

    const unreachable = daemon({
      ...tailscale(),
      tailscaleTcp: () => ({ stop: async () => {} }),
      relay: async () => ({ close: async () => {} }),
      dockerExec: unreachableDocker.exec,
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
    });
    const reqUnreachable = await client(unreachable);
    expect(await reqUnreachable({ type: "databases.connection", sourceKey: "docker:app-pg" })).toMatchObject({ type: "error", code: "source_unreachable" });
    await unreachable.close();

    const endpointFile = join(dir, `exhausted-${Math.random()}.json`);
    // Seed a valid file where every port is retired: 15432..16383 inclusive.
    writeFileSync(endpointFile, JSON.stringify({ version: 1, nextPort: 15432, endpoints: {}, retired: Array.from({ length: 952 }, (_, i) => 15432 + i) }));
    const exhausted = daemon({
      ...tailscale(),
      endpointFile,
      tailscaleTcp: () => ({ stop: async () => {} }),
      relay: async () => ({ close: async () => {} }),
      dockerExec: docker.exec,
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
    });
    const reqExhausted = await client(exhausted);
    expect(await reqExhausted({ type: "databases.connection", sourceKey: "docker:app-pg" })).toMatchObject({ type: "error", code: "port_range_exhausted" });
    expect(await reqExhausted({ type: "databases.list" })).toMatchObject({
      type: "reply",
      result: { endpoints: [{ sourceKey: "docker:app-pg", state: { status: "unavailable", reason: "port_exhausted" } }] },
    });
    await exhausted.close();
  });

  it("forgets an endpoint, retires its port permanently, stops relay and watcher, and never reuses the port", async () => {
    const endpointFile = join(dir, `forget-${Math.random()}.json`);
    const ts = fakeTailscale();
    const rl = fakeRelay();
    const docker = fakeDocker([
      { name: "pg-a", image: "postgres:16", ports: { "5432/tcp": [{ HostPort: "15432" }] } },
      { name: "pg-b", image: "postgres:16", ports: { "5432/tcp": [{ HostPort: "15433" }] } },
    ]);
    const d = daemon({
      ...tailscale(),
      endpointFile,
      tailscaleTcp: ts.tailscaleTcp,
      relay: rl.relay,
      dockerExec: docker.exec,
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
    });
    const req = await client(d);
    expect(await req({ type: "databases.connection", sourceKey: "docker:pg-a" })).toMatchObject({ type: "reply", result: { descriptor: { endpoint: { port: 15432 } } } });
    expect(await req({ type: "databases.forget", sourceKey: "docker:pg-a" })).toMatchObject({ type: "reply", result: { sourceKey: "docker:pg-a", retiredPort: 15432 } });
    expect(rl.started[0]!.closed).toBe(true);
    expect(ts.started[0]!.stopped).toBe(true);
    expect(JSON.parse(readFileSync(endpointFile, "utf8"))).toMatchObject({ endpoints: {}, retired: [15432] });

    expect(await req({ type: "databases.forget", sourceKey: "docker:nope" })).toMatchObject({ type: "error", code: "unknown_source" });
    expect(await req({ type: "databases.connection", sourceKey: "docker:pg-b" })).toMatchObject({ type: "reply", result: { descriptor: { endpoint: { port: 15433 } } } });
    expect(await req({ type: "databases.connection", sourceKey: "docker:pg-a" })).toMatchObject({ type: "reply", result: { descriptor: { endpoint: { port: 15434 } } } });
    const stored = JSON.parse(readFileSync(endpointFile, "utf8"));
    expect(stored.retired).toEqual([15432]);
    expect(stored.endpoints["docker:pg-b"].port).toBe(15433);
    await d.close();
  });

  it("rebuilds saved relays and watchers on daemon startup and releases them on stopAll", async () => {
    const endpointFile = join(dir, `rebuild-${Math.random()}.json`);
    writeFileSync(endpointFile, JSON.stringify({ version: 1, nextPort: 15434, endpoints: { "docker:app-pg": { port: 15432 } }, retired: [] }));
    const ts = fakeTailscale();
    const rl = fakeRelay();
    const docker = dockerPg("15432");
    const d = daemon({
      ...tailscale(),
      endpointFile,
      tailscaleTcp: ts.tailscaleTcp,
      relay: rl.relay,
      dockerExec: docker.exec,
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
    });
    await vi.waitFor(() => expect(rl.started[0]).toMatchObject({ port: 15432, closed: false }));
    await vi.waitFor(() => expect(ts.started[0]).toMatchObject({ port: 15432, targetPort: 15432, stopped: false }));
    await d.stopAll();
    expect(rl.started[0]!.closed).toBe(true);
    expect(ts.started[0]!.stopped).toBe(true);
    await d.close();
  });

  it("isolates one endpoint watcher failure so other endpoints and the daemon keep working", async () => {
    const endpointFile = join(dir, `isolate-${Math.random()}.json`);
    const ts = fakeTailscale();
    const failingWatch = (port: number, targetPort: number) => {
      if (port === 15432) throw new Error("tailscale port 15432 in use");
      return ts.tailscaleTcp(port, targetPort);
    };
    const rl = fakeRelay();
    const docker = fakeDocker([
      { name: "pg-a", image: "postgres:16", ports: { "5432/tcp": [{ HostPort: "15432" }] } },
      { name: "pg-b", image: "postgres:16", ports: { "5432/tcp": [{ HostPort: "15433" }] } },
    ]);
    const d = daemon({
      ...tailscale(),
      endpointFile,
      tailscaleTcp: failingWatch,
      relay: rl.relay,
      dockerExec: docker.exec,
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
    });
    const req = await client(d);
    expect(await req({ type: "databases.connection", sourceKey: "docker:pg-a" })).toMatchObject({ type: "error", code: "endpoint_allocation_failed" });
    expect(await req({ type: "databases.list" })).toMatchObject({
      type: "reply",
      result: { endpoints: expect.arrayContaining([{ sourceKey: "docker:pg-a", state: { status: "unallocated" } }]) },
    });
    expect(await req({ type: "databases.connection", sourceKey: "docker:pg-b" })).toMatchObject({ type: "reply", result: { descriptor: { endpoint: { port: 15433 } } } });
    expect(ts.started).toMatchObject([{ port: 15433, targetPort: 15433 }]);
    expect(await req({ type: "databases.connection", sourceKey: "docker:pg-a" })).toMatchObject({ type: "reply", result: { descriptor: { endpoint: { port: 15434 } } } });
    expect(await req({ type: "databases.list" })).toMatchObject({ type: "reply" });
    await d.close();
  });

  it("isolates a relay bind conflict to that endpoint while other endpoints keep working", async () => {
    const endpointFile = join(dir, `relay-conflict-${Math.random()}.json`);
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(15432, "127.0.0.1", resolve));
    const watchers: number[] = [];
    const docker = fakeDocker([
      { name: "pg-a", image: "postgres:16", ports: { "5432/tcp": [{ HostPort: "15432" }] } },
      { name: "pg-b", image: "postgres:16", ports: { "5432/tcp": [{ HostPort: "15433" }] } },
    ]);
    const d = daemon({
      ...tailscale(),
      endpointFile,
      tailscaleTcp: (port) => (watchers.push(port), { stop: async () => {} }),
      dockerExec: docker.exec,
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
    });
    const req = await client(d);
    expect(await req({ type: "databases.connection", sourceKey: "docker:pg-a" })).toMatchObject({ type: "error", code: "endpoint_allocation_failed" });
    expect(await req({ type: "databases.connection", sourceKey: "docker:pg-b" })).toMatchObject({ type: "reply", result: { descriptor: { endpoint: { port: 15433 } } } });
    expect(watchers).toEqual([15433]);
    expect(await req({ type: "databases.list" })).toMatchObject({ type: "reply", result: { tailscale: { enabled: true } } });
    await d.stopAll();
    await d.close();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  });

  it("reports saved endpoint mappings when Tailscale is off so they can still be forgotten", async () => {
    const endpointFile = join(dir, `off-saved-${Math.random()}.json`);
    writeFileSync(endpointFile, JSON.stringify({ version: 1, nextPort: 15433, endpoints: { "docker:app-pg": { port: 15432 } }, retired: [] }));
    const docker = dockerPg("5432");
    const d = daemon({
      tailscaleEnabled: false,
      endpointFile,
      dockerExec: docker.exec,
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
    });
    const req = await client(d);
    expect(await req({ type: "databases.list" })).toMatchObject({
      type: "reply",
      result: {
        tailscale: { enabled: false },
        endpoints: [{ sourceKey: "docker:app-pg", state: { status: "allocated", port: 15432, active: false } }],
      },
    });
    expect(await req({ type: "databases.connection", sourceKey: "docker:app-pg" })).toMatchObject({ type: "error", code: "tailscale_disabled" });
    expect(await req({ type: "databases.forget", sourceKey: "docker:app-pg" })).toMatchObject({ type: "reply", result: { sourceKey: "docker:app-pg", retiredPort: 15432 } });
    expect(JSON.parse(readFileSync(endpointFile, "utf8"))).toMatchObject({ endpoints: {}, retired: [15432] });
    await d.close();
  });
});

describe("Remote browser Databases handoff", () => {
  it("lets a Remote browser list and connect without asking the daemon to open DBX", async () => {
    const runOpenExternal = vi.fn(async () => {});
    const d = createDaemon({
      webRoot: dir,
      roots: [dir],
      token,
      hostnames: ["box.tail1234.ts.net"],
      appSettings: createSettings({ file: join(dir, `s${Math.random()}.json`) }),
      openExternal: { run: runOpenExternal, editors: () => new Map() },
      databases: {
        tailscaleEnabled: true,
        tailscaleHostname: "hub.example.ts.net",
        endpointFile: join(dir, `data-endpoints-${Math.random()}.json`),
        dockerExec: fakeDocker([
          {
            name: "app-pg",
            image: "postgres:16",
            ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "15432" }] },
            env: ["POSTGRES_USER=alice", "POSTGRES_PASSWORD=secret-value", "POSTGRES_DB=shop"],
          },
        ]).exec,
        tailscaleTcp: () => ({ stop: async () => {} }),
        relay: async () => ({ close: async () => {} }),
        hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
      },
    });
    const req = await client(d, { host: "box.tail1234.ts.net" });
    const list = await req({ type: "databases.list" });
    expect(list).toMatchObject({ type: "reply", result: { machine: { sources: [{ key: "docker:app-pg" }] }, tailscale: { enabled: true, hostname: "hub.example.ts.net" } } });
    expect(JSON.stringify(list)).not.toContain("secret-value");
    const connection = await req({ type: "databases.connection", sourceKey: "docker:app-pg" });
    expect(connection).toMatchObject({
      type: "reply",
      result: { descriptor: { kind: "postgres", user: "alice", database: "shop", endpoint: { host: "hub.example.ts.net", port: 15432 } } },
    });
    expect(JSON.stringify(connection)).not.toContain("secret-value");
    const withPassword = await req({ type: "databases.connection", sourceKey: "docker:app-pg", includePassword: true });
    expect(withPassword).toMatchObject({ type: "reply", result: { descriptor: { password: "secret-value" } } });
    expect(runOpenExternal).not.toHaveBeenCalled();
    await d.stopAll();
    await d.close();
  });

  it("filters Remote Projects to allowed roots and hides saved out-of-roots endpoints from list, connection and forget", async () => {
    const allowedProject = projectDir({ "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n    ports: [\"5432:5432\"]\n" });
    const outsideProject = projectDir({ "docker-compose.yml": "services:\n  db:\n    image: redis:7\n    ports: [\"6379:6379\"]\n" });
    const projects = createProjects();
    projects.open(allowedProject);
    projects.open(outsideProject);
    const endpointFile = join(dir, `remote-roots-${Math.random()}.json`);
    const outsideKey = `project:${outsideProject}:docker-compose.yml:db`;
    writeFileSync(endpointFile, JSON.stringify({ version: 1, nextPort: 15434, endpoints: { [outsideKey]: { port: 15432 } }, retired: [] }));
    const d = createDaemon({
      webRoot: dir,
      roots: [allowedProject],
      token,
      hostnames: ["box.tail1234.ts.net"],
      projects,
      appSettings: createSettings({ file: join(dir, `s${Math.random()}.json`) }),
      databases: {
        tailscaleEnabled: true,
        tailscaleHostname: "hub.example.ts.net",
        endpointFile,
        tailscaleTcp: () => ({ stop: async () => {} }),
        relay: async () => ({ close: async () => {} }),
        hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
      },
    });
    const req = await client(d, { host: "box.tail1234.ts.net" });
    const list = await req({ type: "databases.list" });
    if (list.type !== "reply") throw new Error("expected a reply");
    const result = list.result as DatabasesListResult;
    expect(result.projects.sources.some((s) => s.projectCwd === allowedProject)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(outsideProject);
    expect(result.endpoints?.some((e) => e.sourceKey === outsideKey)).toBe(false);
    expect(await req({ type: "databases.connection", sourceKey: outsideKey })).toMatchObject({ type: "error", code: "unknown_source" });
    expect(await req({ type: "databases.connection", sourceKey: outsideKey, includePassword: true })).toMatchObject({ type: "error", code: "unknown_source" });
    expect(await req({ type: "databases.forget", sourceKey: outsideKey })).toMatchObject({ type: "error", code: "unknown_source" });
    expect(JSON.parse(readFileSync(endpointFile, "utf8"))).toMatchObject({ endpoints: { [outsideKey]: { port: 15432 } } });
    await d.stopAll();
    await d.close();
  });

  it("keeps saved endpoint mappings hidden for removed out-of-roots Projects without confusing a prefix-similar sibling path", async () => {
    const allowedProject = projectDir({ "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n    ports: [\"5432:5432\"]\n" });
    const outsideProject = `${allowedProject}-2`;
    mkdirSync(outsideProject, { recursive: true });
    writeFileSync(join(outsideProject, "docker-compose.yml"), "services:\n  db:\n    image: redis:7\n    ports: [\"6379:6379\"]\n");
    const projects = createProjects();
    projects.open(allowedProject);
    projects.open(outsideProject);
    projects.remove(outsideProject);
    const endpointFile = join(dir, `remote-removed-${Math.random()}.json`);
    const allowedKey = `project:${allowedProject}:docker-compose.yml:db`;
    const outsideKey = `project:${outsideProject}:docker-compose.yml:db`;
    writeFileSync(endpointFile, JSON.stringify({ version: 1, nextPort: 15434, endpoints: { [allowedKey]: { port: 15432 }, [outsideKey]: { port: 15433 } }, retired: [] }));
    const d = createDaemon({
      webRoot: dir,
      roots: [allowedProject],
      token,
      hostnames: ["box.tail1234.ts.net"],
      projects,
      appSettings: createSettings({ file: join(dir, `s${Math.random()}.json`) }),
      databases: {
        tailscaleEnabled: true,
        tailscaleHostname: "hub.example.ts.net",
        endpointFile,
        tailscaleTcp: () => ({ stop: async () => {} }),
        relay: async () => ({ close: async () => {} }),
        hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
      },
    });
    const req = await client(d, { host: "box.tail1234.ts.net" });
    const list = await req({ type: "databases.list" });
    if (list.type !== "reply") throw new Error("expected a reply");
    const result = list.result as DatabasesListResult;
    expect(result.endpoints?.some((e) => e.sourceKey === allowedKey)).toBe(true);
    expect(result.endpoints?.some((e) => e.sourceKey === outsideKey)).toBe(false);
    expect(JSON.stringify(result)).not.toContain(outsideProject);
    // The allowed Project source is visible (it fails on reachability, not on visibility).
    expect(await req({ type: "databases.connection", sourceKey: allowedKey })).toMatchObject({ type: "error", code: "source_unreachable" });
    expect(await req({ type: "databases.forget", sourceKey: allowedKey })).toMatchObject({ type: "reply", result: { sourceKey: allowedKey, retiredPort: 15432 } });
    // The removed out-of-roots Project stays invisible and its mapping is untouched.
    expect(await req({ type: "databases.connection", sourceKey: outsideKey })).toMatchObject({ type: "error", code: "unknown_source" });
    expect(await req({ type: "databases.connection", sourceKey: outsideKey, includePassword: true })).toMatchObject({ type: "error", code: "unknown_source" });
    expect(await req({ type: "databases.forget", sourceKey: outsideKey })).toMatchObject({ type: "error", code: "unknown_source" });
    expect(JSON.parse(readFileSync(endpointFile, "utf8"))).toMatchObject({ endpoints: { [outsideKey]: { port: 15433 } } });
    await d.stopAll();
    await d.close();
  });

  it("rejects missing-token, wrong-token and forged-Origin WebSocket upgrades while an authenticated Remote browser connects", async () => {
    const d = createDaemon({
      webRoot: dir,
      roots: [dir],
      token,
      hostnames: ["box.tail1234.ts.net"],
      appSettings: createSettings({ file: join(dir, `s${Math.random()}.json`) }),
      databases: { hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }) },
    });
    try {
      if (!d.listening) await new Promise<void>((resolve) => d.listen(0, "127.0.0.1", resolve));
      const port = (d.address() as AddressInfo).port;
      const origin = `http://127.0.0.1:${port}`;
      expect(await upgradeAttempt(d, { headers: { origin }, protocols: [WS_PROTOCOL] })).toBe(401);
      expect(await upgradeAttempt(d, { headers: { origin }, protocols: [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}wrong-token`] })).toBe(401);
      expect(await upgradeAttempt(d, { headers: { origin: "http://evil.example" } })).toBe(403);
      expect(await upgradeAttempt(d, { headers: { origin } })).toBe("open");
      const remote = await client(d, { host: "box.tail1234.ts.net" });
      expect(await remote({ type: "databases.list" })).toMatchObject({ type: "reply", result: { machine: { status: "ok" } } });
    } finally {
      await d.close();
    }
  });

  it("lets Host-local and Remote browsers list and allocate identically; Remote cannot launch Hub apps through fs.openExternal or machine.openExternal", async () => {
    const runOpenExternal = vi.fn(async () => {});
    const project = projectDir({ "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n    ports: [\"5432:5432\"]\n" });
    writeFileSync(join(project, "notes.txt"), "hello");
    const projects = createProjects();
    projects.open(project);
    const d = createDaemon({
      webRoot: dir,
      roots: [project],
      token,
      hostnames: ["box.tail1234.ts.net"],
      projects,
      appSettings: createSettings({ file: join(dir, `s${Math.random()}.json`) }),
      openExternal: { run: runOpenExternal, editors: () => new Map([["code", { cli: "/bin/code" }]]) },
      databases: {
        tailscaleEnabled: true,
        tailscaleHostname: "hub.example.ts.net",
        endpointFile: join(dir, `handoff-${Math.random()}.json`),
        dockerExec: fakeDocker([
          {
            name: "app-pg",
            image: "postgres:16",
            ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "15432" }] },
            env: ["POSTGRES_USER=alice", "POSTGRES_PASSWORD=secret-value", "POSTGRES_DB=shop"],
          },
        ]).exec,
        tailscaleTcp: () => ({ stop: async () => {} }),
        relay: async () => ({ close: async () => {} }),
        hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
      },
    });
    const local = await client(d);
    const remote = await client(d, { host: "box.tail1234.ts.net" });
    for (const [label, req] of [
      ["Host-local", local],
      ["Remote", remote],
    ] as const) {
      const list = await req({ type: "databases.list" });
      expect(list, label).toMatchObject({ type: "reply", result: { machine: { sources: [{ key: "docker:app-pg" }] }, tailscale: { enabled: true } } });
      expect(JSON.stringify(list), label).not.toContain("secret-value");
      const connection = await req({ type: "databases.connection", sourceKey: "docker:app-pg" });
      expect(connection, label).toMatchObject({
        type: "reply",
        result: { descriptor: { kind: "postgres", user: "alice", database: "shop", endpoint: { host: "hub.example.ts.net", port: 15432 } } },
      });
      expect(JSON.stringify(connection), label).not.toContain("secret-value");
    }
    expect(runOpenExternal).not.toHaveBeenCalled();
    expect(await local({ type: "fs.openExternal", path: join(project, "notes.txt"), cwd: project, with: "code" })).toMatchObject({ type: "reply", result: {} });
    expect(runOpenExternal).toHaveBeenCalled();
    runOpenExternal.mockClear();
    expect(await remote({ type: "fs.openExternal", path: join(project, "notes.txt"), cwd: project, with: "code" })).toMatchObject({ type: "error", code: "not_local" });
    expect(await remote({ type: "machine.openExternal", side: "local", path: join(project, "notes.txt"), with: "code" })).toMatchObject({ type: "error", code: "not_local" });
    expect(runOpenExternal).not.toHaveBeenCalled();
    await d.stopAll();
    await d.close();
  });

  it("routes databases.* for a Side to that Side's own sources; Hub-local sources stay separate (ADR-0048)", async () => {
    const sideRoot = projectDir({ "docker-compose.yml": "services:\n  side_db:\n    image: redis:7\n    ports: [\"6379:6379\"]\n" });
    const sideProjects = createProjects();
    sideProjects.open(sideRoot);
    const side = inProcessDatabaseSide({}, { roots: [sideRoot], projects: sideProjects });
    const sideSides = createSides({ targets: [wslSide("Ubuntu")], spawn: () => side.proc, discoverMs: 0, discover: async () => [], posixLocal: true });
    const d = createDaemon({
      webRoot: dir,
      roots: [dir],
      token,
      appSettings: createSettings({ file: join(dir, `s${Math.random()}.json`) }),
      sides: sideSides,
      databases: {
        tailscaleEnabled: true,
        tailscaleHostname: "hub.example.ts.net",
        endpointFile: join(dir, `side-${Math.random()}.json`),
        dockerExec: fakeDocker([{ name: "hub-pg", image: "postgres:16", ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "15432" }] } }]).exec,
        tailscaleTcp: () => ({ stop: async () => {} }),
        relay: async () => ({ close: async () => {} }),
        hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
      },
    });
    try {
      const req = await client(d);
      expect(await req({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
      const sideKey = `project:${sideRoot}:docker-compose.yml:side_db`;
      const list = await req({ type: "databases.list", side: "wsl:Ubuntu" });
      if (list.type !== "reply") throw new Error("expected a reply");
      const result = list.result as DatabasesListResult;
      expect(result.projects.sources.map((s) => s.key)).toContain(sideKey);
      expect(result.machine.sources.map((s) => s.key)).not.toContain("docker:hub-pg");
      expect(await req({ type: "databases.connection", side: "wsl:Ubuntu", sourceKey: "docker:hub-pg" })).toMatchObject({ type: "error", code: "unknown_source" });
      expect(await req({ type: "databases.connection", side: "wsl:Ubuntu", sourceKey: sideKey })).toMatchObject({ type: "error", code: "source_unreachable" });
      expect(await req({ type: "databases.forget", side: "wsl:Ubuntu", sourceKey: "docker:hub-pg" })).toMatchObject({ type: "error", code: "unknown_source" });
      const forwarded = side.frames.flatMap((line) => {
        try {
          const f = JSON.parse(line) as { m?: { type?: string } };
          return f.m ? [f.m] : [];
        } catch {
          return [];
        }
      });
      expect(forwarded.some((m) => m.type === "databases.list")).toBe(true);
      expect(forwarded.some((m) => m.type === "databases.list" && "side" in m)).toBe(false);
    } finally {
      side.proc.kill();
      await side.side.stopAll().catch(() => {});
      sideSides.close();
      await d.stopAll();
      await d.close();
    }
  });

  it("never puts a discovered password in list replies, errors, daemon logs or the endpoint store; only explicit includePassword replies carry it", async () => {
    const password = "px-9f3a-secret-value";
    const endpointFile = join(dir, `credential-${Math.random()}.json`);
    const logs: string[] = [];
    const spy = (level: "log" | "warn" | "error") =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logs.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
      });
    const spies = [spy("log"), spy("warn"), spy("error")];
    const d = createDaemon({
      webRoot: dir,
      roots: [dir],
      token,
      hostnames: ["box.tail1234.ts.net"],
      appSettings: createSettings({ file: join(dir, `s${Math.random()}.json`) }),
      databases: {
        tailscaleEnabled: true,
        tailscaleHostname: "hub.example.ts.net",
        endpointFile,
        dockerExec: fakeDocker([
          {
            name: "app-pg",
            image: "postgres:16",
            ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "15432" }] },
            env: ["POSTGRES_USER=alice", `POSTGRES_PASSWORD=${password}`, "POSTGRES_DB=shop"],
          },
          {
            name: "app-bad",
            image: "postgres:16",
            ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "15433" }] },
            env: ["POSTGRES_USER=alice", `POSTGRES_PASSWORD=${password}`, "POSTGRES_DB=shop"],
          },
        ]).exec,
        tailscaleTcp: () => ({ stop: async () => {} }),
        relay: async (port) => {
          if (port === 15433) throw new Error("bind failed");
          return { close: async () => {} };
        },
        hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
      },
    });
    try {
      const req = await client(d, { host: "box.tail1234.ts.net" });
      const list = await req({ type: "databases.list" });
      expect(JSON.stringify(list)).not.toContain(password);
      const plain = await req({ type: "databases.connection", sourceKey: "docker:app-pg" });
      expect(JSON.stringify(plain)).not.toContain(password);
      const relayFailure = await req({ type: "databases.connection", sourceKey: "docker:app-bad" });
      expect(relayFailure).toMatchObject({ type: "error", code: "endpoint_allocation_failed" });
      expect(JSON.stringify(relayFailure)).not.toContain(password);
      const wrong = await req({ type: "databases.connection", sourceKey: "docker:missing", includePassword: true });
      expect(wrong).toMatchObject({ type: "error", code: "unknown_source" });
      expect(JSON.stringify(wrong)).not.toContain(password);
      const explicit = await req({ type: "databases.connection", sourceKey: "docker:app-pg", includePassword: true });
      expect(explicit).toMatchObject({ type: "reply", result: { descriptor: { password } } });
      await req({ type: "databases.forget", sourceKey: "docker:app-pg" });
      expect(readFileSync(endpointFile, "utf8")).not.toContain(password);
      expect(logs.join("\n")).not.toContain(password);
    } finally {
      for (const s of spies) s.mockRestore();
      await d.stopAll();
      await d.close();
    }
  });
});

describe("Data endpoint loopback relay", () => {
  function tcpEchoServer(prefix: string): Promise<{ port: number; close: () => Promise<void> }> {
    return new Promise((resolve, reject) => {
      const sockets = new Set<Socket>();
      const srv = createServer((sock) => {
        sockets.add(sock);
        sock.on("close", () => sockets.delete(sock));
        sock.on("error", () => {});
        sock.write(prefix);
        sock.on("data", (chunk) => sock.write(Buffer.concat([Buffer.from("echo:"), Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])));
      });
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        resolve({
          port: (srv.address() as AddressInfo).port,
          close: () =>
            new Promise<void>((done) => {
              for (const s of sockets) s.destroy();
              srv.close(() => done());
            }),
        });
      });
    });
  }

  function dial(port: number): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const sock = createConnection({ host: "127.0.0.1", port });
      sock.once("connect", () => resolve(sock));
      sock.once("error", reject);
    });
  }

  function readUntil(sock: Socket, needle: string): Promise<string> {
    return new Promise((resolve, reject) => {
      let buf = "";
      const onData = (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes(needle)) {
          sock.off("data", onData);
          resolve(buf);
        }
      };
      sock.on("data", onData);
      sock.once("error", reject);
      setTimeout(() => reject(new Error(`timed out waiting for ${needle}; got ${buf}`)), 2000).unref();
    });
  }

  it("resolves the current Docker published port on every new connection and pipes both ways", async () => {
    const endpointFile = join(dir, `relay-${Math.random()}.json`);
    let publishedPort = 15432;
    const dockerExec = async (args: string[]) => {
      if (args[0] === "ps") return { stdout: "app-pg\n" };
      if (args[0] === "inspect") {
        return {
          stdout: JSON.stringify([
            {
              Name: "/app-pg",
              State: { Running: true },
              Config: { Image: "postgres:16", Env: ["POSTGRES_PASSWORD=secret"], Labels: {} },
              NetworkSettings: { Ports: { "5432/tcp": [{ HostIp: "0.0.0.0", HostPort: String(publishedPort) }] } },
            },
          ]),
        };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };
    const first = await tcpEchoServer("one:");
    const second = await tcpEchoServer("two:");
    publishedPort = first.port;
    const d = daemon({
      tailscaleEnabled: true,
      tailscaleHostname: "hub.example.ts.net",
      endpointFile,
      tailscaleTcp: () => ({ stop: async () => {} }),
      dockerExec,
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
    });
    const req = await client(d);
    const reply = await req({ type: "databases.connection", sourceKey: "docker:app-pg" });
    if (reply.type !== "reply") throw new Error("expected reply");
    const endpointPort = (reply.result as { descriptor: { endpoint: { port: number } } }).descriptor.endpoint.port;

    const a = await dial(endpointPort);
    const bannerA = await readUntil(a, "one:");
    a.write("ping");
    expect(await readUntil(a, "echo:ping")).toContain("echo:ping");
    a.destroy();

    publishedPort = second.port;
    const b = await dial(endpointPort);
    const bannerB = await readUntil(b, "two:");
    b.write("pong");
    expect(await readUntil(b, "echo:pong")).toContain("echo:pong");
    b.destroy();
    expect(bannerA).toContain("one:");
    expect(bannerB).toContain("two:");

    await d.stopAll();
    await d.close();
    await first.close();
    await second.close();
  });

  it("reaches a host service bound to 0.0.0.0 or 127.0.0.1 through the fixed loopback endpoint", async () => {
    const services = [
      { host: "127.0.0.1", prefix: "loopback:" },
      { host: "0.0.0.0", prefix: "wildcard:" },
    ];
    for (const service of services) {
      const server = await new Promise<{ port: number; close: () => Promise<void> }>((resolve, reject) => {
        const sockets = new Set<Socket>();
        const srv = createServer((sock) => {
          sockets.add(sock);
          sock.on("close", () => sockets.delete(sock));
          sock.on("error", () => {});
          sock.write(service.prefix);
          sock.on("data", (chunk) => sock.write(Buffer.concat([Buffer.from("echo:"), Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])));
        });
        srv.once("error", reject);
        srv.listen(0, service.host, () => {
          resolve({
            port: (srv.address() as AddressInfo).port,
            close: () => new Promise<void>((done) => (sockets.forEach((s) => s.destroy()), srv.close(() => done()))),
          });
        });
      });
      const endpointFile = join(dir, `host-relay-${Math.random()}.json`);
      const d = daemon({
        tailscaleEnabled: true,
        tailscaleHostname: "hub.example.ts.net",
        endpointFile,
        tailscaleTcp: () => ({ stop: async () => {} }),
        hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [{ host: service.host, port: server.port }] }),
        probe: async () => "postgres",
      });
      const req = await client(d);
      const reply = await req({ type: "databases.connection", sourceKey: `host:postgres:${server.port}` });
      if (reply.type !== "reply") throw new Error("expected reply");
      const endpointPort = (reply.result as { descriptor: { endpoint: { port: number } } }).descriptor.endpoint.port;
      const sock = await dial(endpointPort);
      expect(await readUntil(sock, service.prefix)).toContain(service.prefix);
      sock.write("hi");
      expect(await readUntil(sock, "echo:hi")).toContain("echo:hi");
      sock.destroy();
      await d.stopAll();
      await d.close();
      await server.close();
    }
  });

  it("keeps a saved endpoint through a restart and allocates only after an explicit connection", async () => {
    const endpointFile = join(dir, `restart-${Math.random()}.json`);
    const watchers: { port: number; stopped: boolean }[] = [];
    const tailscaleTcp = (port: number) => {
      const entry = { port, stopped: false };
      watchers.push(entry);
      return { stop: async () => void (entry.stopped = true) };
    };
    const docker = fakeDocker([{ name: "app-pg", image: "postgres:16", ports: { "5432/tcp": [{ HostPort: "5432" }] } }]);
    const common = {
      tailscaleEnabled: true,
      tailscaleHostname: "hub.example.ts.net",
      endpointFile,
      tailscaleTcp,
      relay: async () => ({ close: async () => {} }),
      dockerExec: docker.exec,
      hostProbe: async () => ({ status: "supported" as const, platform: "linux" as const, listeners: [] }),
    };
    const d1 = daemon(common);
    const req1 = await client(d1);
    expect(await req1({ type: "databases.list" })).toMatchObject({
      type: "reply",
      result: { endpoints: [{ sourceKey: "docker:app-pg", state: { status: "unallocated" } }] },
    });
    expect(existsSync(endpointFile)).toBe(false);
    expect(await req1({ type: "databases.connection", sourceKey: "docker:app-pg" })).toMatchObject({ type: "reply", result: { descriptor: { endpoint: { port: 15432 } } } });
    await d1.stopAll();
    await d1.close();

    const d2 = daemon(common);
    await vi.waitFor(() => expect(watchers.filter((w) => !w.stopped)).toHaveLength(1));
    expect(watchers.filter((w) => !w.stopped)[0]!.port).toBe(15432);
    const req2 = await client(d2);
    expect(await req2({ type: "databases.list" })).toMatchObject({
      type: "reply",
      result: { endpoints: [{ sourceKey: "docker:app-pg", state: { status: "allocated", port: 15432 } }] },
    });
    await d2.stopAll();
    await d2.close();
  });

  it("discovers sources and lists unallocated endpoints when Tailscale is off", async () => {
    const docker = fakeDocker([{ name: "app-pg", image: "postgres:16", ports: { "5432/tcp": [{ HostPort: "5432" }] } }]);
    const d = daemon({
      tailscaleEnabled: false,
      dockerExec: docker.exec,
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
    });
    const req = await client(d);
    expect(await req({ type: "databases.list" })).toMatchObject({
      type: "reply",
      result: {
        machine: { status: "ok", sources: [{ key: "docker:app-pg" }] },
        tailscale: { enabled: false },
        endpoints: [{ sourceKey: "docker:app-pg", state: { status: "unavailable", reason: "tailscale_disabled" } }],
      },
    });
    await d.close();
  });
});

describe("databases.connection host and Docker details", () => {
  it("returns structured host descriptors without reading system config passwords and supports host endpoints", async () => {
    const endpointFile = join(dir, `host-${Math.random()}.json`);
    const watchers: number[] = [];
    const d = daemon({
      tailscaleEnabled: true,
      tailscaleHostname: "hub.example.ts.net",
      endpointFile,
      tailscaleTcp: (port) => (watchers.push(port), { stop: async () => {} }),
      relay: async () => ({ close: async () => {} }),
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [{ host: "127.0.0.1", port: 5432 }] }),
      probe: async () => "postgres",
    });
    const req = await client(d);
    expect(await req({ type: "databases.connection", sourceKey: "host:postgres:5432" })).toMatchObject({
      type: "reply",
      result: {
        descriptor: {
          sourceKey: "host:postgres:5432",
          kind: "postgres",
          host: "127.0.0.1",
          port: 5432,
          endpoint: { host: "hub.example.ts.net", port: 15432 },
        },
      },
    });
    expect(watchers).toEqual([15432]);
    await d.stopAll();
    await d.close();
  });

  it("reads Docker connection details while respecting password-file and unknown env variables", async () => {
    const docker = fakeDocker([
      {
        name: "mongo",
        image: "mongo:7",
        ports: { "27017/tcp": [{ HostPort: "27017" }] },
        env: ["MONGO_INITDB_ROOT_USERNAME=root", "MONGO_INITDB_ROOT_PASSWORD=mongo-secret", "MONGO_INITDB_DATABASE=admin", "UNRELATED=hide-me"],
      },
      {
        name: "rabbit",
        image: "rabbitmq:3",
        ports: { "5672/tcp": [{ HostPort: "5672" }] },
        env: ["RABBITMQ_DEFAULT_USER=alice", "RABBITMQ_DEFAULT_PASS=rabbit-secret", "RABBITMQ_DEFAULT_VHOST=/prod"],
      },
      {
        name: "mariadb-file",
        image: "mariadb:11",
        ports: { "3306/tcp": [{ HostPort: "3306" }] },
        env: ["MARIADB_ROOT_PASSWORD_FILE=/run/secrets/root"],
      },
    ]);
    const d = daemon({
      tailscaleEnabled: true,
      tailscaleHostname: "hub.example.ts.net",
      tailscaleTcp: () => ({ stop: async () => {} }),
      relay: async () => ({ close: async () => {} }),
      dockerExec: docker.exec,
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
    });
    const req = await client(d);
    const mongoNoPw = await req({ type: "databases.connection", sourceKey: "docker:mongo" });
    expect(mongoNoPw).toMatchObject({
      type: "reply",
      result: { descriptor: { kind: "mongodb", user: "root", database: "admin" } },
    });
    expect(JSON.stringify(mongoNoPw)).not.toContain("mongo-secret");
    expect(JSON.stringify(mongoNoPw)).not.toContain("hide-me");
    const mongoPw = await req({ type: "databases.connection", sourceKey: "docker:mongo", includePassword: true });
    expect(mongoPw).toMatchObject({ type: "reply", result: { descriptor: { password: "mongo-secret" } } });
    const rabbit = await req({ type: "databases.connection", sourceKey: "docker:rabbit" });
    expect(rabbit).toMatchObject({ type: "reply", result: { descriptor: { kind: "rabbitmq", user: "alice", vhost: "/prod" } } });
    expect(JSON.stringify(rabbit)).not.toContain("rabbit-secret");
    const filePw = await req({ type: "databases.connection", sourceKey: "docker:mariadb-file", includePassword: true });
    expect(filePw).toMatchObject({ type: "reply", result: { descriptor: { kind: "mysql" } } });
    expect(JSON.stringify(filePw)).not.toContain("run/secrets/root");
    expect(JSON.stringify(filePw)).not.toContain('"password"');
    await d.close();
  });

  it("uses Project compose details for connection descriptors and keeps Project keys intact", async () => {
    const project = projectDir({
      "docker-compose.yml": [
        "services:",
        "  db:",
        "    image: postgres:16",
        "    ports:",
        '      - "5432:5432"',
        "    environment:",
        "      POSTGRES_USER: alice",
        "      POSTGRES_PASSWORD: compose-secret",
        "      POSTGRES_DB: shop",
      ].join("\n"),
    });
    const projects = createProjects();
    projects.open(project);
    const d = daemon(
      {
        tailscaleEnabled: true,
        tailscaleHostname: "hub.example.ts.net",
        tailscaleTcp: () => ({ stop: async () => {} }),
        relay: async () => ({ close: async () => {} }),
        hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
      },
      { roots: [project], projects },
    );
    const req = await client(d);
    const key = `project:${project}:docker-compose.yml:db`;
    const listed = await req({ type: "databases.list" });
    expect(listed).toMatchObject({ type: "reply", result: { projects: { sources: [{ key, kind: "postgres" }] } } });
    expect(JSON.stringify(listed)).not.toContain("compose-secret");
    expect(await req({ type: "databases.connection", sourceKey: key })).toMatchObject({
      type: "error",
      code: "source_unreachable",
    });
    await d.close();
  });
});

describe("Side Databases (ADR-0048)", () => {
  function tcpEcho(prefix: string): Promise<{ port: number; close: () => Promise<void> }> {
    return new Promise((resolve, reject) => {
      const sockets = new Set<Socket>();
      const srv = createServer((sock) => {
        sockets.add(sock);
        sock.on("close", () => sockets.delete(sock));
        sock.on("error", () => {});
        sock.write(prefix);
        sock.on("data", (chunk) => sock.write(Buffer.concat([Buffer.from("echo:"), Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])));
      });
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const address = srv.address() as AddressInfo;
        resolve({
          port: address.port,
          close: () =>
            new Promise<void>((done) => {
              for (const s of sockets) s.destroy();
              srv.close(() => done());
            }),
        });
      });
    });
  }
  function dial(port: number): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const sock = createConnection({ host: "127.0.0.1", port });
      sock.once("connect", () => resolve(sock));
      sock.once("error", reject);
    });
  }
  function readUntil(sock: Socket, needle: string): Promise<string> {
    return new Promise((resolve, reject) => {
      let buf = "";
      const onData = (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes(needle)) {
          sock.off("data", onData);
          resolve(buf);
        }
      };
      sock.on("data", onData);
      sock.once("error", reject);
      setTimeout(() => reject(new Error(`timed out waiting for ${needle}; got ${buf}`)), 3000).unref();
    });
  }
  function makeHub(sideProc: SideProcess, databases: Parameters<typeof createDaemon>[0]["databases"], opts: { hostnames?: string[]; sides?: Partial<Parameters<typeof createSides>[0]> } = {}) {
    const sides = createSides({ targets: [wslSide("Ubuntu")], spawn: () => sideProc, discover: async () => [], discoverMs: 0, posixLocal: true, ...opts.sides });
    const d = createDaemon({
      webRoot: dir,
      roots: [dir],
      token,
      ...(opts.hostnames ? { hostnames: opts.hostnames } : {}),
      appSettings: createSettings({ file: join(dir, `hub-s-${Math.random()}.json`) }),
      sides,
      databases: {
        hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
        dockerExec: async () => ({ stdout: "" }),
        ...databases,
      },
    });
    return { d, sides };
  }

  it("serves a Side's sources, allocates a Hub endpoint per target/source key and relays bytes through the Side pipe to the Side target on every connection", async () => {
    const first = await tcpEcho("side1:");
    const second = await tcpEcho("side2:");
    const sideEndpointFile = join(dir, `side-data-endpoints-${Math.random()}.json`);
    const hubEndpointFile = join(dir, `hub-data-endpoints-${Math.random()}.json`);
    let sidePort = first.port;
    let sideRunning = true;
    const sideDocker = (args: string[]) =>
      fakeDocker(
        sideRunning
          ? [
              {
                name: "app-pg",
                image: "postgres:16",
                ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: String(sidePort) }] },
                env: ["POSTGRES_USER=sideuser", "POSTGRES_PASSWORD=side-secret", "POSTGRES_DB=sidedb"],
              },
            ]
          : [],
      ).exec(args);
    const side = inProcessDatabaseSide({
      tailscaleEnabled: false,
      endpointFile: sideEndpointFile,
      dockerExec: sideDocker,
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
    });
    const hubDocker = fakeDocker([
      {
        name: "app-pg",
        image: "postgres:16",
        ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "15432" }] },
        env: ["POSTGRES_USER=hubuser", "POSTGRES_PASSWORD=hub-secret", "POSTGRES_DB=hubdb"],
      },
    ]);
    const { d, sides } = makeHub(side.proc, {
      tailscaleEnabled: true,
      tailscaleHostname: "hub.example.ts.net",
      endpointFile: hubEndpointFile,
      dockerExec: hubDocker.exec,
      tailscaleTcp: () => ({ stop: async () => {} }),
    }, { hostnames: ["box.tail1234.ts.net"] });
    try {
      const req = await client(d);
      expect(await req({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });

      // Per-target list and sources: the same source key exists on the Hub and on a Side, each list shows only its target.
      const sideList = await req({ type: "databases.list", side: "wsl:Ubuntu" });
      if (sideList.type !== "reply") throw new Error("expected a reply");
      expect(sideList).toMatchObject({
        result: {
          machine: { status: "ok", sources: [expect.objectContaining({ key: "docker:app-pg", port: first.port, status: "reachable" })] },
          endpoints: [{ sourceKey: "docker:app-pg", state: { status: "unallocated" } }],
          tailscale: { enabled: true, hostname: "hub.example.ts.net" },
        },
      });
      expect(JSON.stringify(sideList)).not.toContain("side-secret");
      const localList = await req({ type: "databases.list" });
      expect(localList).toMatchObject({ type: "reply", result: { machine: { sources: [expect.objectContaining({ key: "docker:app-pg", address: "127.0.0.1:15432" })] } } });

      const sideConn = await req({ type: "databases.connection", side: "wsl:Ubuntu", sourceKey: "docker:app-pg" });
      expect(sideConn).toMatchObject({
        type: "reply",
        result: {
          descriptor: {
            sourceKey: "docker:app-pg",
            kind: "postgres",
            host: "127.0.0.1",
            port: first.port,
            user: "sideuser",
            database: "sidedb",
            endpoint: { host: "hub.example.ts.net", port: 15432, address: "hub.example.ts.net:15432" },
          },
        },
      });
      expect(JSON.stringify(sideConn)).not.toContain("side-secret");
      expect(JSON.parse(readFileSync(hubEndpointFile, "utf8"))).toEqual({
        version: 1,
        nextPort: 15433,
        endpoints: { "side:wsl%3AUbuntu:docker:app-pg": { port: 15432 } },
        retired: [],
      });
      expect(existsSync(sideEndpointFile)).toBe(false);

      // Hub-local allocation keeps its bare source key and never collides with the Side's endpoint mapping.
      const localConn = await req({ type: "databases.connection", sourceKey: "docker:app-pg" });
      expect(localConn).toMatchObject({ type: "reply", result: { descriptor: { user: "hubuser", database: "hubdb", endpoint: { host: "hub.example.ts.net", port: 15433 } } } });
      expect(JSON.parse(readFileSync(hubEndpointFile, "utf8")).endpoints).toEqual({
        "side:wsl%3AUbuntu:docker:app-pg": { port: 15432 },
        "docker:app-pg": { port: 15433 },
      });
      expect(await req({ type: "databases.list" })).toMatchObject({
        type: "reply",
        result: { endpoints: [{ sourceKey: "docker:app-pg", state: expect.objectContaining({ status: "allocated", port: 15433 }) }] },
      });
      expect(await req({ type: "databases.list", side: "wsl:Ubuntu" })).toMatchObject({
        type: "reply",
        result: { endpoints: [{ sourceKey: "docker:app-pg", state: expect.objectContaining({ status: "allocated", port: 15432 }) }] },
      });
      const withPassword = await req({ type: "databases.connection", side: "wsl:Ubuntu", sourceKey: "docker:app-pg", includePassword: true });
      expect(withPassword).toMatchObject({ type: "reply", result: { descriptor: { password: "side-secret", endpoint: { port: 15432 } } } });
      expect(JSON.stringify(await req({ type: "databases.connection", side: "wsl:Ubuntu", sourceKey: "docker:app-pg" }))).not.toContain("side-secret");

      // A browser TCP connection to the Hub endpoint is relayed through the Side pipe to the Side's current target.
      const a = await dial(15432);
      expect(await readUntil(a, "side1:")).toContain("side1:");
      a.write("ping");
      expect(await readUntil(a, "echo:ping")).toContain("echo:ping");
      a.destroy();

      // The Side resolves the source target on every new connection: a changed Docker published port is followed.
      sidePort = second.port;
      const b = await dial(15432);
      expect(await readUntil(b, "side2:")).toContain("side2:");
      b.write("pong");
      expect(await readUntil(b, "echo:pong")).toContain("echo:pong");
      b.destroy();

      // A Remote browser lists/connects to the Side through the same Hub endpoint address (no Side-exposed port or Tailscale).
      const remote = await client(d, { host: "box.tail1234.ts.net" });
      expect(await remote({ type: "databases.list", side: "wsl:Ubuntu" })).toMatchObject({
        type: "reply",
        result: { machine: { sources: [expect.objectContaining({ key: "docker:app-pg" })] }, tailscale: { enabled: true } },
      });
      expect(await remote({ type: "databases.connection", side: "wsl:Ubuntu", sourceKey: "docker:app-pg" })).toMatchObject({
        type: "reply",
        result: { descriptor: { endpoint: { host: "hub.example.ts.net", port: 15432 } } },
      });
      expect(JSON.stringify(await remote({ type: "databases.connection", side: "wsl:Ubuntu", sourceKey: "docker:app-pg" }))).not.toContain("side-secret");

      // Forget clears only the Hub mapping/relay and retires the port; the Side source and the Hub-local mapping stay.
      expect(await req({ type: "databases.forget", side: "wsl:Ubuntu", sourceKey: "docker:app-pg" })).toMatchObject({ type: "reply", result: { sourceKey: "docker:app-pg", retiredPort: 15432 } });
      const storeAfterForget = JSON.parse(readFileSync(hubEndpointFile, "utf8"));
      expect(storeAfterForget.endpoints).toEqual({ "docker:app-pg": { port: 15433 } });
      expect(storeAfterForget.retired).toEqual([15432]);
      const sideListAfter = await req({ type: "databases.list", side: "wsl:Ubuntu" });
      expect(sideListAfter).toMatchObject({ type: "reply", result: { machine: { sources: [expect.objectContaining({ key: "docker:app-pg" })] }, endpoints: [{ sourceKey: "docker:app-pg", state: { status: "unallocated" } }] } });
      expect(await req({ type: "databases.list" })).toMatchObject({ type: "reply", result: { endpoints: [{ sourceKey: "docker:app-pg", state: { status: "allocated", port: 15433 } }] } });
      // The retired port is never handed out again.
      expect(await req({ type: "databases.connection", side: "wsl:Ubuntu", sourceKey: "docker:app-pg" })).toMatchObject({ type: "reply", result: { descriptor: { endpoint: { port: 15434 } } } });

      // A connection to an allocated endpoint whose Side source disappeared closes without data.
      sideRunning = false;
      const gone = await dial(15434);
      const closed = new Promise<void>((resolve) => {
        if (gone.destroyed) return resolve();
        gone.once("close", () => resolve());
        gone.once("end", () => resolve());
        gone.once("error", () => resolve());
        gone.resume();
      });
      await Promise.race([closed, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("endpoint stayed open")), 3000))]);

      const frames = side.frames.join("");
      expect(frames).toContain('"type":"databases.list"');
      expect(frames).toContain('"op":"open"');
    } finally {
      side.proc.kill();
      await side.side.stopAll().catch(() => {});
      sides.close();
      await d.stopAll();
      await d.close();
      await first.close();
      await second.close();
    }
  });

  it("relays a large payload in both directions byte-for-byte in order", async () => {
    const expected = Buffer.alloc(192 * 1024);
    for (let i = 0; i < expected.length; i++) expected[i] = (i * 31 + 7) & 0xff;
    const received: Buffer[] = [];
    let receivedBytes = 0;
    let resolveEcho: (() => void) | undefined;
    const echoDone = new Promise<void>((resolve) => (resolveEcho = resolve));
    const echo = createServer((sock) => {
      sock.on("error", () => {});
      sock.on("data", (chunk) => sock.write(chunk));
    });
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const echoPort = (echo.address() as AddressInfo).port;
    const sideEndpointFile = join(dir, `side-data-endpoints-${Math.random()}.json`);
    const hubEndpointFile = join(dir, `hub-data-endpoints-${Math.random()}.json`);
    const side = inProcessDatabaseSide({
      tailscaleEnabled: false,
      endpointFile: sideEndpointFile,
      dockerExec: fakeDocker([
        {
          name: "app-pg",
          image: "postgres:16",
          ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: String(echoPort) }] },
          env: ["POSTGRES_USER=sideuser", "POSTGRES_PASSWORD=side-secret", "POSTGRES_DB=sidedb"],
        },
      ]).exec,
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
    });
    const { d, sides } = makeHub(
      side.proc,
      {
        tailscaleEnabled: true,
        tailscaleHostname: "hub.example.ts.net",
        endpointFile: hubEndpointFile,
        dockerExec: fakeDocker([]).exec,
        tailscaleTcp: () => ({ stop: async () => {} }),
      },
      { hostnames: ["box.tail1234.ts.net"] },
    );
    try {
      const req = await client(d);
      expect(await req({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
      const conn = await req({ type: "databases.connection", side: "wsl:Ubuntu", sourceKey: "docker:app-pg" });
      if (conn.type !== "reply") throw new Error("expected a connection reply");
      const endpointPort = (conn.result as { descriptor: { endpoint: { port: number } } }).descriptor.endpoint.port;
      const sock = await dial(endpointPort);
      sock.on("data", (chunk: Buffer | string) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        received.push(buf);
        receivedBytes += buf.length;
        if (receivedBytes >= expected.length) resolveEcho?.();
      });
      for (let offset = 0; offset < expected.length; offset += 16 * 1024) sock.write(expected.subarray(offset, offset + 16 * 1024));
      await Promise.race([echoDone, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("relay payload timed out")), 5000))]);
      expect(Buffer.concat(received).equals(expected)).toBe(true);
      sock.destroy();
    } finally {
      side.proc.kill();
      await side.side.stopAll().catch(() => {});
      sides.close();
      await d.stopAll();
      await d.close();
      await new Promise<void>((resolve) => echo.close(() => resolve()));
    }
  });

  it("filters Side Project sources and saved Side mappings by the Side's roots for Host-local and Remote browsers; Forget keeps out-of-roots mappings", async () => {
    const sideRoot = realpathSync(mkdtempSync(join(tmpdir(), "side-roots-")));
    const shop = join(sideRoot, "shop");
    mkdirSync(shop, { recursive: true });
    writeFileSync(join(shop, "docker-compose.yml"), "services:\n  db:\n    image: postgres:16\n    ports: [\"5432:5432\"]\n");
    const outside = projectDir({ "docker-compose.yml": "services:\n  bad:\n    image: redis:7\n    ports: [\"6379:6379\"]\n" });
    const sideProjects = createProjects();
    sideProjects.open(shop);
    sideProjects.open(outside);
    const side = inProcessDatabaseSide({}, { roots: [sideRoot], projects: sideProjects });
    const allowedKey = `project:${shop}:docker-compose.yml:db`;
    const outsideKey = `project:${outside}:docker-compose.yml:bad`;
    const endpointFile = join(dir, `side-roots-endpoints-${Math.random()}.json`);
    const storeKey = (key: string) => `side:wsl%3AUbuntu:${key}`;
    writeFileSync(
      endpointFile,
      JSON.stringify({ version: 1, nextPort: 15436, endpoints: { [storeKey(allowedKey)]: { port: 15434 }, [storeKey(outsideKey)]: { port: 15435 } }, retired: [] }),
    );
    const { d, sides } = makeHub(side.proc, {
      tailscaleEnabled: true,
      tailscaleHostname: "hub.example.ts.net",
      endpointFile,
      tailscaleTcp: () => ({ stop: async () => {} }),
      relay: async () => ({ close: async () => {} }),
    }, { hostnames: ["box.tail1234.ts.net"] });
    try {
      const req = await client(d, { host: "box.tail1234.ts.net" });
      expect(await req({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
      const list = await req({ type: "databases.list", side: "wsl:Ubuntu" });
      if (list.type !== "reply") throw new Error("expected a reply");
      const result = list.result as DatabasesListResult;
      expect(result.projects.sources.map((s) => s.key)).toEqual([allowedKey]);
      expect(result.endpoints).toEqual([{ sourceKey: allowedKey, state: expect.objectContaining({ status: "allocated", port: 15434 }) }]);
      expect(result.endpoints?.some((e) => e.sourceKey === outsideKey)).toBe(false);
      expect(JSON.stringify(result)).not.toContain(outside);
      expect(await req({ type: "databases.connection", side: "wsl:Ubuntu", sourceKey: allowedKey })).toMatchObject({ type: "error", code: "source_unreachable" });
      expect(await req({ type: "databases.connection", side: "wsl:Ubuntu", sourceKey: outsideKey })).toMatchObject({ type: "error", code: "unknown_source" });
      expect(await req({ type: "databases.connection", side: "wsl:Ubuntu", sourceKey: outsideKey, includePassword: true })).toMatchObject({ type: "error", code: "unknown_source" });
      expect(await req({ type: "databases.forget", side: "wsl:Ubuntu", sourceKey: outsideKey })).toMatchObject({ type: "error", code: "unknown_source" });
      expect(JSON.parse(readFileSync(endpointFile, "utf8"))).toMatchObject({ endpoints: { [storeKey(allowedKey)]: { port: 15434 }, [storeKey(outsideKey)]: { port: 15435 } } });
      expect(await req({ type: "databases.forget", side: "wsl:Ubuntu", sourceKey: allowedKey })).toMatchObject({ type: "reply", result: { sourceKey: allowedKey, retiredPort: 15434 } });
      const stored = JSON.parse(readFileSync(endpointFile, "utf8"));
      expect(stored.endpoints).toEqual({ [storeKey(outsideKey)]: { port: 15435 } });
      expect(stored.retired).toEqual([15434]);
      const after = await req({ type: "databases.list", side: "wsl:Ubuntu" });
      expect(after).toMatchObject({ type: "reply", result: { projects: { sources: [expect.objectContaining({ key: allowedKey })] }, endpoints: [{ sourceKey: allowedKey, state: { status: "unavailable", reason: "unreachable" } }] } });
      expect(JSON.stringify(after)).not.toContain(outside);
    } finally {
      side.proc.kill();
      await side.side.stopAll().catch(() => {});
      sides.close();
      await d.stopAll();
      await d.close();
    }
  });

  it("reports side_not_ready, unknown_side and bad_side_reply without affecting Hub-local databases", async () => {
    const scripted = (): SideProcess => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const exit = new EventEmitter();
      let buf = "";
      stdin.on("data", (d) => {
        buf += d;
        const parts = buf.split("\n");
        buf = parts.pop()!;
        for (const line of parts) {
          const f = JSON.parse(line) as { c?: number; m?: { reqId?: string } };
          if (f.m?.reqId) stdout.write(JSON.stringify({ c: f.c, m: { type: "reply", reqId: f.m.reqId, result: {} } }) + "\n");
        }
      });
      stdout.write(JSON.stringify({ ready: true, schema: [2, 2], version: "1.0.0" }) + "\n");
      return { stdin, stdout, stderr: new PassThrough(), kill: () => {}, on: (event, listener) => exit.on(event, listener) };
    };
    const { d, sides } = makeHub(scripted(), {
      tailscaleEnabled: true,
      tailscaleHostname: "hub.example.ts.net",
      endpointFile: join(dir, `bad-side-${Math.random()}.json`),
      dockerExec: fakeDocker([{ name: "hub-pg", image: "postgres:16", ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "5432" }] } }]).exec,
      tailscaleTcp: () => ({ stop: async () => {} }),
      relay: async () => ({ close: async () => {} }),
    });
    try {
      const req = await client(d);
      expect(await req({ type: "databases.list", side: "wsl:Ubuntu" })).toMatchObject({ type: "error", code: "side_not_ready" });
      expect(await req({ type: "databases.list", side: "wsl:Nope" })).toMatchObject({ type: "error", code: "unknown_side" });
      expect(await req({ type: "databases.list" })).toMatchObject({ type: "reply", result: { machine: { sources: [expect.objectContaining({ key: "docker:hub-pg" })] } } });
      expect(await req({ type: "databases.list", side: "local" })).toMatchObject({ type: "reply", result: { machine: { sources: [expect.objectContaining({ key: "docker:hub-pg" })] } } });
      expect(await req({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
      expect(await req({ type: "databases.list", side: "wsl:Ubuntu" })).toMatchObject({ type: "error", code: "bad_side_reply" });
      expect(await req({ type: "databases.connection", side: "wsl:Ubuntu", sourceKey: "docker:hub-pg" })).toMatchObject({ type: "error", code: "bad_side_reply" });
      expect(await req({ type: "databases.forget", side: "wsl:Ubuntu", sourceKey: "docker:hub-pg" })).toMatchObject({ type: "error", code: "bad_side_reply" });
      expect(await req({ type: "databases.list" })).toMatchObject({ type: "reply", result: { machine: { sources: [expect.objectContaining({ key: "docker:hub-pg" })] } } });
    } finally {
      sides.close();
      await d.stopAll();
      await d.close();
    }
  });

  it("rebuilds a saved Side endpoint relay at startup and resolves the Side target when a browser connects", async () => {
    const echo = await tcpEcho("saved:");
    const side = inProcessDatabaseSide({
      tailscaleEnabled: false,
      dockerExec: fakeDocker([
        { name: "app-pg", image: "postgres:16", ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: String(echo.port) }] }, env: ["POSTGRES_USER=alice", "POSTGRES_PASSWORD=secret", "POSTGRES_DB=db"] },
      ]).exec,
    });
    const endpointFile = join(dir, `saved-side-endpoints-${Math.random()}.json`);
    writeFileSync(endpointFile, JSON.stringify({ version: 1, nextPort: 15433, endpoints: { "side:wsl%3AUbuntu:docker:app-pg": { port: 15432 } }, retired: [] }));
    const watchers: number[] = [];
    const { d, sides } = makeHub(side.proc, {
      tailscaleEnabled: true,
      tailscaleHostname: "hub.example.ts.net",
      endpointFile,
      tailscaleTcp: (port: number) => (watchers.push(port), { stop: async () => {} }),
    });
    try {
      await vi.waitFor(() => expect(watchers).toEqual([15432]));
      const req = await client(d);
      expect(await req({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
      expect(await req({ type: "databases.list", side: "wsl:Ubuntu" })).toMatchObject({
        type: "reply",
        result: { endpoints: [{ sourceKey: "docker:app-pg", state: expect.objectContaining({ status: "allocated", port: 15432 }) }] },
      });
      const sock = await dial(15432);
      expect(await readUntil(sock, "saved:")).toContain("saved:");
      sock.write("ok");
      expect(await readUntil(sock, "echo:ok")).toContain("echo:ok");
      sock.destroy();
    } finally {
      side.proc.kill();
      await side.side.stopAll().catch(() => {});
      sides.close();
      await d.stopAll();
      await d.close();
      await echo.close();
    }
  });

  it("Remove Side clears its Hub endpoint mappings, stops its relays/watchers and retires its ports; Hub-local mappings stay", async () => {
    const side = inProcessDatabaseSide({
      tailscaleEnabled: false,
      dockerExec: fakeDocker([
        { name: "app-pg", image: "postgres:16", ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "15432" }] }, env: ["POSTGRES_USER=sideuser", "POSTGRES_PASSWORD=side-secret", "POSTGRES_DB=sidedb"] },
      ]).exec,
    });
    const hubDocker = fakeDocker([{ name: "hub-pg", image: "postgres:16", ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "15433" }] } }]);
    const endpointFile = join(dir, `remove-side-endpoints-${Math.random()}.json`);
    const relayed: number[] = [];
    const relayClosed: number[] = [];
    const watched: number[] = [];
    const stopped: number[] = [];
    const { d, sides } = makeHub(side.proc, {
      tailscaleEnabled: true,
      tailscaleHostname: "hub.example.ts.net",
      endpointFile,
      dockerExec: hubDocker.exec,
      hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
      relay: async (port) => (relayed.push(port), { close: async () => { relayClosed.push(port); } }),
      tailscaleTcp: (port) => (watched.push(port), { stop: async () => { stopped.push(port); } }),
    });
    try {
      const req = await client(d);
      expect(await req({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
      expect(await req({ type: "databases.connection", side: "wsl:Ubuntu", sourceKey: "docker:app-pg" })).toMatchObject({ type: "reply", result: { descriptor: { endpoint: { port: 15432 } } } });
      expect(await req({ type: "databases.connection", sourceKey: "docker:hub-pg" })).toMatchObject({ type: "reply", result: { descriptor: { endpoint: { port: 15433 } } } });
      expect(JSON.parse(readFileSync(endpointFile, "utf8"))).toEqual({
        version: 1,
        nextPort: 15434,
        endpoints: { "side:wsl%3AUbuntu:docker:app-pg": { port: 15432 }, "docker:hub-pg": { port: 15433 } },
        retired: [],
      });
      expect(relayed).toEqual(expect.arrayContaining([15432, 15433]));
      expect(watched).toEqual(expect.arrayContaining([15432, 15433]));

      expect(await req({ type: "side.remove", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply", result: {} });
      expect(JSON.parse(readFileSync(endpointFile, "utf8"))).toEqual({
        version: 1,
        nextPort: 15434,
        endpoints: { "docker:hub-pg": { port: 15433 } },
        retired: [15432],
      });
      expect(relayClosed).toContain(15432);
      expect(stopped).toContain(15432);
      expect(relayClosed).not.toContain(15433);
      expect(stopped).not.toContain(15433);

      expect(await req({ type: "databases.list" })).toMatchObject({ type: "reply", result: { endpoints: [{ sourceKey: "docker:hub-pg", state: expect.objectContaining({ status: "allocated", port: 15433 }) }] } });
      expect(await req({ type: "side.list" })).toMatchObject({ type: "reply", result: { sides: [{ id: "local" }] } });
      expect(await req({ type: "databases.list", side: "wsl:Ubuntu" })).toMatchObject({ type: "error", code: "side_not_ready" });
    } finally {
      side.proc.kill();
      await side.side.stopAll().catch(() => {});
      sides.close();
      await d.stopAll();
      await d.close();
    }
  });

  it("Self cleanup during side.discover clears that Side's Hub endpoint mappings/relays/watchers and retires ports; Hub-local mappings, labels and project overrides stay", async () => {
    const FP_SELF = "c".repeat(64);
    const side = inProcessDatabaseSide({
      tailscaleEnabled: false,
      dockerExec: fakeDocker([
        { name: "app-pg", image: "postgres:16", ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "15432" }] }, env: ["POSTGRES_USER=sideuser", "POSTGRES_PASSWORD=side-secret", "POSTGRES_DB=sidedb"] },
      ]).exec,
    });
    const hubDocker = fakeDocker([{ name: "hub-pg", image: "postgres:16", ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "15433" }] } }]);
    const endpointFile = join(dir, `self-side-endpoints-${Math.random()}.json`);
    const relayClosed: number[] = [];
    const watched: number[] = [];
    const stopped: number[] = [];
    const { d, sides } = makeHub(
      side.proc,
      {
        tailscaleEnabled: true,
        tailscaleHostname: "hub.example.ts.net",
        endpointFile,
        dockerExec: hubDocker.exec,
        hostProbe: async () => ({ status: "supported", platform: "linux", listeners: [] }),
        relay: async (port) => ({ close: async () => { relayClosed.push(port); } }),
        tailscaleTcp: (port) => (watched.push(port), { stop: async () => { stopped.push(port); } }),
      },
      { sides: { candidates: async () => [wslSide("Ubuntu")], handshake: async () => ({ fingerprint: FP_SELF, platform: "linux", hostname: "hubbox" }), selfFingerprint: async () => FP_SELF } },
    );
    try {
      const req = await client(d);
      expect(await req({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
      expect(await req({ type: "databases.connection", side: "wsl:Ubuntu", sourceKey: "docker:app-pg" })).toMatchObject({ type: "reply", result: { descriptor: { endpoint: { port: 15432 } } } });
      expect(await req({ type: "databases.connection", sourceKey: "docker:hub-pg" })).toMatchObject({ type: "reply", result: { descriptor: { endpoint: { port: 15433 } } } });
      expect(
        await req({
          type: "settings.set",
          patch: {
            labels: { projects: {}, sides: { "wsl:Ubuntu": { name: "Lab" } } },
            projects: { overrides: { "wsl:Ubuntu": { "/work/remote": { cli: "codex" } } } },
          },
        }),
      ).toMatchObject({ type: "reply" });
      expect(JSON.parse(readFileSync(endpointFile, "utf8"))).toEqual({
        version: 1,
        nextPort: 15434,
        endpoints: { "side:wsl%3AUbuntu:docker:app-pg": { port: 15432 }, "docker:hub-pg": { port: 15433 } },
        retired: [],
      });

      expect(await req({ type: "side.discover" })).toMatchObject({ type: "reply", result: { candidates: [] } });
      expect(JSON.parse(readFileSync(endpointFile, "utf8"))).toEqual({
        version: 1,
        nextPort: 15434,
        endpoints: { "docker:hub-pg": { port: 15433 } },
        retired: [15432],
      });
      expect(watched).toEqual(expect.arrayContaining([15432, 15433]));
      expect(stopped).toContain(15432);
      expect(stopped).not.toContain(15433);
      expect(relayClosed).toContain(15432);
      expect(relayClosed).not.toContain(15433);
      expect(await req({ type: "side.list" })).toMatchObject({ type: "reply", result: { sides: [{ id: "local" }] } });
      expect(await req({ type: "databases.list" })).toMatchObject({ type: "reply", result: { endpoints: [{ sourceKey: "docker:hub-pg", state: expect.objectContaining({ status: "allocated", port: 15433 }) }] } });
      const settings = await req({ type: "settings.get" });
      expect(settings).toMatchObject({
        type: "reply",
        result: {
          settings: {
            labels: { sides: { "wsl:Ubuntu": { name: "Lab" } } },
            projects: { overrides: { "wsl:Ubuntu": { "/work/remote": { cli: "codex" } } } },
          },
        },
      });
    } finally {
      side.proc.kill();
      await side.side.stopAll().catch(() => {});
      sides.close();
      await d.stopAll();
      await d.close();
    }
  });
});


describe("Side database relay backpressure", () => {
  function fakeClient(writeOk = true) {
    const client: any = new EventEmitter();
    client.destroyed = false;
    client.paused = 0;
    client.resumed = 0;
    client.written = [] as Buffer[];
    client.writeOk = writeOk;
    client.pause = vi.fn(() => {
      client.paused++;
    });
    client.resume = vi.fn(() => {
      client.resumed++;
    });
    client.write = vi.fn((buf: Buffer) => {
      client.written.push(Buffer.from(buf));
      return client.writeOk;
    });
    client.destroy = vi.fn(() => {
      if (client.destroyed) return;
      client.destroyed = true;
      client.emit("close");
    });
    return client;
  }

  it("pauses the browser TCP source while the Side pipe is backpressured and resumes it on drain, preserving bytes in order", async () => {
    const frames: any[] = [];
    let buf = "";
    let auto = true;
    const pending: (() => void)[] = [];
    const stdout = new PassThrough();
    const stdin = new Writable({
      highWaterMark: 64,
      write(chunk, _enc, cb) {
        buf += String(chunk);
        const lines = buf.split("\n");
        buf = lines.pop()!;
        for (const line of lines) {
          if (!line) continue;
          const f = JSON.parse(line);
          frames.push(f);
          if (f.db?.op === "open") stdout.write(JSON.stringify({ db: { r: f.db.r, ok: true } }) + "\n");
        }
        if (auto) cb();
        else pending.push(() => cb());
      },
    });
    const exit = new EventEmitter();
    stdout.write(JSON.stringify({ ready: true, schema: [2, 2], version: "1.0.0" }) + "\n");
    const proc: SideProcess = { stdin, stdout, stderr: new PassThrough(), kill: () => exit.emit("exit", 0), on: (e, l) => exit.on(e, l) };
    const s = createSides({ targets: [wslSide("Ubuntu")], posixLocal: true, discoverMs: 0, discover: async () => [], spawn: () => proc });
    try {
      await s.start("wsl:Ubuntu");
      auto = false;
      const client = fakeClient();
      await s.connectDatabaseRelay("wsl:Ubuntu", "source", client as unknown as Socket);
      const payload = Buffer.alloc(100 * 1024);
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 17) & 0xff;
      client.emit("data", payload);
      await vi.waitFor(() => expect(client.pause).toHaveBeenCalled());
      expect(stdin.writableLength).toBeLessThanOrEqual(16 * 1024 * 1024);
      auto = true;
      for (const cb of pending.splice(0)) cb();
      await vi.waitFor(() => expect(client.resume).toHaveBeenCalled());
      await vi.waitFor(() => {
        const data = frames.filter((f) => typeof f.db?.data === "string").map((f) => Buffer.from(f.db.data, "base64"));
        expect(Buffer.concat(data).length).toBe(payload.length);
      });
      const data = frames.filter((f) => typeof f.db?.data === "string").map((f) => Buffer.from(f.db.data, "base64"));
      expect(Buffer.concat(data).equals(payload)).toBe(true);
      client.destroy();
    } finally {
      s.close();
    }
  });

  it("pauses the database target socket when the Side output is backpressured and resumes it on drain, preserving bytes in order", async () => {
    const payload = Buffer.alloc(512 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 29 + 3) & 0xff;
    const server = createServer((sock) => {
      sock.on("error", () => {});
      sock.write(payload);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const pending: (() => void)[] = [];
    const chunks: string[] = [];
    let auto = true;
    const output = new Writable({
      highWaterMark: 64,
      write(chunk, _enc, cb) {
        chunks.push(String(chunk));
        if (auto) cb();
        else pending.push(() => cb());
      },
    });
    const input = new PassThrough();
    const io = runSide({
      ready: { schema: [2, 2], version: "1.0.0" },
      input,
      output,
      accept: () => {},
      databaseTarget: async () => ({ host: "127.0.0.1", port }),
      pipeNoDrainMs: 60_000,
    });
    try {
      auto = false;
      input.write(JSON.stringify({ db: { r: 1, op: "open", sourceKey: "x" } }) + "\n");
      await vi.waitFor(() => expect(chunks.join("")).toContain('"ok":true'));
      expect(chunks.join("")).not.toContain('"data"');
      auto = true;
      for (const cb of pending.splice(0)) cb();
      const decoded = () =>
        Buffer.concat(
          chunks
            .join("")
            .split("\n")
            .filter(Boolean)
            .flatMap((l) => {
              try {
                return [JSON.parse(l)];
              } catch {
                return [];
              }
            })
            .filter((f) => typeof f.db?.data === "string")
            .map((f) => Buffer.from(f.db.data, "base64")),
        );
      await vi.waitFor(() => expect(decoded().length).toBe(payload.length), { timeout: 3000 });
      expect(decoded().equals(payload)).toBe(true);
    } finally {
      io.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("pauses Hub input while the database target TCP socket is slow and resumes it on drain, preserving bytes in order", async () => {
    const received: Buffer[] = [];
    let receivedBytes = 0;
    let serverSock: Socket | undefined;
    const server = createServer((sock) => {
      serverSock = sock;
      sock.on("data", (d: Buffer | string) => {
        const buf = typeof d === "string" ? Buffer.from(d) : d;
        received.push(buf);
        receivedBytes += buf.length;
      });
      sock.pause();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const input = new PassThrough();
    const output = new PassThrough();
    let outBuf = "";
    output.on("data", (d) => {
      outBuf += String(d);
    });
    const io = runSide({
      ready: { schema: [2, 2], version: "1.0.0" },
      input,
      output,
      accept: () => {},
      databaseTarget: async () => ({ host: "127.0.0.1", port }),
    });
    try {
      input.write(JSON.stringify({ db: { r: 1, op: "open", sourceKey: "x" } }) + "\n");
      await vi.waitFor(() => expect(outBuf).toContain('"ok":true'));
      await vi.waitFor(() => expect(serverSock).toBeDefined());
      // Kernel loopback buffers absorb small writes even while the receiver is paused: send enough chunks to fill them.
      const first = Buffer.alloc(128 * 1024, 0x61);
      const sent: Buffer[] = [];
      for (let i = 0; i < 128 && !input.isPaused(); i++) {
        input.write(JSON.stringify({ db: { r: 1, data: first.toString("base64") } }) + "\n");
        sent.push(first);
      }
      await vi.waitFor(() => expect(input.isPaused()).toBe(true), { timeout: 5000 });
      serverSock!.resume();
      await vi.waitFor(() => expect(input.isPaused()).toBe(false), { timeout: 5000 });
      const second = Buffer.alloc(64 * 1024, 0x62);
      input.write(JSON.stringify({ db: { r: 1, data: second.toString("base64") } }) + "\n");
      const expected = Buffer.concat([...sent, second]);
      await vi.waitFor(() => expect(receivedBytes).toBe(expected.length), { timeout: 5000 });
      expect(Buffer.concat(received).equals(expected)).toBe(true);
    } finally {
      io.end();
      serverSock?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("pauses reading the Side stdout while the browser TCP socket is slow and resumes it on drain", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const exit = new EventEmitter();
    let buf = "";
    let relayId = 0;
    stdin.on("data", (d) => {
      buf += String(d);
      const lines = buf.split("\n");
      buf = lines.pop()!;
      for (const line of lines) {
        if (!line) continue;
        const f = JSON.parse(line);
        if (f.db?.op === "open") {
          relayId = f.db.r;
          stdout.write(JSON.stringify({ db: { r: relayId, ok: true } }) + "\n");
        }
      }
    });
    stdout.write(JSON.stringify({ ready: true, schema: [2, 2], version: "1.0.0" }) + "\n");
    const proc: SideProcess = { stdin, stdout, stderr: new PassThrough(), kill: () => exit.emit("exit", 0), on: (e, l) => exit.on(e, l) };
    const s = createSides({ targets: [wslSide("Ubuntu")], posixLocal: true, discoverMs: 0, discover: async () => [], spawn: () => proc });
    try {
      await s.start("wsl:Ubuntu");
      const client = fakeClient(false);
      await s.connectDatabaseRelay("wsl:Ubuntu", "source", client as unknown as Socket);
      const first = Buffer.from("first-".repeat(200));
      const second = Buffer.from("second-".repeat(200));
      stdout.write(JSON.stringify({ db: { r: relayId, data: first.toString("base64") } }) + "\n");
      await vi.waitFor(() => expect(client.written.length).toBe(1));
      await vi.waitFor(() => expect(stdout.isPaused()).toBe(true));
      client.writeOk = true;
      client.emit("drain");
      await vi.waitFor(() => expect(stdout.isPaused()).toBe(false));
      stdout.write(JSON.stringify({ db: { r: relayId, data: second.toString("base64") } }) + "\n");
      await vi.waitFor(() => expect(client.written.length).toBe(2));
      expect(Buffer.concat(client.written).equals(Buffer.concat([first, second]))).toBe(true);
      client.destroy();
    } finally {
      s.close();
    }
  });
});
