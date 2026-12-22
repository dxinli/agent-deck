// The Codex CLI's config dialogs (follow-up of ADR-0012 §6): MCP servers through `codex mcp …`, plugins and marketplaces
// through `codex plugin …`, and the Codex skills listed read-only from CODEX_HOME/skills. The Claude control channel and
// `claude plugin` do not apply to Codex; the dialog wire shapes stay the same so the web UI needs no CLI branch.
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AvailablePlugin,
  ClientMessage,
  ConfigKind,
  InstalledPlugin,
  MarketplaceInfo,
  McpAddConfig,
  McpAuthResult,
  McpListResult,
  McpServerInfo,
  PluginUpdateFailure,
  PluginUpdateResult,
  PluginWriteResult,
  SkillRow,
  SkillsResult,
} from "@claude-ui/protocol";
import { codexBin, CODEX_MISSING_HINT } from "./codex-bin.ts";
import { ConfigError, redactUrl, timeoutMessage } from "./config.ts";
import { redact } from "./plugins.ts";

export type CodexRunResult = { code: number; stdout: string; stderr: string };
/** One-shot Codex CLI call: optional env (the account test's isolated CODEX_HOME/CODEX_API_KEY) and stdin (closed even when absent). */
export type CodexRunner = (args: string[], cwd: string, timeoutMs?: number, env?: NodeJS.ProcessEnv, stdin?: string) => Promise<CodexRunResult>;

const CLI_TIMEOUT_MS = 30_000;
const FETCH_TIMEOUT_MS = 5 * 60_000;
const NAME = /^[A-Za-z0-9_-]+$/;
const isStrings = (a: unknown): a is string[] => Array.isArray(a) && a.every((x) => typeof x === "string");
const firstLine = (t: string) => t.trim().split("\n")[0]?.trim() ?? "";

/** execFile of the Codex CLI on PATH: 30 s timeout unless asked, 10 MB output. Arguments may hold keys: never logged. */
export const runCodexCli: CodexRunner = (args, cwd, timeoutMs = CLI_TIMEOUT_MS, env = process.env, stdin) =>
  new Promise((resolve, reject) => {
    let bin: string;
    try {
      bin = codexBin();
    } catch (e) {
      return reject(new ConfigError("cli_missing", `${(e as Error).message}. ${CODEX_MISSING_HINT}`));
    }
    const child = execFile(bin, args, { cwd, env, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err?.killed) return reject(new ConfigError("cli_timeout", timeoutMessage(timeoutMs).replace("Claude CLI", "Codex CLI")));
      if (err && typeof err.code !== "number") return reject(new ConfigError("cli_failed", err.message));
      resolve({ code: err ? (err.code as number) : 0, stdout, stderr });
    });
    // A child that exits before reading stdin makes the pipe emit EPIPE; without a listener that kills the daemon.
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin);
  });

export type CodexLoginHandle = {
  /** Resolves with the authorization URL printed by `codex mcp login --no-browser`. */
  authUrl: Promise<string>;
  /** Writes the pasted redirect URL as the single line the CLI reads from stdin. */
  submit(callbackUrl: string): void;
  /** Resolves when the login process exits; never rejects (a spawn error resolves a non-zero result). */
  done: Promise<CodexRunResult>;
  /** Ends the login process (replaced, timed out or finished). */
  close(): void;
};
export type CodexLoginRunner = (args: string[], cwd: string) => CodexLoginHandle;

const LOGIN_OUTPUT_LIMIT = 256 * 1024;
/** A held `codex mcp login` process is ended after this long without a pasted callback. */
const LOGIN_FLOW_TIMEOUT_MS = 10 * 60_000;

