// Stands in for client.ts in the docs screenshots (docs/site/shots/vite.config.ts redirects every import of client.ts here): the same API,
// answered from scripted data instead of a daemon. Types and helpers come from the real module; only `connect` is replaced.
// Generic on purpose: the data comes from docs/site/shots through `useFakeDaemon`, this file knows nothing about scenes.
import type { ServerMessage, SessionsSearchResult } from "@agent-deck/protocol";
import { connect as realConnect } from "./client.ts";

export * from "./client.ts";

type Opts = Parameters<typeof realConnect>[0];
type Client = ReturnType<typeof realConnect>;
type Req = { type: string; [k: string]: unknown };

export type FakeDaemon = {
  /** Reply by request type; a function gets the request. An unknown type resolves `{}` with a console warning. */
  replies: Record<string, unknown | ((req: Req) => unknown)>;
  /** Server messages pushed once the connection is open, in order. */
  events?: ServerMessage[];
  /** Hold the connection in this status instead of opening it (the badge and pairing states); no event is pushed. */
  status?: Exclude<Parameters<NonNullable<Opts["onStatus"]>>[0], "connected">;
};

let data: FakeDaemon | undefined;

/** Resolves once the scripted events are emitted, so the caller can wait before it takes a picture. */
let markEmitted!: () => void;
export const fakeEmitted = new Promise<void>((r) => (markEmitted = r));

/** Call before the app renders. */
export function useFakeDaemon(d: FakeDaemon): void {
  data = d;
}

export function connect(opts: Opts): Client {
  if (!data) throw new Error("fake daemon: call useFakeDaemon() before the app connects");
  const { replies, events = [], status } = data;
  const warned = new Set<string>();
  const fs = new Set<(m: Extract<ServerMessage, { type: "fs.changed" }>) => void>();
  const terminal = new Set<(m: Extract<ServerMessage, { type: "terminal.output" | "terminal.exit" | "terminal.geometry" }>) => void>();
  const tui = new Set<(m: Extract<ServerMessage, { type: "tui.state" | "permission" | "permission.resolved" | "transcript.changed" }>) => void>();
  const machineTerminal = new Set<(m: Extract<ServerMessage, { type: "machine.terminal.output" | "machine.terminal.exit" | "machine.terminal.geometry" }>) => void>();

  const dispatch = (m: ServerMessage) => {
    if (m.type === "fs.changed") return fs.forEach((l) => l(m));
    if (m.type === "terminal.output" || m.type === "terminal.exit" || m.type === "terminal.geometry") return terminal.forEach((l) => l(m));
    if (m.type === "tui.state" || m.type === "permission" || m.type === "permission.resolved" || m.type === "transcript.changed") return tui.forEach((l) => l(m));
    if (m.type === "machine.terminal.output" || m.type === "machine.terminal.exit" || m.type === "machine.terminal.geometry") return machineTerminal.forEach((l) => l(m));
    if (m.type === "sessions.changed") return opts.onSessionsChanged?.(m);
    if (m.type === "settings_changed") return opts.onSettingsChanged?.(m);
    if (m.type === "config.changed") return opts.onConfigChanged?.(m);
    if (m.type === "update_available" || m.type === "update_state") return opts.onUpdate?.(m);
    if (m.type === "daemon_stale") return opts.onStale?.(m.note);
    if (m.type === "daemon_slept") return opts.onSlept?.(m);
  };

  queueMicrotask(() => {
    if (status) {
      opts.onStatus?.(status);
      setTimeout(markEmitted, 200);
      return;
    }
    opts.onStatus?.("connected");
    opts.onOpen?.(undefined);
    // After the app's startup requests, so an event lands on a subscribed view.
    setTimeout(() => events.forEach(dispatch), 150);
    setTimeout(markEmitted, 200);
  });

  return {
    async request<T>(msg: Req): Promise<T> {
      const r = replies[msg.type];
      if (r === undefined) {
        if (!warned.has(msg.type)) console.warn(`[scene] unhandled request "${msg.type}", replied {}`);
        warned.add(msg.type);
        return {} as T;
      }
      return (typeof r === "function" ? (r as (m: Req) => unknown)(msg) : r) as T;
    },
    async search(): Promise<SessionsSearchResult> {
      return { scannedFiles: 0, scannedBytes: 0, ms: 0 };
    },
    async stream<T>(msg: unknown): Promise<T> {
      return (this as unknown as { request(m: Req): Promise<T> }).request(msg as Req);
    },
    onFsChanged: (l) => (fs.add(l), () => void fs.delete(l)),
    onTerminal: (l) => (terminal.add(l), () => void terminal.delete(l)),
    onTui: (l) => (tui.add(l), () => void tui.delete(l)),
    onMachineTerminal: (l) => (machineTerminal.add(l), () => void machineTerminal.delete(l)),
    probe() {},
    close() {},
  } as Client;
}
