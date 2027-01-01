// The Pi CLI's config dialogs (ADR-0014): MCP servers through `pi mcp …` and the Pi mcp.json files, Pi packages through
// `pi install/remove/list/update` and settings.json, and skills + prompt templates listed read-only from Pi's discovery
// locations. The dialog wire shapes stay the same so the web UI needs no CLI branch. User-initiated MCP and package
// edits here and explicit Provider apply (provider-apply.ts, ADR-0049) are the only Pi config writes agent-deck performs
// (C5 exception in ADR-0014); session JSONL, auth.json, trust.json, mcp-auth.json, logs and caches stay read-only.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type {
  ClientMessage,
  ConfigKind,
  InstalledPlugin,
  McpAddConfig,
  McpAuthResult,
  McpListResult,
  McpScopeOption,
  McpServerInfo,
  PluginUpdateResult,
  PluginWriteResult,
  SkillRow,
  SkillsResult,
} from "@agent-deck/protocol";
import { PI_MISSING_HINT, piAgentDir, piBin } from "./pi-bin.ts";
import { isObj } from "./pi-util.ts";
import { resolvePiSettingsPackageResources, resolvePiSettingsPackages, type PiPackageContext } from "./pi-packages.ts";
import { ConfigError, redactUrl, timeoutMessage, withCliTimeout } from "./config.ts";
import { PI_LOGIN_FLOW_TIMEOUT_MS, piLoginErrorMessage, sanitizePiLoginText, spawnPiLogin, type PiLoginHandle, type PiLoginRunner } from "./pi-login.ts";

export type PiRunResult = { code: number; stdout: string; stderr: string };
export type PiRunner = (args: string[], cwd: string, timeoutMs?: number, env?: NodeJS.ProcessEnv) => Promise<PiRunResult>;
export type { PiLoginHandle, PiLoginRunner } from "./pi-login.ts";

const CLI_TIMEOUT_MS = 30_000;
/** Pi's MCP scopes and project-trust note (ADR-0014): user is <agentDir>/mcp.json, project is <cwd>/.pi/mcp.json; Pi has no local scope. */
const PI_MCP_SCOPES: McpScopeOption[] = [
  { value: "user", description: "All projects, in Pi's agent mcp.json" },
  { value: "project", description: "This project only, in .pi/mcp.json" },
];
const PI_MCP_SCOPE_NOTES: NonNullable<McpListResult["scopeNotes"]> = {
  project: "Pi ignores this project's MCP servers until you trust the project in Pi. Trust it in Pi itself; agent-deck does not approve project trust.",
};
/** Pi package scopes and project-trust note (ADR-0014): user is <agentDir>/settings.json, project is <cwd>/.pi/settings.json; Pi has no local scope. */
const PI_PACKAGE_SCOPES: McpScopeOption[] = [
  { value: "user", description: "All projects, in Pi's agent settings.json" },
  { value: "project", description: "This project only, in .pi/settings.json" },
];
const PI_PACKAGE_SCOPE_NOTES: NonNullable<McpListResult["scopeNotes"]> = {
  project: "Pi ignores this project's packages and package settings until you trust the project in Pi. Trust it in Pi itself; agent-deck does not approve project trust.",
};
type PiMcpScope = "user" | "project";
const piMcpScope = (scope: unknown): PiMcpScope => {
  if (scope === "user" || scope === "project") return scope;
  if (scope === "local") throw new ConfigError("bad_request", "Pi has no local MCP scope; use user or project.");
  throw new ConfigError("bad_request", "Pi MCP scope must be user or project.");
};
const piPackageScope = (scope: unknown): PiMcpScope => {
  if (scope === "user" || scope === "project") return scope;
  if (scope === "local") throw new ConfigError("bad_request", "Pi has no local package scope; use user or project.");
  throw new ConfigError("bad_request", "Pi package scope must be user or project.");
};
const MCP_LIST_TIMEOUT_MS = 90_000;
const FETCH_TIMEOUT_MS = 5 * 60_000;
const NAME = /^[A-Za-z0-9_-]+$/;
const isStrings = (a: unknown): a is string[] => Array.isArray(a) && a.every((x) => typeof x === "string");
const firstLine = (t: string) => t.trim().split("\n")[0]?.trim() ?? "";

