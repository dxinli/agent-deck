// The Codex CLI's config dialogs (follow-up of ADR-0012 §6): MCP servers through `codex mcp …`, plugins and marketplaces
// through `codex plugin …`, and the Codex skills listed read-only from CODEX_HOME/skills. The Claude control channel and
// `claude plugin` do not apply to Codex; the dialog wire shapes stay the same so the web UI needs no CLI branch.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AvailablePlugin,
  ClientMessage,
  ConfigKind,
  InstalledPlugin,
  MarketplaceInfo,
  McpAddConfig,
  McpServerInfo,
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

const arg = (v: unknown, what: string) => {
  if (typeof v !== "string" || !v.trim() || /[\n\r\0]/.test(v)) throw new ConfigError("bad_request", `${what} required`);
  return v.trim();
};

type RawMcp = { name?: unknown; enabled?: unknown; disabled_reason?: unknown; transport?: Record<string, unknown>; auth_status?: unknown };
const toMcp = (s: RawMcp): McpServerInfo | undefined => {
  if (typeof s?.name !== "string" || !s.name) return undefined;
  const t = s.transport && typeof s.transport === "object" ? s.transport : {};
  const type = typeof t.type === "string" ? t.type : "stdio";
  return {
    name: s.name,
    status: s.enabled === false ? "disabled" : "connected",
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
};
type RawMarket = { name?: unknown; root?: unknown; path?: unknown };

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

const toMarket = (m: RawMarket): MarketplaceInfo | undefined => {
  if (typeof m?.name !== "string" || !m.name) return undefined;
  const root = typeof m.root === "string" ? m.root : typeof m.path === "string" ? m.path : undefined;
  return { name: m.name, source: "directory", ...(root && { path: root }), official: m.name === "openai-curated" };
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

/** Updates (or inserts) `enabled = true|false` in the `[mcp_servers.<name>]` table of config.toml; undefined when the table is absent. Comments and other tables stay untouched. */
export function setMcpEnabledInConfig(text: string, name: string, enabled: boolean): string | undefined {
  const lines = text.split(/\r?\n/);
  const header = `[mcp_servers.${name}]`;
  const start = lines.findIndex((l) => l.trim() === header || l.trim().startsWith(`${header} `) || l.trim().startsWith(`${header}#`));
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

export function createCodexConfig(o: { codexHome?: string; runner?: CodexRunner; onChanged: (kind: ConfigKind, cwd: string) => void }) {
  const run = o.runner ?? runCodexCli;
  const codexHome = o.codexHome ?? (process.env.CODEX_HOME?.trim() || `${process.env.HOME ?? ""}/.codex`);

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
        return { servers: (list as RawMcp[]).map(toMcp).filter((x): x is McpServerInfo => !!x) };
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
      case "mcp.reconnect":
      case "mcp.authenticate":
      case "mcp.oauthCallback":
      case "mcp.clearAuth":
        throw new ConfigError("not_supported", "Codex CLI does not support this MCP action from the app; edit its config.toml or use its TUI.");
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
      return (list as RawMarket[]).map(toMarket).filter((x): x is MarketplaceInfo => !!x);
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
          return [
            {
              id,
              ...(typeof p.version === "string" && p.version && { version: p.version }),
              scope: "user",
              enabled: p.enabled !== false,
              ...(typeof p.description === "string" && p.description && { description: p.description }),
              updatable: false,
              toggleable: false,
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
        return { installed, available, marketplaces: markets };
      }
      case "marketplace.list":
        return { marketplaces: await marketList() };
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
      case "plugins.setEnabled":
        throw new ConfigError("not_supported", "Codex CLI does not support enabling or disabling a plugin from the app; use its TUI or config.toml.");
      case "plugins.update":
        throw new ConfigError("not_supported", "Codex CLI does not support updating a single plugin from the app; upgrade its marketplace instead.");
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
