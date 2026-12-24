// Config dialogs (docs/spec.md "Config dialogs", same as the VS Code extension): MCP servers and skills through a
// self-written minimal CLI control-channel client (config-control.ts) held open per project cwd; config writes through
// the Claude Code CLI on PATH (ADR-0011; the agent SDK is gone).
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ClientMessage, ConfigKind, ConfigScope, McpAddConfig, McpServerInfo, SkillHandles, SkillRow, SkillsResult, SkillsSetStateResult } from "@agent-deck/protocol";
import { redact } from "./plugins.ts";
import { claudeEnv } from "./claude-env.ts";
import { claudeBin, CLAUDE_MISSING_HINT } from "./claude-bin.ts";
import { ControlClient, THROWAWAY_TIMEOUT_MS } from "./config-control.ts";
import { localSettingsFiles, SettingsFileError, updateSettingsFile } from "./local-settings.ts";

export { claudeBin };
export { THROWAWAY_TIMEOUT_MS };

/** One-shot CLI call in `cwd` (`stdin`: written to it, for `edit-skill-overrides`); resolves with its exit code and output (never rejects on a non-zero exit). */
/** `timeoutMs`: default 30 s; `env`: replaces the active account's env (GH-627 token test); commands that fetch from git pass more. */
export type CliRunner = (args: string[], cwd: string, stdin?: string, timeoutMs?: number, env?: NodeJS.ProcessEnv) => Promise<{ code: number; stdout: string; stderr: string }>;

/** A config query unused this long is closed (one OAuth flow must stay on one query). */
export const CONFIG_HOLD_MS = 30_000;
const CLI_TIMEOUT_MS = 30_000;
/** After a skill state write: reads of the dialog, 1 s apart, until the row shows the new state. */
const SKILLS_POLLS = 5;
const SKILLS_POLL_MS = 1000;

/** Error with the wire `code` the daemon replies. */
export class ConfigError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const timeoutMessage = (ms: number, cli = "Claude CLI") => `${cli} timed out after ${ms >= 60_000 ? `${ms / 60_000} min` : `${ms / 1000} s`}`;

/** Rejects with a cli_timeout ConfigError when `p` does not settle within `ms`; the timer is cleared and unref'd. */
export const withCliTimeout = <T,>(p: Promise<T>, ms: number, cli = "Claude CLI"): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ConfigError("cli_timeout", timeoutMessage(ms, cli))), ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
};

/** execFile of the CLI on PATH without API keys (ADR 0002), 30 s timeout unless asked, 10 MB output. Arguments may hold secrets: never logged. */
export const runCli: CliRunner = (args, cwd, stdin, timeoutMs = CLI_TIMEOUT_MS, envOverride) =>
  new Promise((resolve, reject) => {
    // Set when the daemon itself was started from a Claude Code session: `edit-skill-overrides` then refuses ("cannot be changed from an editor started inside a Claude Code session").
    const { CLAUDE_CODE_CHILD_SESSION: _child, ...env } = envOverride ?? claudeEnv();
    let bin: string;
    try {
      bin = claudeBin();
    } catch (e) {
      return reject(new ConfigError("cli_missing", `${(e as Error).message}. ${CLAUDE_MISSING_HINT}`));
    }
    const child = execFile(bin, args, { cwd, env, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err?.killed) return reject(new ConfigError("cli_timeout", timeoutMessage(timeoutMs)));
      if (err && typeof err.code !== "number") return reject(new ConfigError("cli_failed", err.message));
      resolve({ code: err ? (err.code as number) : 0, stdout, stderr });
    });
    if (stdin !== undefined) {
      // A child that exits before reading stdin makes the pipe emit EPIPE; without a listener that kills the daemon. The exit callback above settles the promise.
      child.stdin?.on("error", () => {});
      child.stdin?.end(stdin);
    }
  });

/**
 * Sets `skillOverrides[name]` in the local settings file Claude Code reads (the one `claude edit-skill-overrides` writes: repo root,
 * main checkout for a worktree). State On removes the entry, as the CLI does; also from `<cwd>/.claude/settings.local.json` when that
 * differs and holds it, as the CLI merges it under the root file. Other keys stay; temp file + rename, so a crash leaves the old file.
 */