/** execFile of the Pi CLI on PATH: 30 s timeout unless asked, 10 MB output. Arguments may hold keys: never logged. */
export const runPiCli: PiRunner = (args, cwd, timeoutMs = CLI_TIMEOUT_MS, env = process.env) =>
  new Promise((resolvePromise, reject) => {
    let bin: string;
    try {
      bin = piBin();
    } catch (e) {
      return reject(new ConfigError("cli_missing", `${(e as Error).message}. ${PI_MISSING_HINT}`));
    }
    const child = execFile(bin, args, { cwd, env, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err?.killed) return reject(new ConfigError("cli_timeout", timeoutMessage(timeoutMs, "Pi CLI")));
      if (err && typeof err.code !== "number") return reject(new ConfigError("cli_failed", err.message));
      resolvePromise({ code: err ? (err.code as number) : 0, stdout, stderr });
    });
  });

const arg = (v: unknown, what: string) => {
  if (typeof v !== "string" || !v.trim() || /[\n\r\0]/.test(v)) throw new ConfigError("bad_request", `${what} required`);
  return v.trim();
};

const readJsonFile = (file: string): Record<string, any> | undefined => {
  try {
    const v = JSON.parse(readFileSync(file, "utf8"));
    return isObj(v) ? v : undefined;
  } catch {
    return undefined;
  }
};

const writeJsonFile = (file: string, value: unknown) => {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
};

type Frontmatter = { name?: string; description?: string };

function parseFrontmatter(text: string): { fields: Frontmatter; body: string } {
  const s = text.replace(/^\uFEFF/, "");
  if (!s.startsWith("---")) return { fields: {}, body: s };
  const end = s.indexOf("\n---", 3);
  if (end < 0) return { fields: {}, body: s };
  const head = s.slice(3, end).replace(/^\r?\n/, "");
  const body = s.slice(end + 4).replace(/^\r?\n/, "");
  const fields: Frontmatter = {};
  for (const line of head.split(/\r?\n/)) {
    const m = /^(name|description):\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2]!.trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (m[1] === "name") fields.name = value;
    if (m[1] === "description") fields.description = value;
  }
  return { fields, body };
}

/** One CLI-managed skill file (SKILL.md or a standalone markdown skill); malformed or description-less files are skipped. */
function skillRowFromFile(file: string, source: string): SkillRow | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  if (text.includes("\0")) return undefined;
  const fm = parseFrontmatter(text).fields;
  const description = fm.description ?? "";
  if (!description.trim()) return undefined;
  const base = basename(file);
  const fallback = base === "SKILL.md" ? basename(dirname(file)) : base.replace(/\.md$/i, "");
  const name = fm.name?.trim() || fallback;
  if (!name.trim()) return undefined;
  return { name, displayName: name, description, source, state: "on", advertised: true, lockedBy: "cli", kind: "skill" };
}

/** One CLI-managed prompt template file; unreadable, binary or empty-body files are skipped. */
function promptRowFromFile(file: string, source: string): SkillRow | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  if (text.includes("\0")) return undefined;
  const base = basename(file);
  if (base.startsWith(".") || !/\.md$/i.test(base)) return undefined;
  const name = base.slice(0, -3);
  if (!name.trim()) return undefined;
  const fm = parseFrontmatter(text);
  if (!fm.body.trim()) return undefined;
  const description = fm.fields.description ?? fm.body.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
  return { name, displayName: name, description, source, state: "on", advertised: true, lockedBy: "cli", kind: "prompt" };
}