/** The authorization URL of `codex mcp login --no-browser` output: the URL line after its prompt, else the first URL printed. `final` false waits for the line ending when the process is still printing. */
export function codexLoginAuthUrl(output: string, final = true): string | undefined {
  const marker = output.indexOf("Authorize the MCP server");
  const text = marker >= 0 ? output.slice(marker) : output;
  const ended = /\r?\n$/.test(text);
  const lines = text.split(/\r?\n/);
  for (const raw of final || ended ? lines : lines.slice(0, -1)) {
    const line = raw.trim();
    if (/^https?:\/\/\S+$/.test(line)) return line;
  }
  if (!final && !ended) return undefined;
  const m = /https?:\/\/[^\s"'<>`]+/.exec(text);
  return m?.[0]?.replace(/[),.;]+$/, "");
}

/** Starts `codex mcp login` as a process held open for the pasted callback URL. `submit` writes the line and closes stdin. */
export const spawnCodexLogin: CodexLoginRunner = (args, cwd) => {
  let bin: string;
  try {
    bin = codexBin();
  } catch (e) {
    throw new ConfigError("cli_missing", `${(e as Error).message}. ${CODEX_MISSING_HINT}`);
  }
  const child = spawn(bin, args, { cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let settledUrl = false;
  let resolveUrl!: (u: string) => void;
  let rejectUrl!: (e: Error) => void;
  const authUrl = new Promise<string>((res, rej) => ((resolveUrl = res), (rejectUrl = rej)));
  // The caller awaits authUrl; mark it handled so a late spawn error before that await cannot crash the daemon.
  void authUrl.catch(() => {});
  let resolveDone!: (r: CodexRunResult) => void;
  const done = new Promise<CodexRunResult>((res) => (resolveDone = res));
  const add = (prev: string, chunk: string) => (prev.length >= LOGIN_OUTPUT_LIMIT ? prev : (prev + chunk).slice(0, LOGIN_OUTPUT_LIMIT));
  const scan = (final = false) => {
    if (settledUrl) return;
    const url = codexLoginAuthUrl(stderr && stdout ? `${stdout}\n${stderr}` : stdout || stderr, final);
    if (url) (settledUrl = true), resolveUrl(url);
  };
  const append = (chunk: string, err: boolean) => {
    if (err) stderr = add(stderr, chunk);
    else stdout = add(stdout, chunk);
    scan();
  };
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (c: string) => append(c, false));
  child.stderr?.on("data", (c: string) => append(c, true));
  child.stdin?.on("error", () => {});
  child.on("error", (e) => {
    if (!settledUrl) (settledUrl = true), rejectUrl(new ConfigError("cli_failed", e.message));
    resolveDone({ code: 127, stdout, stderr: `${stderr}${stderr ? "\n" : ""}${e.message}` });
  });
  child.on("close", (code, signal) => {
    scan(true);
    const result = { code: code ?? (signal ? 1 : 0), stdout, stderr };
    if (!settledUrl) {
      settledUrl = true;
      rejectUrl(new ConfigError(result.code === 127 ? "cli_missing" : "cli_failed", firstLine(stderr) || firstLine(stdout) || `codex mcp login exited with code ${result.code}`));
    }
    resolveDone(result);
  });
  let closed = false;
  return {
    authUrl,
    submit(callbackUrl) {
      try {
        child.stdin?.write(`${callbackUrl}\n`);
        child.stdin?.end();
      } catch {
        // The process may have exited; `done` carries its result.
      }
    },
    done,
    close() {
      if (closed) return;
      closed = true;
      try {
        child.stdin?.end();
      } catch {
        // Already closed.
      }
      try {
        child.kill();
      } catch {
        // Already exited.
      }
    },
  };
};

const arg = (v: unknown, what: string) => {
  if (typeof v !== "string" || !v.trim() || /[\n\r\0]/.test(v)) throw new ConfigError("bad_request", `${what} required`);
  return v.trim();
};

type RawMcp = { name?: unknown; enabled?: unknown; disabled_reason?: unknown; transport?: Record<string, unknown>; auth_status?: unknown };
const toMcp = (s: RawMcp): McpServerInfo | undefined => {
  if (typeof s?.name !== "string" || !s.name) return undefined;
  const t = s.transport && typeof s.transport === "object" ? s.transport : {};
  const rawType = typeof t.type === "string" ? t.type : "stdio";
  // Codex CLI reports HTTP transports as streamable_http; the dialog knows HTTP (and its OAuth actions) as http.
  const type = rawType === "streamable_http" ? "http" : rawType;
  const auth = typeof s.auth_status === "string" ? s.auth_status : "";
  return {
    name: s.name,
    status: s.enabled === false ? "disabled" : auth === "not_logged_in" ? "needs-auth" : "connected",
    scope: "user",
    source: "codex",
    config: {
      type,
      ...(typeof t.command === "string" && { command: t.command }),
      ...(typeof t.url === "string" && { url: redactUrl(t.url) }),
    },
    ...(typeof s.disabled_reason === "string" && s.disabled_reason ? { error: s.disabled_reason } : {}),
  };
};

type RawPlugin = {
  pluginId?: unknown;
  id?: unknown;
  name?: unknown;
  marketplaceName?: unknown;
  version?: unknown;
  installed?: unknown;
  enabled?: unknown;
  description?: unknown;
  source?: { source?: unknown; path?: unknown; url?: unknown };
  marketplaceSource?: RawMarketSource;
};
type RawMarketSource = { sourceType?: unknown; source?: unknown };
type RawMarket = { name?: unknown; root?: unknown; path?: unknown; marketplaceSource?: RawMarketSource };

const pluginIdOf = (p: RawPlugin): string | undefined => {
  if (typeof p.pluginId === "string" && p.pluginId) return p.pluginId;
  if (typeof p.id === "string" && p.id) return p.id;
  if (typeof p.name !== "string" || !p.name) return undefined;
  return typeof p.marketplaceName === "string" && p.marketplaceName ? `${p.name}@${p.marketplaceName}` : p.name;
};

const sourceUrlOf = (source: RawPlugin["source"]): string | undefined => {
  const url = source && typeof source === "object" ? source.url : undefined;
  return typeof url === "string" && /^https?:\/\//i.test(url) ? redact(url) : undefined;
};

const sourceTypeOf = (s: RawMarketSource | undefined): string | undefined =>
  s && typeof s === "object" && typeof s.sourceType === "string" && s.sourceType ? s.sourceType : undefined;

const toMarket = (m: RawMarket): MarketplaceInfo | undefined => {
  if (typeof m?.name !== "string" || !m.name) return undefined;
  const root = typeof m.root === "string" ? m.root : typeof m.path === "string" ? m.path : undefined;
  const sourceType = sourceTypeOf(m.marketplaceSource);
  const origin = typeof m.marketplaceSource?.source === "string" ? m.marketplaceSource.source : undefined;
  if (sourceType && sourceType !== "local" && origin) return { name: m.name, source: "git", url: redactUrl(redact(origin)), official: m.name === "openai-curated" };
  return { name: m.name, source: "directory", ...(root && { path: root }), official: m.name === "openai-curated" };
};

const updateFailureKind = (message: string): PluginUpdateFailure =>
  /could not resolve host|failed to (?:fetch|clone|download)|fetch failed|getaddrinfo|connect E[A-Z]+|network unreachable|connection (?:refused|reset|timed out)/i.test(message) ? "network" : "other";

/** The CLI's error line from a run that failed (`execFile` puts the command line first), redacted. */
const updateErrorMessage = (raw: string): string => {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => !/^Command failed:/i.test(l)) ?? lines[0] ?? "";
  return redact(line.replace(/^Error:\s*/i, ""));
};