async function writeSkillOverride(cwd: string, name: string, state: string) {
  const [file, own] = await localSettingsFiles(cwd);
  const set = (settings: Record<string, unknown>, remove: boolean) => {
    const prev = settings.skillOverrides;
    const overrides: Record<string, unknown> = prev && typeof prev === "object" && !Array.isArray(prev) ? { ...prev } : {};
    if (remove) delete overrides[name];
    else overrides[name] = state;
    settings.skillOverrides = overrides;
  };
  try {
    updateSettingsFile(dirname(dirname(file!)), (settings) => set(settings, state === "on"));
    if (state === "on" && own && hasOverride(own, name)) updateSettingsFile(dirname(dirname(own)), (settings) => set(settings, true));
  } catch (e) {
    if (e instanceof SettingsFileError) throw new ConfigError("cli_failed", e.message);
    throw e;
  }
}

function hasOverride(file: string, name: string): boolean {
  try {
    const overrides = JSON.parse(readFileSync(file, "utf8"))?.skillOverrides;
    return !!overrides && typeof overrides === "object" && name in overrides;
  } catch {
    return false;
  }
}

const firstLine = (t: string) => t.trim().split("\n")[0]!.trim();

const SCOPES: ConfigScope[] = ["local", "user", "project"];
const NAME = /^[A-Za-z0-9_-]+$/;
const isStrings = (a: unknown): a is string[] => Array.isArray(a) && a.every((x) => typeof x === "string");

/** `claude mcp add` arguments, as the extension builds them; throws `bad_request` for values the form would not send. */
export function mcpAddArgs(name: unknown, scope: unknown, config: unknown): string[] {
  const bad = (m: string) => new ConfigError("bad_request", m);
  // After "--": a name like "-x" is not read as an option.
  if (typeof name !== "string" || !NAME.test(name)) throw bad("Names can only contain letters, numbers, hyphens, and underscores.");
  if (!SCOPES.includes(scope as ConfigScope)) throw bad("scope must be local, user or project");
  const c = config as McpAddConfig;
  if (typeof c !== "object" || c === null) throw bad("config required");
  if (c.transport === "stdio") {
    if (typeof c.command !== "string" || !c.command.trim()) throw bad("Enter a command.");
    if (!isStrings(c.args) || !isStrings(c.env) || c.env.some((e) => e.indexOf("=") <= 0)) throw bad("Environment variables must be KEY=value.");
    return ["mcp", "add", "--scope", scope as string, "--transport", "stdio", ...c.env.flatMap((e) => ["--env", e]), "--", name, c.command, ...c.args];
  }
  if (c.transport === "http" || c.transport === "sse") {
    if (typeof c.url !== "string" || !c.url.trim()) throw bad("Enter a URL.");
    if (!isStrings(c.headers) || c.headers.some((h) => h.indexOf(":") <= 0)) throw bad('Headers must be "Header-Name: value".');
    return ["mcp", "add", "--scope", scope as string, "--transport", c.transport, ...c.headers.flatMap((h) => ["--header", h]), "--", name, c.url];
  }
  throw bad("transport must be stdio, http or sse");
}

/** What reaches the browser: no headers, env or args (they may hold tokens), tools by name and annotations only. */
type RawServer = { name?: unknown; status?: unknown; scope?: unknown; source?: unknown; error?: unknown; serverInfo?: { name?: unknown; version?: unknown }; config?: Record<string, unknown>; tools?: { name?: unknown; annotations?: { readOnly?: unknown; destructive?: unknown } }[] };
function toInfo(s: RawServer): McpServerInfo | undefined {
  if (typeof s?.name !== "string") return undefined;
  const c = (s.config ?? {}) as { type?: string; command?: string; url?: string };
  return {
    name: s.name,
    status: typeof s.status === "string" ? s.status : "pending",
    ...(typeof s.scope === "string" && { scope: s.scope }),
    ...(typeof s.source === "string" && { source: s.source }),
    ...(typeof s.error === "string" && { error: s.error }),
    ...(s.serverInfo && typeof s.serverInfo.name === "string" && typeof s.serverInfo.version === "string" && { serverInfo: { name: s.serverInfo.name, version: s.serverInfo.version } }),
    config: { type: c.type ?? "stdio", ...(typeof c.command === "string" && { command: c.command }), ...(typeof c.url === "string" && { url: redactUrl(c.url) }) },
    ...(Array.isArray(s.tools) && {
      tools: s.tools
        .filter((t) => typeof t?.name === "string")
        .map((t) => ({ name: t.name as string, ...(t.annotations?.readOnly === true && { readOnly: true }), ...(t.annotations?.destructive === true && { destructive: true }) })),
    }),
  };
}