/** Every SKILL.md under a skills folder (depth-bounded), as the dialog lists them. */
export function readPiSkills(dir: string, source: string, depth = 0): SkillRow[] {
  if (depth > 4 || !existsSync(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return [];
  }
  const out: SkillRow[] = [];
  for (const entry of entries) {
    const path = join(dir, entry);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    const skillFile = join(path, "SKILL.md");
    if (existsSync(skillFile)) {
      try {
        const fm = parseFrontmatter(readFileSync(skillFile, "utf8")).fields;
        const name = fm.name || entry;
        out.push({
          name,
          displayName: name,
          description: fm.description ?? "",
          source,
          state: "on",
          advertised: true,
          lockedBy: "cli",
          kind: "skill",
        });
      } catch {
        // An unreadable skill is skipped; the dialog still lists the others.
      }
    }
    out.push(...readPiSkills(path, source, depth + 1));
  }
  return out;
}

/** Prompt template files (`*.md`) directly in a prompts folder: name from the filename, description from frontmatter or first line. */
export function readPiPrompts(dir: string, source: string): SkillRow[] {
  let dirStat: ReturnType<typeof statSync>;
  try {
    dirStat = statSync(dir);
  } catch {
    return [];
  }
  if (!dirStat.isDirectory()) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return [];
  }
  const out: SkillRow[] = [];
  for (const entry of entries) {
    if (entry.startsWith(".") || !/\.md$/i.test(entry)) continue;
    const name = entry.slice(0, -3);
    if (!name.trim()) continue;
    let text: string;
    try {
      const path = join(dir, entry);
      if (!statSync(path).isFile()) continue;
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    const fm = parseFrontmatter(text);
    if (!fm.body.trim()) continue;
    const description = fm.fields.description ?? fm.body.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
    out.push({
      name,
      displayName: name,
      description,
      source,
      state: "on",
      advertised: true,
      lockedBy: "cli",
      kind: "prompt",
    });
  }
  return out;
}

const headerLinesToKv = (lines: string[]): string[] => {
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.includes("=")) {
      out.push(trimmed);
      continue;
    }
    const idx = trimmed.indexOf(":");
    if (idx <= 0) throw new ConfigError("bad_request", "Headers must be KEY=value or Header-Name: value.");
    out.push(`${trimmed.slice(0, idx).trim()}=${trimmed.slice(idx + 1).trim()}`);
  }
  return out;
};

const mcpServersOf = (doc: Record<string, any> | undefined): Record<string, any> => {
  const map = doc?.mcpServers;
  return isObj(map) ? map : {};
};

const statusOf = (raw: Record<string, any>): string => {
  if (raw.enabled === false) return "disabled";
  const state = typeof raw.state === "string" ? raw.state.toLowerCase() : "";
  if (state === "connected" || state === "ready" || state === "ok") return "connected";
  if (state === "failed" || state === "error") return "failed";
  if (state.includes("auth") || state.includes("login")) return "needs-auth";
  return raw.error ? "failed" : state || "pending";
};

const toolsOf = (raw: unknown): McpServerInfo["tools"] => {
  if (!Array.isArray(raw)) return undefined;
  const out: { name: string }[] = [];
  for (const t of raw) {
    if (typeof t === "string" && t) out.push({ name: t });
    else if (isObj(t) && typeof t.name === "string" && t.name) out.push({ name: t.name });
  }
  return out.length ? out : undefined;
};