type Frontmatter = { name?: string; description?: string };
/** Frontmatter of a Codex markdown file (plain `key: value` lines between --- markers). `ok`: false when an opening `---` has no closing line. */
function parseFrontmatter(text: string): { ok: boolean; fields: Frontmatter; body: string } {
  const src = text.replace(/^\uFEFF/, "");
  const m = /^---\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(src);
  if (!m) return { ok: !/^---(?:\r?\n|$)/.test(src), fields: {}, body: src };
  const fields: Frontmatter = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^(name|description):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const value = kv[2]!.trim().replace(/^(['"])([\s\S]*)\1$/, "$2");
    if (value) fields[kv[1] as "name" | "description"] = value;
  }
  return { ok: true, fields, body: src.slice(m[0].length) };
}

/** Frontmatter `name` and `description` of a Codex SKILL.md. */
export function skillFrontmatter(text: string): { name?: string; description?: string } {
  return parseFrontmatter(text).fields;
}

/** Updates (or inserts) `enabled = true|false` in the TOML table whose trimmed header matches; undefined when the table is absent. Comments and other tables stay untouched. */
function setTableEnabledInConfig(text: string, isHeader: (trimmed: string) => boolean, enabled: boolean): string | undefined {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => isHeader(l.trim()));
  if (start < 0) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  const line = `enabled = ${enabled ? "true" : "false"}`;
  for (let i = start + 1; i < end; i++) {
    if (/^\s*enabled\s*=/.test(lines[i]!)) {
      lines[i] = line;
      return lines.join("\n");
    }
  }
  lines.splice(start + 1, 0, line);
  return lines.join("\n");
}

const headerMatches = (header: string) => (t: string) => t === header || t.startsWith(`${header} `) || t.startsWith(`${header}#`) || t.startsWith(`${header}\t`);

/** Updates (or inserts) `enabled = true|false` in the `[mcp_servers.<name>]` table of config.toml; undefined when the table is absent. */
export function setMcpEnabledInConfig(text: string, name: string, enabled: boolean): string | undefined {
  return setTableEnabledInConfig(text, headerMatches(`[mcp_servers.${name}]`), enabled);
}

/** Updates (or inserts) `enabled = true|false` in the `[plugins."<id>"]` table of config.toml; undefined when the table is absent. */
export function setPluginEnabledInConfig(text: string, pluginId: string, enabled: boolean): string | undefined {
  const headers = [`[plugins."${pluginId}"]`, `[plugins.'${pluginId}']`, `[plugins.${pluginId}]`].map(headerMatches);
  return setTableEnabledInConfig(text, (t) => headers.some((h) => h(t)), enabled);
}

/** Every SKILL.md under a skills folder (depth-bounded), as the dialog lists them. `source`: "system" under `.system`, else the given source. */
export function readCodexSkills(dir: string, source: string, depth = 0): SkillRow[] {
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
    if (st.isDirectory()) {
      const childSource = entry === ".system" ? "system" : source;
      const skillFile = join(path, "SKILL.md");
      if (existsSync(skillFile)) {
        try {
          const fm = skillFrontmatter(readFileSync(skillFile, "utf8"));
          const name = fm.name || entry;
          out.push({
            name,
            displayName: name,
            description: fm.description ?? "",
            source: childSource,
            state: "on",
            advertised: true,
            lockedBy: "cli",
            kind: "skill",
          });
        } catch {
          // An unreadable skill is skipped; the dialog still lists the others.
        }
      }
      out.push(...readCodexSkills(path, childSource, depth + 1));
    }
  }
  return out;
}

