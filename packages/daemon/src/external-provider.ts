// 外部 provider 检测（ADR-0043）：用户用外部工具（AI Toolbox、CC Switch 等）把 provider 写进 CLI 自己的配置文件时，
// agent-deck 的账号设置让位——不注入账号 env，设置页禁用账号选择器。只看 user 级配置文件，每次调用现读磁盘。
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** 外部 provider 在哪些 CLI 上生效。 */
export type ExternalProvider = { claude: boolean; codex: boolean };

/** Claude Code：`<claudeDir>/settings.json` 的 `env.ANTHROPIC_BASE_URL` 非空。 */
export function hasExternalClaudeProvider(claudeDir: string): boolean {
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8"));
  } catch {
    return false;
  }
  const env = (settings as { env?: unknown } | null)?.env;
  const url = (env as Record<string, unknown> | undefined)?.ANTHROPIC_BASE_URL;
  return typeof url === "string" && url.trim() !== "";
}

/** A TOML string value of one `key = "…"` line (bare words are not strings). */
const tomlString = (line: string, key: string): string | undefined => {
  const m = new RegExp(`^${key}\\s*=\\s*("(?:[^"\\\\]|\\\\.)*"|'[^']*')\\s*(?:#.*)?$`).exec(line);
  if (!m) return undefined;
  const raw = m[1]!;
  return raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(.)/g, "$1") : raw.slice(1, -1);
};

/** The id of a `[model_providers.<id>]` header: bare, "basic" or 'literal' key. */
const modelProviderId = (header: string): string | undefined => {
  const m = /^\[model_providers\.(.+)\]\s*(?:#.*)?$/.exec(header);
  if (!m) return undefined;
  const raw = m[1]!.trim();
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) return raw.slice(1, -1).replace(/\\(.)/g, "$1");
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) return raw.slice(1, -1);
  return raw;
};

/** Codex CLI：`<codexHome>/config.toml` 的顶层 `model_provider = "<id>"` 指向的 `[model_providers.<id>]` 有非空 `base_url`。 */
export function hasExternalCodexProvider(codexHome: string): boolean {
  let text: string;
  try {
    text = readFileSync(join(codexHome, "config.toml"), "utf8");
  } catch {
    return false;
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  // Top-level keys come before the first table header.
  let provider: string | undefined;
  let i = 0;
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("[")) break;
    const id = tomlString(line, "model_provider");
    if (id !== undefined && id !== "") provider = id;
  }
  if (!provider) return false;
  for (let j = i; j < lines.length; j++) {
    if (modelProviderId(lines[j]!) !== provider) continue;
    for (let k = j + 1; k < lines.length; k++) {
      if (lines[k]!.startsWith("[")) return false;
      const url = tomlString(lines[k]!, "base_url");
      if (url !== undefined) return url !== "";
    }
    return false;
  }
  return false;
}

/** 两个 CLI 的外部 provider 状态；每次调用现读磁盘。 */
export const externalProviders = (claudeDir: string, codexHome: string): ExternalProvider => ({
  claude: hasExternalClaudeProvider(claudeDir),
  codex: hasExternalCodexProvider(codexHome),
});
