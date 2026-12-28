// @module-tag user-visible
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type DatabasesListResult, type ServerMessage } from "@agent-deck/protocol";
import { createDaemon } from "../src/server.ts";
import { createSettings } from "../src/settings.ts";
import { defaultHostProbe, parseProcNetTcp } from "../src/databases.ts";

const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";
const dir = mkdtempSync(join(tmpdir(), "databases-"));

function daemon(databases: Parameters<typeof createDaemon>[0]["databases"]) {
  return createDaemon({
    webRoot: dir,
    roots: [dir],
    token,
    appSettings: createSettings({ file: join(dir, `s${Math.random()}.json`) }),
    databases: { dockerExec: async () => ({ stdout: "" }), ...databases },
  });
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
  const calls: string[][] = [];
  const exec = async (args: string[]) => {
    calls.push(args);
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
  return { exec, calls };
}

async function client(d: ReturnType<typeof createDaemon>) {
  await new Promise<void>((resolve) => d.listen(0, "127.0.0.1", resolve));
  const port = (d.address() as AddressInfo).port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { headers: { origin: `http://127.0.0.1:${port}` } });
  const inbox: ServerMessage[] = [];
  ws.on("message", (x) => inbox.push(JSON.parse(String(x))));
  await new Promise((resolve) => ws.once("open", resolve));
  return async (msg: object) => {
    const reqId = Math.random().toString(36);
    ws.send(JSON.stringify({ ...msg, reqId }));
    return (await vi.waitFor(() => inbox.find((m) => (m.type === "reply" || m.type === "error") && m.reqId === reqId) ?? Promise.reject(new Error("no reply")), { timeout: 5000 })) as Extract<ServerMessage, { type: "reply" }>;
  };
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
    expect(docker.calls[0]).toEqual(["ps", "--filter", "status=running", "--format", "{{.Names}}"]);
    expect(docker.calls[1]).toEqual(["inspect", "app-postgres"]);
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
    expect(probe).toHaveBeenCalledWith("127.0.0.1", 19999, expect.objectContaining({ timeoutMs: expect.any(Number) }));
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
    expect(probe).toHaveBeenCalledTimes(2);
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
    expect(probe).not.toHaveBeenCalled();
    await d.close();
  });

  it("identifies PostgreSQL, MySQL, Redis, MongoDB and RabbitMQ listeners by protocol handshake and omits non-databases", async () => {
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
    const silent = await listen(() => {});
    const ports = [pg, mysql, redis, mongo, rabbit, http, silent];
    const d = daemon({ hostProbe: async () => ({ status: "supported", platform: "linux", listeners: ports.map((port) => ({ host: "127.0.0.1", port })) }) });
    const req = await client(d);
    const reply = await req({ type: "databases.list" });
    expect(reply.type).toBe("reply");
    if (reply.type !== "reply") throw new Error("expected a reply");
    const result = reply.result as { machine: { status: string; sources: { key: string; kind: string; status: string; host: string; port: number; address: string }[] }; projects: { status: string; sources: unknown[] } };
    expect(result.machine.status).toBe("ok");
    expect(result.machine.sources.map((s) => s.kind).sort()).toEqual(["mongodb", "mysql", "postgres", "rabbitmq", "redis"]);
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