/** Skills shipped by installed Codex plugins under CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<version>/skills. */
export function readCodexPluginSkills(dir: string, depth = 0): SkillRow[] {
  if (depth > 5) return [];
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
    if (entry === "skills") out.push(...readCodexSkills(path, "plugin"));
    else out.push(...readCodexPluginSkills(path, depth + 1));
  }
  return out;
}

/** Custom prompt files (`*.md`) directly in a Codex prompts folder: name from the filename, description from frontmatter. Unreadable or malformed files are skipped. */
export function readCodexPrompts(dir: string, source: string): SkillRow[] {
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
    if (!fm.ok || !fm.body.trim()) continue;
    out.push({
      name,
      displayName: name,
      description: fm.fields.description ?? "",
      source,
      state: "on",
      advertised: true,
      lockedBy: "cli",
      kind: "prompt",
    });
  }
  return out;
}

export function createCodexConfig(o: { codexHome?: string; runner?: CodexRunner; login?: CodexLoginRunner; onChanged: (kind: ConfigKind, cwd: string) => void }) {
  const run = o.runner ?? runCodexCli;
  const startLogin = o.login ?? spawnCodexLogin;
  const codexHome = o.codexHome ?? (process.env.CODEX_HOME?.trim() || `${process.env.HOME ?? ""}/.codex`);
  type LoginFlow = { handle: CodexLoginHandle; timer: ReturnType<typeof setTimeout> };
  const flows = new Map<string, LoginFlow>();
  const dropFlow = (name: string, flow?: LoginFlow) => {
    const cur = flows.get(name);
    if (!cur || (flow && cur !== flow)) return;
    flows.delete(name);
    clearTimeout(cur.timer);
    cur.handle.close();
  };
  const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new ConfigError("cli_timeout", timeoutMessage(ms).replace("Claude CLI", "Codex CLI"))), ms)))]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  };

  const json = async (args: string[], cwd: string, timeoutMs = CLI_TIMEOUT_MS): Promise<unknown> => {
    const r = await run(args, cwd, timeoutMs);
    if (r.code !== 0) throw new ConfigError(r.code === 127 ? "cli_missing" : "cli_failed", firstLine(r.stderr) || firstLine(r.stdout) || `codex exited with code ${r.code}`);
    try {
      return JSON.parse(r.stdout.trim() || "null");
    } catch {
      throw new ConfigError("cli_failed", `unexpected output of codex ${args.slice(0, 3).join(" ")}`);
    }
  };
  const write = async (args: string[], cwd: string, kind: ConfigKind, timeoutMs = CLI_TIMEOUT_MS) => {
    const r = await run(args, cwd, timeoutMs);
    if (r.code !== 0) throw new ConfigError(r.code === 127 ? "cli_missing" : "cli_failed", firstLine(r.stderr) || firstLine(r.stdout) || `codex exited with code ${r.code}`);
    o.onChanged(kind, cwd);
  };

  type RequestOf<T> = T extends unknown ? Omit<T, "reqId" | "side"> : never;