/** Query-string values and a password in a server URL may be tokens: `***` in their place; an unparsable URL loses its query and userinfo; so does a URL whose username the parser rewrote. */
export function redactUrl(url: string) {
  try {
    const u = new URL(url);
    // A username the parser rewrote (a space, a newline) is not the plain shape the dialog keeps: drop the whole userinfo.
    const rawUser = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)@/i.exec(url)?.[1]?.split(":")[0];
    if (rawUser !== undefined && rawUser !== u.username) {
      u.username = "";
      u.password = "";
    } else if (u.password) u.password = "***";
    // Not via searchParams: it would re-encode the keys.
    u.search = u.search.replace(/=[^&]*/g, "=***");
    return u.href;
  } catch {
    return redact(url.replace(/\?.*/s, ""));
  }
}

/** Rejects after the throwaway timeout: a hung CLI must not hang the dialog. */
export const timed = <T,>(p: Promise<T>, ms = THROWAWAY_TIMEOUT_MS) => {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_, reject) => (t = setTimeout(() => reject(new ConfigError("cli_timeout", `no answer from the CLI within ${ms} ms`)), ms)))]).finally(() => clearTimeout(t));
};

export type McpRequest = Extract<ClientMessage, { type: `mcp.${string}` }>;
export type SkillsRequest = Extract<ClientMessage, { type: `skills.${string}` }>;

const SKILL_STATES = ["on", "name-only", "user-invocable-only", "off"];
/** A `get_skills_dialog` row as the CLI sends it. */
type RawSkill = { name?: unknown; display_name?: unknown; description?: unknown; source?: unknown; tokens?: unknown; state?: unknown; locked_by?: unknown; advertised?: unknown; handles?: SkillHandles };
const toSkill = (s: RawSkill): SkillRow | undefined => {
  if (typeof s?.name !== "string") return undefined;
  return {
    name: s.name,
    displayName: typeof s.display_name === "string" ? s.display_name : s.name,
    description: typeof s.description === "string" ? s.description : "",
    source: typeof s.source === "string" ? s.source : "",
    ...(typeof s.tokens === "number" && { tokens: s.tokens }),
    state: typeof s.state === "string" ? s.state : "on",
    ...(typeof s.locked_by === "string" && { lockedBy: s.locked_by }),
    advertised: s.advertised !== false,
    ...(s.handles && { handles: s.handles }),
  };
};

/**
 * `cli`: runs the CLI (tests inject a fake). `holdMs`: config query hold. `onChanged`: after a config write in `cwd`
 * (the daemon broadcasts `config.changed`). `envFor`: the env of the CLI processes for `cwd` (its Project's Claude account).
 */
