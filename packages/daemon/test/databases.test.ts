// @module-tag user-visible
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type ServerMessage } from "@agent-deck/protocol";
import { createDaemon } from "../src/server.ts";
import { createSettings } from "../src/settings.ts";
import { defaultHostProbe, parseProcNetTcp } from "../src/databases.ts";

const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";
const dir = mkdtempSync(join(tmpdir(), "databases-"));

function daemon(databases: Parameters<typeof createDaemon>[0]["databases"]) {
  return createDaemon({ webRoot: dir, roots: [dir], token, appSettings: createSettings({ file: join(dir, `s${Math.random()}.json`) }), databases });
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