export function createPiConfig(o: {
  agentDir?: string;
  home?: string;
  runner?: PiRunner;
  /** Held login process starter (default: `pi mcp login` in a managed PTY; tests inject a fake). */
  login?: PiLoginRunner;
  /** How long a waiting sign-in flow is kept before its process is ended (default `PI_LOGIN_FLOW_TIMEOUT_MS`; tests shorten it). */
  flowTimeoutMs?: number;
  onChanged: (kind: ConfigKind, cwd: string) => void;
}) {
  const run = o.runner ?? runPiCli;
  const startLogin = o.login ?? spawnPiLogin;
  const flowTimeoutMs = o.flowTimeoutMs ?? PI_LOGIN_FLOW_TIMEOUT_MS;
  const agentDir = o.agentDir ?? piAgentDir(process.env);
  const packageContext = (cwd: string): PiPackageContext => ({ agentDir, cwd, ...(o.home && { home: o.home }) });

  const runRaw = async (args: string[], cwd: string, timeoutMs = CLI_TIMEOUT_MS): Promise<PiRunResult> => {
    try {
      return await run(args, cwd, timeoutMs);
    } catch (e) {
      if (e instanceof ConfigError) throw e;
      throw new ConfigError("cli_failed", (e as Error).message);
    }
  };
  const write = async (args: string[], cwd: string, kind: ConfigKind, timeoutMs = CLI_TIMEOUT_MS): Promise<PiRunResult> => {
    const r = await runRaw(args, cwd, timeoutMs);
    if (r.code !== 0) throw new ConfigError(r.code === 127 ? "cli_missing" : "cli_failed", firstLine(r.stderr) || firstLine(r.stdout) || `pi exited with code ${r.code}`);
    o.onChanged(kind, cwd);
    return r;
  };

  type RequestOf<T> = T extends unknown ? Omit<T, "reqId" | "side"> : never;
  type McpMsg = RequestOf<Extract<ClientMessage, { type: `mcp.${string}` }>>;

  type LoginFlow = { handle: PiLoginHandle; timer: ReturnType<typeof setTimeout>; aborted: Promise<never>; abort: (reason: ConfigError) => void };
  const flows = new Map<string, LoginFlow>();
  const flowKey = (cwd: string, name: string) => `${cwd}\0${name}`;
  /** Removes the matching flow state and clears its timeout; returns it when this call removed it. */
  const detachFlow = (key: string, flow?: LoginFlow): LoginFlow | undefined => {
    const cur = flows.get(key);
    if (!cur || (flow && cur !== flow)) return undefined;
    flows.delete(key);
    clearTimeout(cur.timer);
    return cur;
  };
  const closeFlowHandle = (handle: PiLoginHandle) => {
    try {
      handle.close();
    } catch {
      // The process may already have exited.
    }
  };
  /** Ends the matching flow: removes it, aborts any pending wait, then closes its process handle. */
  const closeFlow = (key: string, flow?: LoginFlow, abort?: ConfigError) => {
    const cur = detachFlow(key, flow);
    if (!cur) return;
    // Reject any pending authenticate/oauthCallback wait before the fake or real handle settles `done`.
    if (abort) cur.abort(abort);
    closeFlowHandle(cur.handle);
  };
  const cancelSignIn = (cwd: string, name: string) => closeFlow(flowKey(cwd, name), undefined, new ConfigError("cancelled", "Sign-in cancelled"));
  const loginError = (e: unknown, secrets: readonly string[] = []): ConfigError => {
    if (e instanceof ConfigError) {
      if (e.code === "already_signed_in" || e.code === "cancelled") return e;
      const message = piLoginErrorMessage(e.message, e.message, secrets) || sanitizePiLoginText(e.message, secrets) || e.message;
      return new ConfigError(e.code, message);
    }
    const raw = (e as Error)?.message ?? String(e);
    return new ConfigError("cli_failed", piLoginErrorMessage(raw, "pi mcp login failed", secrets));
  };

  const globalMcpFile = () => join(agentDir, "mcp.json");
  const projectMcpFile = (cwd: string) => join(cwd, ".pi", "mcp.json");
  const definesServer = (file: string, name: string) => isObj(mcpServersOf(readJsonFile(file))[name]);
  /** `-l` when the explicit scope is project, else for older clients whose request omits scope, when the project file defines the server. */
  const loginLocal = (scope: unknown, name: string, cwd: string): boolean => {
    if (scope !== undefined) return piMcpScope(scope) === "project";
    return definesServer(projectMcpFile(cwd), name);
  };

  const mcpConfigOf = (name: string, scope: unknown, cwd: string): McpServerInfo["config"] => {
    const project = scope === "project";
    const file = project ? projectMcpFile(cwd) : globalMcpFile();
    let entry = mcpServersOf(readJsonFile(file))[name];
    if (!isObj(entry) && project) entry = mcpServersOf(readJsonFile(globalMcpFile()))[name];
    if (!isObj(entry)) return undefined;
    if (typeof entry.command === "string") return { type: "stdio", command: entry.command };
    if (typeof entry.url === "string") return { type: "http", url: redactUrl(entry.url) };
    return undefined;
  };

  async function mcp(msg: McpMsg, cwd: string): Promise<unknown> {
    switch (msg.type) {
      case "mcp.list": {
        const r = await runRaw(["mcp", "list", "--json"], cwd, MCP_LIST_TIMEOUT_MS);
        let raw: unknown;
        try {
          raw = JSON.parse(r.stdout.trim() || "null");
        } catch {
          throw new ConfigError("cli_failed", firstLine(r.stderr) || firstLine(r.stdout) || `unexpected output of pi mcp list`);
        }
        const list = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.servers) ? raw.servers : [];
        const servers: McpServerInfo[] = [];
        for (const s of list) {
          if (!isObj(s) || typeof s.name !== "string" || !s.name) continue;
          const scope = s.scope === "project" ? "project" : "user";
          const status = statusOf(s);
          const config = mcpConfigOf(s.name, s.scope, cwd);
          const tools = toolsOf(s.tools);
          servers.push({
            name: s.name,
            status,
            scope,
            source: "pi",
            ...(typeof s.error === "string" && s.error ? { error: s.error } : {}),
            ...(config && { config }),
            ...(tools && { tools }),
          });
        }
        return { servers, scopes: PI_MCP_SCOPES, scopeNotes: PI_MCP_SCOPE_NOTES } satisfies McpListResult;
      }
      case "mcp.add": {
        if (typeof msg.name !== "string" || !NAME.test(msg.name)) throw new ConfigError("bad_request", "Names can only contain letters, numbers, hyphens, and underscores.");
        const local = piMcpScope(msg.scope) === "project";
        const c = msg.config as McpAddConfig;
        if (!isObj(c)) throw new ConfigError("bad_request", "config required");
        let args: string[];
        if (c.transport === "stdio") {
          if (typeof c.command !== "string" || !c.command.trim()) throw new ConfigError("bad_request", "Enter a command.");
          if (!isStrings(c.args) || !isStrings(c.env) || c.env.some((e) => e.indexOf("=") <= 0)) throw new ConfigError("bad_request", "Environment variables must be KEY=value.");
          args = ["mcp", "add", msg.name, ...(local ? ["-l"] : []), ...c.env.flatMap((e) => ["--env", e]), "--", c.command.trim(), ...c.args];
        } else if (c.transport === "http") {
          if (typeof c.url !== "string" || !c.url.trim()) throw new ConfigError("bad_request", "Enter a URL.");
          if (!isStrings(c.headers)) throw new ConfigError("bad_request", "Headers must be strings.");
          args = ["mcp", "add", msg.name, ...(local ? ["-l"] : []), ...headerLinesToKv(c.headers).flatMap((h) => ["--header", h]), "--url", c.url.trim()];
        } else {
          throw new ConfigError("not_supported", "Pi does not support SSE MCP servers; use a stdio or HTTP server.");
        }
        await write(args, cwd, "mcp");
        return {};
      }
      case "mcp.remove": {
        if (typeof msg.name !== "string" || !NAME.test(msg.name)) throw new ConfigError("bad_request", "invalid server name");
        const local = piMcpScope(msg.scope) === "project";
        cancelSignIn(cwd, msg.name);
        await write(["mcp", "remove", msg.name, ...(local ? ["-l"] : [])], cwd, "mcp");
        return {};
      }
      case "mcp.toggle": {
        if (typeof msg.name !== "string" || !NAME.test(msg.name)) throw new ConfigError("bad_request", "invalid server name");
        if (typeof msg.enabled !== "boolean") throw new ConfigError("bad_request", "enabled must be a boolean");
        // The requested scope picks its own mcp.json; older clients omit it, and the defining file is found as before.
        const scope = msg.scope === undefined ? undefined : piMcpScope(msg.scope);
        const files = scope === "user" ? [globalMcpFile()] : scope === "project" ? [projectMcpFile(cwd)] : [projectMcpFile(cwd), globalMcpFile()];
        for (const file of files) {
          const doc = readJsonFile(file);
          const servers = mcpServersOf(doc);
          if (!isObj(servers[msg.name])) continue;
          const next = { ...doc!, mcpServers: { ...servers, [msg.name]: { ...servers[msg.name], enabled: msg.enabled } } };
          writeJsonFile(file, next);
          o.onChanged("mcp", cwd);
          return mcp({ type: "mcp.list", cwd }, cwd);
        }
        throw new ConfigError("not_found", `Server "${msg.name}" not found`);
      }
      case "mcp.reconnect": {
        if (typeof msg.name !== "string" || !NAME.test(msg.name)) throw new ConfigError("bad_request", "invalid server name");
        return mcp({ type: "mcp.list", cwd }, cwd);
      }
      case "mcp.clearAuth": {
        if (typeof msg.name !== "string" || !NAME.test(msg.name)) throw new ConfigError("bad_request", "invalid server name");
        const local = loginLocal(msg.scope, msg.name, cwd);
        cancelSignIn(cwd, msg.name);
        await write(["mcp", "logout", msg.name, ...(local ? ["-l"] : [])], cwd, "mcp");
        return {};
      }
      case "mcp.cancelAuth": {
        if (typeof msg.name !== "string" || !NAME.test(msg.name)) throw new ConfigError("bad_request", "invalid server name");
        cancelSignIn(cwd, msg.name);
        return {};
      }
      case "mcp.authenticate": {
        if (typeof msg.name !== "string" || !NAME.test(msg.name)) throw new ConfigError("bad_request", "invalid server name");
        const local = loginLocal(msg.scope, msg.name, cwd);
        const key = flowKey(cwd, msg.name);
        if (flows.has(key)) throw new ConfigError("bad_request", `A sign-in is already waiting for server "${msg.name}". Cancel it first.`);
        let handle: PiLoginHandle;
        try {
          handle = startLogin(["mcp", "login", msg.name, ...(local ? ["-l"] : [])], cwd);
        } catch (e) {
          throw loginError(e);
        }
        let abortFlow!: (reason: ConfigError) => void;
        const aborted = new Promise<never>((_, reject) => (abortFlow = reject));
        void aborted.catch(() => {});
        // A timeout/cancel may leave a late rejection unobserved; mark both handle promises handled.
        void handle.authUrl.catch(() => {});
        void handle.done.catch(() => {});
        let flow: LoginFlow;
        const timer = setTimeout(
          () => closeFlow(key, flow, new ConfigError("cli_timeout", timeoutMessage(flowTimeoutMs, "Pi CLI"))),
          flowTimeoutMs,
        );
        timer.unref?.();
        flow = { handle, timer, aborted, abort: abortFlow };
        flows.set(key, flow);
        void handle.done.then(() => closeFlow(key, flow));
        try {
          const authUrl = await withCliTimeout(Promise.race([handle.authUrl, aborted]), CLI_TIMEOUT_MS, "Pi CLI");
          return { authUrl, requiresUserAction: true } satisfies McpAuthResult;
        } catch (e) {
          closeFlow(key, flow);
          if (e instanceof ConfigError && e.code === "already_signed_in") {
            o.onChanged("mcp", cwd);
            return { requiresUserAction: false } satisfies McpAuthResult;
          }
          throw loginError(e);
        }
      }
      case "mcp.oauthCallback": {
        if (typeof msg.name !== "string" || !NAME.test(msg.name)) throw new ConfigError("bad_request", "invalid server name");
        if (typeof msg.callbackUrl !== "string" || !msg.callbackUrl.trim()) throw new ConfigError("bad_request", "callbackUrl required");
        const callbackUrl = msg.callbackUrl.trim();
        if (/[\r\n\0]/.test(callbackUrl)) throw new ConfigError("bad_request", "callbackUrl must be a single line");
        const key = flowKey(cwd, msg.name);
        const flow = flows.get(key);
        if (!flow) throw new ConfigError("not_found", `No sign-in is waiting for server "${msg.name}"`);
        let result: PiRunResult;
        try {
          flow.handle.submit(callbackUrl);
          result = await withCliTimeout(Promise.race([flow.handle.done, flow.aborted]), CLI_TIMEOUT_MS, "Pi CLI");
        } catch (e) {
          closeFlow(key, flow);
          throw loginError(e, [callbackUrl]);
        }
        closeFlow(key, flow);
        if (result.code !== 0) {
          throw new ConfigError(
            result.code === 127 ? "cli_missing" : "cli_failed",
            piLoginErrorMessage(result.stderr || result.stdout, `pi exited with code ${result.code}`, [callbackUrl]),
          );
        }
        o.onChanged("mcp", cwd);
        return {};
      }
    }
  }

  type SkillsMsg = RequestOf<Extract<ClientMessage, { type: `skills.${string}` }>>;
  async function skills(msg: SkillsMsg, cwd: string): Promise<unknown> {
    if (msg.type === "skills.setState") throw new ConfigError("not_supported", "Pi manages skills and prompt templates as files; change them in the Pi agent or project folders.");
    const home = o.home ?? (process.env.HOME || homedir());
    const settingsSkills = (file: string, source: string): { dirs: SkillRow[]; promptRows: SkillRow[] } => {
      const doc = readJsonFile(file);
      const base = dirname(file);
      const resolvePath = (p: string) => {
        const v = p.trim();
        if (!v || v.startsWith("!") || v.startsWith("-")) return undefined;
        const clean = v.startsWith("+") ? v.slice(1) : v;
        if (clean.startsWith("~/")) return join(home, clean.slice(2));
        return clean.startsWith("/") ? clean : resolve(base, clean);
      };
      const dirs: SkillRow[] = [];
      const prompts: SkillRow[] = [];
      const scan = (list: unknown, into: "skills" | "prompts") => {
        if (!Array.isArray(list)) return;
        for (const item of list) {
          if (typeof item !== "string") continue;
          const p = resolvePath(item);
          if (!p || !existsSync(p)) continue;
          if (into === "skills") {
            try {
              if (statSync(p).isDirectory()) dirs.push(...readPiSkills(p, source));
              else if (p.endsWith("/SKILL.md") || p.endsWith("\\SKILL.md")) {
                const fm = parseFrontmatter(readFileSync(p, "utf8")).fields;
                const name = fm.name || dirname(p).split(/[\\/]/).pop() || "skill";
                dirs.push({ name, displayName: name, description: fm.description ?? "", source, state: "on", advertised: true, lockedBy: "cli", kind: "skill" });
              }
            } catch {}
          } else {
            try {
              if (statSync(p).isDirectory()) prompts.push(...readPiPrompts(p, source));
              else if (/\.md$/i.test(p)) {
                const text = readFileSync(p, "utf8");
                const fm = parseFrontmatter(text);
                if (fm.body.trim()) {
                  const name = p.split(/[\\/]/).pop()!.replace(/\.md$/i, "");
                  prompts.push({ name, displayName: name, description: fm.fields.description ?? "", source, state: "on", advertised: true, lockedBy: "cli", kind: "prompt" });
                }
              }
            } catch {}
          }
        }
      };
      scan(doc?.skills, "skills");
      scan(doc?.prompts, "prompts");
      return { dirs, promptRows: prompts };
    };
    // Project `.agents/skills` directories from the working directory up to the repository root (or `/`).
    const agentsSkillsDirs = (start: string): string[] => {
      const out: string[] = [];
      let dir = resolve(start);
      for (let i = 0; i < 32; i++) {
        out.push(join(dir, ".agents", "skills"));
        if (existsSync(join(dir, ".git"))) break;
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      return out;
    };
    const userSettings = settingsSkills(join(agentDir, "settings.json"), "user");
    const projectSettings = settingsSkills(join(cwd, ".pi", "settings.json"), "project");
    const packageResources = resolvePiSettingsPackageResources(
      { user: join(agentDir, "settings.json"), project: join(cwd, ".pi", "settings.json") },
      packageContext(cwd),
    );
    const packageRows = (type: "skills" | "prompts", scope: "user" | "project"): SkillRow[] => {
      const out: SkillRow[] = [];
      for (const resource of packageResources[type]) {
        if (resource.scope !== scope) continue;
        const row = type === "skills" ? skillRowFromFile(resource.file, scope) : promptRowFromFile(resource.file, scope);
        if (row) out.push(row);
      }
      return out;
    };
    const rows: SkillRow[] = [
      ...readPiSkills(join(agentDir, "skills"), "user"),
      ...readPiSkills(join(home, ".agents", "skills"), "user"),
      ...userSettings.dirs,
      ...packageRows("skills", "user"),
      ...readPiPrompts(join(agentDir, "prompts"), "user"),
      ...userSettings.promptRows,
      ...packageRows("prompts", "user"),
      ...readPiSkills(join(cwd, ".pi", "skills"), "project"),
      ...agentsSkillsDirs(cwd).flatMap((d) => (existsSync(d) ? readPiSkills(d, "project") : [])),
      ...projectSettings.dirs,
      ...packageRows("skills", "project"),
      ...readPiPrompts(join(cwd, ".pi", "prompts"), "project"),
      ...projectSettings.promptRows,
      ...packageRows("prompts", "project"),
    ];
    const seen = new Set<string>();
    const unique = rows.filter((r) => (seen.has(r.name) ? false : (seen.add(r.name), true))).sort((a, b) => a.source.localeCompare(b.source) || a.name.localeCompare(b.name));
    return { skills: unique } satisfies SkillsResult;
  }

  type PluginsMsg = RequestOf<Extract<ClientMessage, { type: `plugins.${string}` | `marketplace.${string}` }>>;
  async function plugins(msg: PluginsMsg, cwd: string): Promise<unknown> {
    const done = (): PluginWriteResult => ({ reload: { reloaded: 0, failed: [], errorCount: 0 } });
    const globalSettings = () => join(agentDir, "settings.json");
    const projectSettings = () => join(cwd, ".pi", "settings.json");
    const entriesOf = (file: string, scope: "user" | "project"): { id: string; scope: "user" | "project" }[] =>
      resolvePiSettingsPackages(file, scope, packageContext(cwd)).map(({ source, scope }) => ({ id: source, scope }));
    switch (msg.type) {
      case "plugins.list": {
        const installed: InstalledPlugin[] = [
          ...resolvePiSettingsPackages(globalSettings(), "user", packageContext(cwd)),
          ...resolvePiSettingsPackages(projectSettings(), "project", packageContext(cwd)),
        ].map(({ source: id, scope, kind, manifest }) => ({
          id,
          scope,
          enabled: true,
          updatable: kind !== "local",
          toggleable: false,
          ...(manifest?.name && { name: manifest.name }),
          ...(manifest?.description && { description: manifest.description }),
          ...(manifest?.version && { version: manifest.version }),
        }));
        return {
          installed,
          available: [],
          marketplaces: [],
          sourceInstall: true,
          marketplacesSupported: false,
          scopes: PI_PACKAGE_SCOPES,
          scopeNotes: PI_PACKAGE_SCOPE_NOTES,
        };
      }
      case "plugins.install": {
        const source = arg(msg.pluginId, "pluginId");
        const local = piPackageScope(msg.scope) === "project";
        await write(["install", source, ...(local ? ["-l"] : [])], cwd, "plugins", FETCH_TIMEOUT_MS);
        return done();
      }
      case "plugins.uninstall": {
        const source = arg(msg.pluginId, "pluginId");
        const local = msg.scope === undefined ? entriesOf(projectSettings(), "project").some((e) => e.id === source) : piPackageScope(msg.scope) === "project";
        await write(["remove", source, ...(local ? ["-l"] : [])], cwd, "plugins");
        return done();
      }
      case "plugins.update": {
        const source = arg(msg.pluginId, "pluginId");
        const r = await write(["update", "--extension", source], cwd, "plugins", FETCH_TIMEOUT_MS);
        return { outcome: "ok", message: firstLine(r.stdout) || undefined } satisfies PluginUpdateResult;
      }
      case "plugins.setEnabled":
        throw new ConfigError("not_supported", "Pi packages have no enabled flag; remove the package to disable it.");
      case "plugins.reload":
        return done();
      case "marketplace.list":
        return { marketplaces: [] };
      case "marketplace.add":
      case "marketplace.remove":
      case "marketplace.update":
        throw new ConfigError("not_supported", "Pi has no marketplace catalogs; install packages with pi install (npm, git or a local path).");
    }
  }

  return { mcp, skills, plugins };
}