export function createConfig(opts: { cli?: CliRunner; holdMs?: number; pollMs?: number; onChanged: (kind: ConfigKind, cwd: string) => void; envFor?: (cwd: string) => NodeJS.ProcessEnv; /** Test seam: the control process factory (tests inject a fake CLI script). */ control?: (o: { cwd: string; env?: NodeJS.ProcessEnv }) => ControlClient }) {
  const cli = opts.cli ?? runCli;
  const pollMs = opts.pollMs ?? SKILLS_POLL_MS;
  const holdMs = opts.holdMs ?? CONFIG_HOLD_MS;
  // One control query per project cwd: OAuth state lives in its CLI process, so a flow's requests must reach the same one.
  const held = new Map<string, { q: ControlClient; timer?: NodeJS.Timeout; token?: string }>();
  const flows = new Map<string, { q: ControlClient; timer?: NodeJS.Timeout; name?: string }>();
  // Config type of each listed server by cwd and name.
  const types = new Map<string, string>();
  const loginOf = (cwd: string) => (opts.envFor ? opts.envFor(cwd).CLAUDE_CODE_OAUTH_TOKEN : undefined);
  const drop = (cwd: string, q: ControlClient) => {
    const h = held.get(cwd);
    if (flows.get(cwd)?.q === q && h?.q !== q) {
      clearTimeout(flows.get(cwd)!.timer);
      flows.delete(cwd);
      return q.close();
    }
    if (h?.q !== q) return;
    clearTimeout(h.timer);
    held.delete(cwd);
    if (flows.get(cwd)?.q === q) flows.delete(cwd);
    q.close();
  };
  const flowHold = (cwd: string) => {
    const f = flows.get(cwd);
    if (!f) return;
    clearTimeout(f.timer);
    f.timer = setTimeout(() => drop(cwd, f.q), holdMs);
    f.timer.unref?.();
  };
  function configQuery(cwd: string): ControlClient {
    let h = held.get(cwd);
    if (h && h.token !== loginOf(cwd)) {
      drop(cwd, h.q);
      h = undefined;
    }
    if (!h) {
      const make = opts.control ?? ((o: { cwd: string; env?: NodeJS.ProcessEnv }) => new ControlClient(o));
      const q = make({ cwd, ...(opts.envFor && { env: opts.envFor(cwd) }) });
      h = { q, token: loginOf(cwd) };
      held.set(cwd, h);
      void q.ready().catch(() => drop(cwd, q));
    }
    const hold = h;
    clearTimeout(hold.timer);
    hold.timer = setTimeout(() => drop(cwd, hold.q), holdMs);
    hold.timer.unref?.();
    return hold.q;
  }

  async function write(args: string[], cwd: string) {
    const r = await (opts.envFor ? cli(args, cwd, undefined, undefined, opts.envFor(cwd)) : cli(args, cwd));
    if (r.code !== 0) throw new ConfigError(r.code === 127 ? "cli_missing" : "cli_failed", firstLine(r.stderr) || firstLine(r.stdout) || `claude exited with code ${r.code}`);
    const h = held.get(cwd);
    // Keep a query with a waiting OAuth flow alive; otherwise the next list starts a fresh one (it read its config at start).
    if (h && flows.get(cwd)?.q === h.q) held.delete(cwd);
    else if (h) drop(cwd, h.q);
    opts.onChanged("mcp", cwd);
    return {};
  }

  function access(cwd: string, flow?: ControlClient) {
    const q = flow ?? configQuery(cwd);
    const call = async <T,>(p: () => Promise<T>): Promise<T> => {
      try {
        return await timed(p());
      } catch (e) {
        if (e instanceof ConfigError) throw e;
        if (e instanceof Error && /timeout/i.test(e.message)) throw new ConfigError("cli_timeout", e.message);
        throw new ConfigError("cli_failed", (e as Error).message);
      } finally {
        if (held.get(cwd)?.q === q) {
          const h = held.get(cwd)!;
          clearTimeout(h.timer);
          h.timer = setTimeout(() => drop(cwd, q), holdMs);
          h.timer.unref?.();
        }
        if (flows.get(cwd)?.q !== held.get(cwd)?.q) flowHold(cwd);
      }
    };
    return { q, call };
  }

  /** Handles one `skills.*` request for `cwd` (checked by the caller). */
  async function skills(msg: SkillsRequest, cwd: string): Promise<SkillsResult | SkillsSetStateResult> {
    const { q, call } = access(cwd);
    const list = async () => {
      try {
        const r = await call(() => q.request<{ skills?: RawSkill[] }>("get_skills_dialog"));
        return (Array.isArray(r.skills) ? r.skills : []).map(toSkill).filter((x): x is SkillRow => !!x);
      } catch (e) {
        if (/unsupported control request/i.test((e as Error).message)) return [];
        throw e;
      }
    };
    if (msg.type === "skills.list") return { skills: await list() };
    if (typeof msg.name !== "string" || !msg.name) throw new ConfigError("bad_request", "name required");
    if (!SKILL_STATES.includes(msg.state)) throw new ConfigError("bad_request", "state must be on, name-only, user-invocable-only or off");
    const row = (await list()).find((s) => s.name === msg.name);
    if (!row) throw new ConfigError("bad_request", `"${msg.name.slice(0, 100)}" is not a skill of this project`);
    await writeSkillOverride(cwd, row.name, msg.state);
    await call(() => q.request("reload_skills")).catch(() => {});
    let rows: SkillRow[] = [];
    let confirmed = false;
    for (let i = 0; i < SKILLS_POLLS && !confirmed; i++) {
      if (i) await new Promise((r) => setTimeout(r, pollMs));
      rows = await list();
      confirmed = rows.find((s) => s.name === msg.name)?.state === msg.state;
    }
    opts.onChanged("skills", cwd);
    return { skills: rows, confirmed };
  }

  /** Handles one `mcp.*` request for `cwd` (checked by the caller). */
  async function mcp(msg: McpRequest, cwd: string): Promise<unknown> {
    if (msg.type === "mcp.add") return write(mcpAddArgs(msg.name, msg.scope, msg.config), cwd);
    if (msg.type === "mcp.remove") {
      if (typeof msg.name !== "string" || !NAME.test(msg.name)) throw new ConfigError("bad_request", "invalid server name");
      if (!SCOPES.includes(msg.scope)) throw new ConfigError("bad_request", "scope must be local, user or project");
      return write(["mcp", "remove", "--scope", msg.scope, "--", msg.name], cwd);
    }
    if (msg.type !== "mcp.list" && typeof msg.name !== "string") throw new ConfigError("bad_request", "name required");
    const flow = flows.get(cwd);
    const { q, call } = access(cwd, msg.type === "mcp.oauthCallback" ? flow?.q : undefined);
    const status = async () => {
      const r = await call(() => q.request<{ mcpServers?: RawServer[] }>("mcp_status"));
      return Array.isArray(r.mcpServers) ? r.mcpServers : [];
    };
    const remember = (list: RawServer[]) => list.forEach((s) => typeof s.name === "string" && s.config && types.set(`${cwd}\0${s.name}`, typeof s.config.type === "string" ? s.config.type : "stdio"));
    const servers = async () => {
      const list = (await status()).filter((s) => s.source !== "sdk" && s.config);
      remember(list);
      return { servers: list.map(toInfo).filter((x): x is McpServerInfo => !!x) };
    };
    const typeOf = async (name: string) => {
      remember(await status());
      const type = types.get(`${cwd}\0${name}`);
      if (!type) throw new ConfigError("not_found", `Server "${name}" not found`);
      return type;
    };
    switch (msg.type) {
      case "mcp.list":
        return servers();
      case "mcp.toggle":
        if (typeof msg.enabled !== "boolean") throw new ConfigError("bad_request", "enabled must be a boolean");
        await call(() => q.request("mcp_toggle", { serverName: msg.name, enabled: msg.enabled }));
        return servers();
      case "mcp.reconnect":
        await call(() => q.request("mcp_reconnect", { serverName: msg.name }));
        return servers();
      case "mcp.authenticate": {
        const type = await typeOf(msg.name);
        if (type === "claudeai-proxy") return { authUrl: "https://claude.ai/customize/connectors", requiresUserAction: true };
        if (type !== "http" && type !== "sse") throw new ConfigError("not_supported", `Server type "${type}" does not support authentication`);
        const r = await call(() => q.request<{ authUrl?: string; requiresUserAction?: boolean }>("mcp_authenticate", { serverName: msg.name }));
        if (r.requiresUserAction) {
          const old = flows.get(cwd);
          if (old && old.q !== q && held.get(cwd)?.q !== old.q) drop(cwd, old.q);
          flows.set(cwd, { ...(held.get(cwd) ?? { q }), name: msg.name });
        }
        return { ...(r.authUrl && { authUrl: r.authUrl }), requiresUserAction: !!r.requiresUserAction };
      }
      case "mcp.oauthCallback":
        if (typeof msg.callbackUrl !== "string" || !msg.callbackUrl.trim()) throw new ConfigError("bad_request", "callbackUrl required");
        await call(() => q.request("mcp_oauth_callback_url", { serverName: msg.name, callbackUrl: msg.callbackUrl.trim() }));
        if (flow && held.get(cwd)?.q !== flow.q) drop(cwd, flow.q);
        flows.delete(cwd);
        return {};
      case "mcp.clearAuth": {
        const type = await typeOf(msg.name);
        if (type === "claudeai-proxy") throw new ConfigError("not_supported", "Cannot clear authentication for claudeai-proxy servers (uses session cookies)");
        if (type !== "http" && type !== "sse") throw new ConfigError("not_supported", `Server type "${type}" does not support authentication`);
        await call(() => q.request("mcp_clear_auth", { serverName: msg.name }));
        return {};
      }
      case "mcp.cancelAuth": {
        if (typeof msg.name !== "string" || !msg.name) throw new ConfigError("bad_request", "name required");
        const waiting = flows.get(cwd);
        if (waiting && (waiting.name === undefined || waiting.name === msg.name)) drop(cwd, waiting.q);
        return {};
      }
    }
  }

  /** After a plugin write: plugins are user-wide, so every held config query has a stale view. */
  const dropAll = () => [...held].forEach(([cwd, h]) => drop(cwd, h.q));

  return { mcp, skills, dropAll };
}
