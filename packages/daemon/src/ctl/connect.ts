// Client side of the CLI commands: port, token, liveness probe, one request over the daemon's WebSocket.
import { readFileSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL } from "@agent-deck/protocol";
import { readDaemonFile } from "./daemon-file.ts";

export const DEFAULT_PORT = 4280;
export const TIMEOUT_MS = 10_000;

/** `exit`: process exit code (1 daemon error, 2 usage, 3 daemon unreachable or no token). `code`: stable name in `--json` errors. */
export class CtlError extends Error {
  constructor(
    readonly exit: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the pid belongs to someone else, so it is not this user's daemon.
    return false;
  }
};

/** `--port`, then the port of a live daemon.json, then `PORT`, then 4280: a stray `PORT` of the shell must not send the token to another app. */
export function resolvePort(o: { flag?: number; env: NodeJS.ProcessEnv; dir: string; alive?: (pid: number) => boolean }): number {
  if (o.flag !== undefined) return o.flag;
  const info = readDaemonFile(o.dir);
  if (info && (o.alive ?? pidAlive)(info.pid)) return info.port;
  return o.env.PORT && /^\d+$/.test(o.env.PORT) ? Number(o.env.PORT) : DEFAULT_PORT;
}

/** Reads the token file; never creates it. */
export function readToken(file: string, explicit = false): string {
  try {
    const t = readFileSync(file, "utf8").split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (t) return t;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new CtlError(3, "no_token", `cannot read ${file}: ${(e as Error).message}`);
  }
  if (explicit) throw new CtlError(3, "no_token", `token file not found: ${file}`);
  throw new CtlError(3, "no_token", `no token at ${file}: the daemon never started on this machine (start it with agent-deck, or pass --token-file)`);
}

/** The token file: `--token-file`, `AGENT_DECK_TOKEN_FILE` or the config dir's; `explicit`: the user named it. */
export const tokenPath = (o: { tokenFile?: string; env: NodeJS.ProcessEnv; dir: string }) => {
  const file = o.tokenFile ?? o.env.AGENT_DECK_TOKEN_FILE;
  return { file: file ?? join(o.dir, "token"), explicit: file !== undefined };
};

const inWsl = () => process.platform === "linux" && /microsoft/i.test(release());
const notRunning = (port: number) =>
  new CtlError(3, "not_running", `daemon not running on 127.0.0.1:${port}.` + (inWsl() ? " A daemon on Windows is out of reach from WSL: run agent-deck from PowerShell, or use WSL mirrored networking and --token-file /mnt/c/Users/<you>/AppData/Roaming/agent-deck/token" : ""));

/** `GET /auth`: the daemon answers and takes the token. */
export async function probe(port: number, token: string) {
  let status: number;
  try {
    status = (await fetch(`http://127.0.0.1:${port}/auth`, { headers: { authorization: `Bearer ${token}` }, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) })).status;
  } catch {
    throw notRunning(port);
  }
  if (status === 401) throw new CtlError(3, "token_rejected", `token rejected by the daemon on 127.0.0.1:${port}`);
  if (status !== 204) throw new CtlError(3, "not_running", `127.0.0.1:${port} answers, but not as a agent-deck daemon (HTTP ${status})`);
}

/** One request, one reply; Origin matches the daemon's own origin as a browser tab's does. `timeoutMs` defaults to 10 s (update.install waits much longer). */
export function request<T>(port: number, token: string, msg: { type: string } & Record<string, unknown>, timeoutMs = TIMEOUT_MS): Promise<T> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { origin: `http://127.0.0.1:${port}` });
    const reqId = `ctl-${process.pid}-${Date.now()}`;
    const done = (fn: () => void) => (clearTimeout(timer), ws.terminate(), fn());
    const timer = setTimeout(() => done(() => reject(new CtlError(1, "timeout", `no answer from the daemon within ${timeoutMs / 1000} s`))), timeoutMs);
    ws.on("open", () => ws.send(JSON.stringify({ ...msg, reqId })));
    ws.on("error", () => done(() => reject(notRunning(port))));
    ws.on("close", () => done(() => reject(new CtlError(3, "not_running", "the daemon closed the connection"))));
    ws.on("message", (d) => {
      let m;
      try {
        m = JSON.parse(String(d));
      } catch {
        return done(() => reject(new CtlError(1, "bad_reply", "the daemon sent a frame that is not JSON")));
      }
      if (m.reqId !== reqId) return;
      if (m.type === "reply") done(() => resolve(m.result as T));
      else if (m.type === "error") done(() => reject(new CtlError(1, m.code ?? "error", m.message ?? "request failed")));
    });
  });
}