type McpMsg = RequestOf<Extract<ClientMessage, { type: `mcp.${string}` }>>;
  async function mcp(msg: McpMsg, cwd: string): Promise<unknown> {
    switch (msg.type) {
      case "mcp.list": {
        const raw = await json(["mcp", "list", "--json"], cwd);
        const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray((raw as { mcpServers?: unknown }).mcpServers) ? (raw as { mcpServers: unknown[] }).mcpServers : [];
        return { servers: (list as RawMcp[]).map(toMcp).filter((x): x is McpServerInfo => !!x), fixedScope: "user" } satisfies McpListResult;
      }
      case "mcp.add": {
        if (typeof msg.name !== "string" || !NAME.test(msg.name)) throw new ConfigError("bad_request", "Names can only contain letters, numbers, hyphens, and underscores.");
        const c = msg.config as McpAddConfig;
        if (typeof c !== "object" || c === null) throw new ConfigError("bad_request", "config required");
        let args: string[];
        if (c.transport === "stdio") {
          if (typeof c.command !== "string" || !c.command.trim()) throw new ConfigError("bad_request", "Enter a command.");
          if (!isStrings(c.args) || !isStrings(c.env) || c.env.some((e) => e.indexOf("=") <= 0)) throw new ConfigError("bad_request", "Environment variables must be KEY=value.");
          args = ["mcp", "add", ...c.env.flatMap((e) => ["--env", e]), msg.name, "--", c.command, ...c.args];
        } else if (c.transport === "http") {
          if (typeof c.url !== "string" || !c.url.trim()) throw new ConfigError("bad_request", "Enter a URL.");
          if (!isStrings(c.headers) || c.headers.length) throw new ConfigError("not_supported", "Codex CLI does not support custom MCP headers from the app; use its config.toml.");
          args = ["mcp", "add", msg.name, "--url", c.url.trim()];
        } else {
          throw new ConfigError("not_supported", "Codex CLI does not support SSE MCP servers; use a stdio or HTTP server.");
        }
        await write(args, cwd, "mcp");
        return {};
      }
      case "mcp.remove": {
        if (typeof msg.name !== "string" || !NAME.test(msg.name)) throw new ConfigError("bad_request", "invalid server name");
        await write(["mcp", "remove", msg.name], cwd, "mcp");
        return {};
      }
      case "mcp.toggle": {
        if (typeof msg.name !== "string" || !NAME.test(msg.name)) throw new ConfigError("bad_request", "invalid server name");
        if (typeof msg.enabled !== "boolean") throw new ConfigError("bad_request", "enabled must be a boolean");
        const file = join(codexHome, "config.toml");
        let text = "";
        try {
          text = readFileSync(file, "utf8");
        } catch {
          throw new ConfigError("not_found", `Server "${msg.name}" not found`);
        }
        const next = setMcpEnabledInConfig(text, msg.name, msg.enabled);
        if (next === undefined) throw new ConfigError("not_found", `Server "${msg.name}" not found`);
        writeFileSync(file, next, "utf8");
        o.onChanged("mcp", cwd);
        return mcp({ type: "mcp.list", cwd }, cwd);
      }
      case "mcp.reconnect": {
        if (typeof msg.name !== "string" || !NAME.test(msg.name)) throw new ConfigError("bad_request", "invalid server name");
        // Codex has no per-server reconnect command; a fresh `mcp list --json` reads the CLI's current view.
        return mcp({ type: "mcp.list", cwd }, cwd);
      }
      case "mcp.clearAuth": {
        if (typeof msg.name !== "string" || !NAME.test(msg.name)) throw new ConfigError("bad_request", "invalid server name");
        dropFlow(msg.name);
        await write(["mcp", "logout", msg.name], cwd, "mcp");
        return {};
      }
      case "mcp.authenticate": {
        if (typeof msg.name !== "string" || !NAME.test(msg.name)) throw new ConfigError("bad_request", "invalid server name");
        dropFlow(msg.name);
        let handle: CodexLoginHandle;
        try {
          handle = startLogin(["mcp", "login", "--no-browser", msg.name], cwd);
        } catch (e) {
          throw e instanceof ConfigError ? e : new ConfigError("cli_failed", (e as Error).message);
        }
        let flow: LoginFlow;
        const timer = setTimeout(() => dropFlow(msg.name as string, flow), LOGIN_FLOW_TIMEOUT_MS);
        timer.unref?.();
        flow = { handle, timer };
        flows.set(msg.name, flow);
        try {
          const authUrl = await withTimeout(handle.authUrl, CLI_TIMEOUT_MS);
          return { authUrl, requiresUserAction: true } satisfies McpAuthResult;
        } catch (e) {
          dropFlow(msg.name, flow);
          throw e instanceof ConfigError ? e : new ConfigError("cli_failed", (e as Error).message);
        }
      }
      case "mcp.oauthCallback": {
        if (typeof msg.name !== "string" || !NAME.test(msg.name)) throw new ConfigError("bad_request", "invalid server name");
        if (typeof msg.callbackUrl !== "string" || !msg.callbackUrl.trim()) throw new ConfigError("bad_request", "callbackUrl required");
        const flow = flows.get(msg.name);
        if (!flow) throw new ConfigError("not_found", `No sign-in is waiting for server "${msg.name}"`);
        let result: CodexRunResult;
        try {
          flow.handle.submit(msg.callbackUrl.trim());
          result = await withTimeout(flow.handle.done, CLI_TIMEOUT_MS);
        } catch (e) {
          dropFlow(msg.name, flow);
          throw e instanceof ConfigError ? e : new ConfigError("cli_failed", (e as Error).message);
        }
        dropFlow(msg.name, flow);
        if (result.code !== 0) throw new ConfigError(result.code === 127 ? "cli_missing" : "cli_failed", firstLine(result.stderr) || firstLine(result.stdout) || `codex exited with code ${result.code}`);
        o.onChanged("mcp", cwd);
        return {};
      }
    }
  }

  type SkillsMsg = RequestOf<Extract<ClientMessage, { type: `skills.${string}` }>>;
  async function skills(msg: SkillsMsg, cwd: string): Promise<unknown> {
    if (msg.type === "skills.setState") throw new ConfigError("not_supported", "Codex CLI manages skill state itself; change it in Codex.");
    const rows = [
      ...readCodexSkills(join(codexHome, "skills"), "user"),
      ...readCodexSkills(join(cwd, ".codex", "skills"), "project"),
      ...readCodexPluginSkills(join(codexHome, "plugins", "cache")),
      ...readCodexPrompts(join(codexHome, "prompts"), "user"),
      ...readCodexPrompts(join(cwd, ".codex", "prompts"), "project"),
    ];
    const seen = new Set<string>();
    const unique = rows.filter((r) => (seen.has(r.name) ? false : (seen.add(r.name), true))).sort((a, b) => a.source.localeCompare(b.source) || a.name.localeCompare(b.name));
    return { skills: unique } satisfies SkillsResult;
  }

  type PluginsMsg = RequestOf<Extract<ClientMessage, { type: `plugins.${string}` | `marketplace.${string}` }>>;
  async function plugins(msg: PluginsMsg, cwd: string): Promise<unknown> {
    const marketList = async () => {
      const raw = await json(["plugin", "marketplace", "list", "--json"], cwd);
      const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray((raw as { marketplaces?: unknown }).marketplaces) ? (raw as { marketplaces: unknown[] }).marketplaces : [];
      const sourceTypes = new Map<string, string>();
      const marketplaces = (list as RawMarket[])
        .map((m) => {
          const type = sourceTypeOf(m.marketplaceSource);
          if (typeof m?.name === "string" && m.name && type) sourceTypes.set(m.name, type);
          return toMarket(m);
        })
        .filter((x): x is MarketplaceInfo => !!x);
      return { marketplaces, sourceTypes };
    };
    const done = (): PluginWriteResult => ({ reload: { reloaded: 0, failed: [], errorCount: 0 } });
    switch (msg.type) {
      case "plugins.list": {
        const [raw, markets] = await Promise.all([json(["plugin", "list", "--json", "--available"], cwd, FETCH_TIMEOUT_MS), marketList()]);
        const obj = raw && typeof raw === "object" ? (raw as { installed?: unknown; available?: unknown }) : {};
        const installedRaw = Array.isArray(obj.installed) ? (obj.installed as RawPlugin[]) : [];
        const availableRaw = Array.isArray(obj.available) ? (obj.available as RawPlugin[]) : [];
        const installed: InstalledPlugin[] = installedRaw.flatMap((p) => {
          const id = pluginIdOf(p);
          if (!id) return [];
          const marketplaceName = typeof p.marketplaceName === "string" && p.marketplaceName ? p.marketplaceName : id.includes("@") ? id.slice(id.lastIndexOf("@") + 1) : "";
          const sourceType = sourceTypeOf(p.marketplaceSource) ?? markets.sourceTypes.get(marketplaceName);
          return [
            {
              id,
              ...(typeof p.version === "string" && p.version && { version: p.version }),
              scope: "user",
              enabled: p.enabled !== false,
              ...(typeof p.description === "string" && p.description && { description: p.description }),
              updatable: !!sourceType && sourceType !== "local",
              toggleable: true,
            },
          ];
        });
        const ids = new Set(installed.map((p) => p.id));
        const available: AvailablePlugin[] = availableRaw.flatMap((p) => {
          const pluginId = pluginIdOf(p);
          const name = typeof p.name === "string" ? p.name : pluginId?.split("@")[0];
          if (!pluginId || !name || ids.has(pluginId)) return [];
          const marketplaceName = typeof p.marketplaceName === "string" ? p.marketplaceName : (pluginId.split("@")[1] ?? "");
          const url = sourceUrlOf(p.source);
          return [
            {
              pluginId,
              name,
              ...(typeof p.description === "string" && p.description && { description: p.description }),
              marketplaceName,
              official: marketplaceName === "openai-curated",
              ...(url && { sourceUrl: url }),
              installCount: 0,
            },
          ];
        });
        return { installed, available, marketplaces: markets.marketplaces, fixedScope: "user" };
      }
      case "marketplace.list":
        return { marketplaces: (await marketList()).marketplaces };
      case "plugins.install": {
        const id = arg(msg.pluginId, "pluginId");
        await write(["plugin", "add", id], cwd, "plugins", FETCH_TIMEOUT_MS);
        return done();
      }
      case "plugins.uninstall": {
        const id = arg(msg.pluginId, "pluginId");
        await write(["plugin", "remove", id], cwd, "plugins");
        return done();
      }
      case "plugins.setEnabled": {
        if (typeof msg.enabled !== "boolean") throw new ConfigError("bad_request", "enabled must be a boolean");
        const id = arg(msg.pluginId, "pluginId");
        const file = join(codexHome, "config.toml");
        let text = "";
        try {
          text = readFileSync(file, "utf8");
        } catch {
          throw new ConfigError("not_found", `Plugin "${id}" not found`);
        }
        const next = setPluginEnabledInConfig(text, id, msg.enabled);
        if (next === undefined) throw new ConfigError("not_found", `Plugin "${id}" not found`);
        writeFileSync(file, next, "utf8");
        o.onChanged("plugins", cwd);
        return done();
      }
      case "plugins.update": {
        const id = arg(msg.pluginId, "pluginId");
        const at = id.lastIndexOf("@");
        if (at <= 0 || at === id.length - 1) throw new ConfigError("bad_request", "pluginId must be name@marketplace");
        const marketplace = id.slice(at + 1);
        let r: CodexRunResult;
        try {
          r = await run(["plugin", "marketplace", "upgrade", marketplace], cwd, FETCH_TIMEOUT_MS);
        } catch (e) {
          if (e instanceof ConfigError && e.code === "cli_timeout") return { outcome: "failed", kind: "timeout", message: e.message } satisfies PluginUpdateResult;
          if (e instanceof ConfigError && e.code === "cli_failed") {
            const message = updateErrorMessage(e.message);
            return { outcome: "failed", kind: updateFailureKind(message), message } satisfies PluginUpdateResult;
          }
          throw e;
        }
        if (r.code !== 0) {
          const message = updateErrorMessage(r.stderr || r.stdout || `codex exited with code ${r.code}`);
          return { outcome: "failed", kind: updateFailureKind(message), message } satisfies PluginUpdateResult;
        }
        o.onChanged("plugins", cwd);
        return { outcome: "ok", marketplace } satisfies PluginUpdateResult;
      }
      case "plugins.reload":
        return { reloaded: 0, failed: [], errorCount: 0 };
      case "marketplace.add": {
        const source = arg(msg.source, "source");
        await write(["plugin", "marketplace", "add", source], cwd, "plugins", FETCH_TIMEOUT_MS);
        return {};
      }
      case "marketplace.remove": {
        const name = arg(msg.name, "name");
        await write(["plugin", "marketplace", "remove", name], cwd, "plugins");
        return done();
      }
      case "marketplace.update": {
        const name = arg(msg.name, "name");
        await write(["plugin", "marketplace", "upgrade", name], cwd, "plugins", FETCH_TIMEOUT_MS);
        return {};
      }
    }
  }

  return { mcp, skills, plugins };
}
