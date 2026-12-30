// @module-tag user-visible
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { externalProviders, hasExternalClaudeProvider, hasExternalCodexProvider } from "../src/external-provider.ts";

const dirs: string[] = [];
const home = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "ext-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
};
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const claudeSettings = (env: Record<string, string>) => JSON.stringify({ env });
const codexConfig = (provider: string, id: string, baseUrl: string) => `model_provider = "${provider}"\n\n[model_providers.${id}]\nname = "X"\nbase_url = "${baseUrl}"\n`;

it("Claude: a non-empty env.ANTHROPIC_BASE_URL in settings.json is an external provider", () => {
  expect(hasExternalClaudeProvider(home({ "settings.json": claudeSettings({ ANTHROPIC_BASE_URL: "https://proxy.example/v1" }) }))).toBe(true);
  expect(hasExternalClaudeProvider(home({ "settings.json": claudeSettings({ ANTHROPIC_BASE_URL: "  " }) }))).toBe(false);
  expect(hasExternalClaudeProvider(home({ "settings.json": claudeSettings({ ANTHROPIC_API_KEY: "k" }) }))).toBe(false);
  expect(hasExternalClaudeProvider(home({ "settings.json": "{}" }))).toBe(false);
});

it("Claude: a missing or malformed settings.json is no external provider", () => {
  expect(hasExternalClaudeProvider(home({}))).toBe(false);
  expect(hasExternalClaudeProvider(home({ "settings.json": "{not json" }))).toBe(false);
  expect(hasExternalClaudeProvider(home({ "settings.json": "null" }))).toBe(false);
});

it("Codex: model_provider must point to a [model_providers.<id>] table with a non-empty base_url", () => {
  expect(hasExternalCodexProvider(home({ "config.toml": codexConfig("proxy", "proxy", "https://proxy.example/v1") }))).toBe(true);
  expect(hasExternalCodexProvider(home({ "config.toml": codexConfig("proxy", "proxy", "") }))).toBe(false);
  expect(hasExternalCodexProvider(home({ "config.toml": codexConfig("proxy", "other", "https://proxy.example/v1") }))).toBe(false);
  expect(hasExternalCodexProvider(home({ "config.toml": '[model_providers.proxy]\nbase_url = "https://proxy.example/v1"\n' }))).toBe(false);
});

it("Codex: quoted provider ids and comments count; a model_provider inside a table does not", () => {
  const quoted = `model_provider = "my proxy"  # mine\n[model_providers."my proxy"]\nbase_url = 'https://proxy.example/v1' # v1\n`;
  expect(hasExternalCodexProvider(home({ "config.toml": quoted }))).toBe(true);
  const nested = `[profiles.work]\nmodel_provider = "proxy"\n\n[model_providers.proxy]\nbase_url = "https://proxy.example/v1"\n`;
  expect(hasExternalCodexProvider(home({ "config.toml": nested }))).toBe(false);
  expect(hasExternalCodexProvider(home({}))).toBe(false);
});

it("externalProviders reads both CLIs fresh from disk", () => {
  const claudeDir = home({ "settings.json": claudeSettings({ ANTHROPIC_BASE_URL: "https://proxy.example/v1" }) });
  const codexHome = home({});
  expect(externalProviders(claudeDir, codexHome)).toEqual({ claude: true, codex: false });
  writeFileSync(join(codexHome, "config.toml"), codexConfig("proxy", "proxy", "https://proxy.example/v1"));
  expect(externalProviders(claudeDir, codexHome)).toEqual({ claude: true, codex: true });
});
