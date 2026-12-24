// Minimal Claude Code CLI control-channel client (ADR-0011): one stream-json CLI process per project, spoke to with
// control_request/control_response envelopes. No agent SDK: only the requests the config dialogs need.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { claudeBin } from "./claude-bin.ts";
import { claudeEnv } from "./claude-env.ts";

/** The timeout of one control request (the throwaway CLI start + answer). */
export const THROWAWAY_TIMEOUT_MS = 30_000;

export class ControlError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Pending = { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };
type ControlOut = { type?: string; subtype?: string; request_id?: string; response?: Record<string, unknown>; request?: Record<string, unknown>; [key: string]: unknown };
type ControlResponse = { subtype: "success"; request_id: string; response?: Record<string, unknown> } | { subtype: "error"; request_id: string; error?: string };

/** Arguments of the control-only CLI: stream-json in and out, the user's settings sources, no transcript saved. */
export const CONTROL_ARGS = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--setting-sources=user,project,local", "--tools", "default", "--no-session-persistence"];

/** One CLI control process; `ready` resolves after initialize succeeded. */
export class ControlClient {
  private child: ChildProcessWithoutNullStreams;
  private pending = new Map<string, Pending>();
  private nextId = 0;
  private buf = "";
  private stderr = "";
  private closed = false;
  private init: Promise<void>;
  private exitError?: Error;

  constructor(o: { cwd: string; env?: NodeJS.ProcessEnv; bin?: string; args?: string[]; timeoutMs?: number }) {
    const env = o.env ?? claudeEnv();
    try {
      this.child = spawn(o.bin ?? claudeBin(), o.args ?? CONTROL_ARGS, { cwd: o.cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      this.child = undefined as never;
      this.init = Promise.reject(new ControlError("cli_failed", (e as Error).message));
      return;
    }
    this.child.on("error", (e) => this.failAll(new ControlError("cli_failed", e.message)));
    this.child.stderr.on("data", (d: Buffer) => {
      this.stderr = (this.stderr + d.toString("utf8")).slice(-4000);
    });
    this.child.stdout.on("data", (d: Buffer) => this.onData(d.toString("utf8")));
    this.child.on("exit", (code, signal) => {
      this.closed = true;
      const why = this.stderr.trim().split("\n").find((l) => l.trim()) ?? `claude exited with ${signal ? `signal ${signal}` : `code ${code}`}`;
      this.failAll(new ControlError("cli_failed", why.slice(0, 400)));
    });
    this.init = this.request("initialize", {}, o.timeoutMs ?? THROWAWAY_TIMEOUT_MS).then(() => undefined);
    // Nobody may await `init` before closing the client (a start that is immediately dropped).
    void this.init.catch(() => {});
  }

  private failAll(err: Error) {
    if (!this.exitError) this.exitError = err;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private onData(chunk: string) {
    this.buf += chunk;
    for (;;) {
      const nl = this.buf.indexOf("\n");
      if (nl < 0) return;
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg: ControlOut;
      try {
        msg = JSON.parse(line) as ControlOut;
      } catch {
        continue;
      }
      this.onMessage(msg);
    }
  }

  private onMessage(msg: ControlOut) {
    if (msg.type === "control_response" && msg.response) {
      const r = msg.response as ControlResponse;
      const p = r.request_id ? this.pending.get(r.request_id) : undefined;
      if (!p) return;
      this.pending.delete(r.request_id);
      clearTimeout(p.timer);
      if (r.subtype === "success") p.resolve(r.response ?? {});
      else p.reject(new ControlError("cli_failed", r.error ?? "control request failed"));
      return;
    }
    if (msg.type === "control_request" && msg.request_id) {
      // The CLI may ask the host to allow a tool or run a dialog; control queries never prompt, but answer so the CLI never waits.
      const subtype = msg.request?.subtype;
      const body = subtype === "can_use_tool" ? { behavior: "deny", message: "agent-deck config query" } : { subtype: "error", error: `unsupported control request ${String(subtype ?? "")}` };
      this.write({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: body } });
    }
  }

  private write(o: unknown) {
    if (this.closed) throw this.exitError ?? new ControlError("cli_failed", "the CLI is closed");
    try {
      this.child.stdin.write(JSON.stringify(o) + "\n");
    } catch (e) {
      throw new ControlError("cli_failed", (e as Error).message);
    }
  }

  /** Waits for initialize; rejects when the process failed to start or the CLI refused. */
  ready(): Promise<void> {
    return this.init;
  }

  async request<T extends Record<string, unknown> = Record<string, unknown>>(subtype: string, fields: Record<string, unknown> = {}, timeoutMs = THROWAWAY_TIMEOUT_MS): Promise<T> {
    if (subtype !== "initialize") await this.init.catch(() => {});
    if (this.closed) return Promise.reject(this.exitError ?? new ControlError("cli_failed", "the CLI is closed"));
    const id = `adeck-${++this.nextId}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ControlError("cli_timeout", `no answer from the CLI within ${timeoutMs} ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      try {
        this.write({ type: "control_request", request_id: id, request: { subtype, ...fields } });
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new ControlError("cli_failed", "closed"));
    try {
      this.child.stdin.end();
    } catch {}
    try {
      this.child.kill();
    } catch {}
  }
}