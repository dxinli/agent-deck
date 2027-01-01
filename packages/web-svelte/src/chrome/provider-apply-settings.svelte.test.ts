// @module-tag user-visible
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_PROVIDER_APPLY_BYTES, type ProviderApplyPreviewResult, type ProviderApplyResult } from "@agent-deck/protocol";
import ProviderApply from "./provider-apply-settings.svelte";
import { q, render, settle } from "./settings-test-utils.svelte";

let view: ReturnType<typeof render> | undefined;
afterEach(() => view?.unmount());

const PREVIEW: ProviderApplyPreviewResult = {
  cli: "claude",
  summary: { cli: "claude", files: ["settings.json"], fields: 1, items: [{ key: "env.ANTHROPIC_BASE_URL", value: "https://proxy.example/v1" }] },
  diff: [{ path: "env.ANTHROPIC_BASE_URL", change: "add", after: "https://proxy.example/v1" }],
  changed: true,
};
const APPLIED: ProviderApplyResult = { cli: "claude", changed: true, backups: ["settings.json.2027-01-01T00-00-00-000Z.bak"] };

const CODEX_CONFIG = 'model_provider = "deepseek"\nmodel = "deepseek-chat"\n\n[model_providers.deepseek]\nbase_url = "https://api.deepseek.example/v1"\n';
const CODEX_CATALOG = '{"models":[]}';
const CODEX_PREVIEW: ProviderApplyPreviewResult = {
  cli: "codex",
  summary: {
    cli: "codex",
    files: ["config.toml", "cc-switch-model-catalog.json"],
    fields: 3,
    items: [
      { key: "model_provider", value: "deepseek" },
      { key: "model_providers.deepseek.base_url", value: "https://api.deepseek.example/v1" },
      { key: "catalog", value: "cc-switch-model-catalog.json" },
    ],
  },
  diff: [
    { path: "model_provider", change: "update", before: "openai", after: "deepseek" },
    { path: "catalog.cc-switch-model-catalog.json", change: "add" },
  ],
  changed: true,
};
const CODEX_APPLIED: ProviderApplyResult = { cli: "codex", changed: true, backups: ["config.toml.2027-01-01T00-00-00-000Z.bak"] };

function setup(handler?: (msg: any) => unknown) {
  const request = vi.fn(async (msg: any) => {
    const r = handler?.(msg);
    if (r !== undefined) return r;
    if (msg.type === "provider.preview") return msg.input?.cli === "codex" ? CODEX_PREVIEW : PREVIEW;
    return msg.input?.cli === "codex" ? CODEX_APPLIED : APPLIED;
  });
  view?.unmount();
  view = render(ProviderApply, { request });
  return { request };
}

async function chooseInput(id: string, text: string, name: string, type = "text/plain") {
  const input = q<HTMLInputElement>(id)!;
  const file = new File([text], name, { type });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
}

const chooseCodexConfig = (text: string) => chooseInput("settings-provider-codex-config", text, "config.toml", "text/plain");
const chooseCodexCatalog = (text: string) =>
  chooseInput("settings-provider-codex-catalog", text, "cc-switch-model-catalog.json", "application/json");

async function chooseFile(text: string, name = "settings.json") {
  const input = q<HTMLInputElement>("settings-provider-claude-file")!;
  const file = new File([text], name, { type: "application/json" });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
}

describe("Provider apply settings section", () => {
  it("shows the Provider section with a Claude settings.json file input and a disabled Apply", () => {
    setup();
    expect(q("settings-provider")).not.toBeNull();
    expect(q("settings-provider-claude")).not.toBeNull();
    expect(q("settings-provider-claude-file")).not.toBeNull();
    expect(q<HTMLButtonElement>("settings-provider-claude-apply")!.disabled).toBe(true);
    expect(q("settings-provider-claude-preview")).toBeNull();
  });

  it("picks a settings.json, sends the preview request and renders the summary and redacted diff", async () => {
    const { request } = setup();
    const text = JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://proxy.example/v1" } });
    await chooseFile(text);
    await vi.waitFor(() => expect(q("settings-provider-claude-preview")).not.toBeNull());
    expect(request).toHaveBeenCalledWith({ type: "provider.preview", input: { cli: "claude", settings: text } });
    expect(q("settings-provider-claude-summary")!.textContent).toContain("env.ANTHROPIC_BASE_URL");
    expect(q("settings-provider-claude-summary")!.textContent).toContain("https://proxy.example/v1");
    expect(q("settings-provider-claude-diff")!.textContent).toContain("env.ANTHROPIC_BASE_URL");
    expect(q("settings-provider-claude-diff")!.textContent).toContain("https://proxy.example/v1");
    expect(q<HTMLButtonElement>("settings-provider-claude-apply")!.disabled).toBe(false);
    expect(q("settings-provider-claude-error")).toBeNull();
  });

  it("applies the same uploaded content, shows the success status and disables Apply afterwards", async () => {
    const { request } = setup();
    const text = JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://proxy.example/v1" } });
    await chooseFile(text);
    await vi.waitFor(() => expect(q("settings-provider-claude-apply")).not.toBeNull());
    q<HTMLButtonElement>("settings-provider-claude-apply")!.click();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(request.mock.calls[1]![0]).toEqual({ type: "provider.apply", input: { cli: "claude", settings: text } });
    await vi.waitFor(() => expect(q("settings-provider-claude-result")).not.toBeNull());
    expect(q("settings-provider-claude-result")!.textContent).toContain("Applied to the Claude config");
    expect(q<HTMLButtonElement>("settings-provider-claude-apply")!.disabled).toBe(true);
    expect(q("settings-provider-claude-preview-again")).not.toBeNull();
  });

  it("shows the daemon's validation error and keeps Apply disabled when parsing fails", async () => {
    const { request } = setup((msg) => {
      if (msg.type !== "provider.preview") return undefined;
      throw Object.assign(new Error("Claude settings.json must contain an env object"), { code: "bad_provider" });
    });
    await chooseFile(JSON.stringify({ theme: "dark" }));
    await vi.waitFor(() => expect(q("settings-provider-claude-error")).not.toBeNull());
    const err = q("settings-provider-claude-error")!;
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("must contain an env object");
    expect(q<HTMLButtonElement>("settings-provider-claude-apply")!.disabled).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("disables Apply when the diff is empty and says the Hub config already matches", async () => {
    setup((msg) => (msg.type === "provider.preview" ? { ...PREVIEW, diff: [], changed: false } : undefined));
    await chooseFile(JSON.stringify({ env: {} }));
    await vi.waitFor(() => expect(q("settings-provider-claude-diff-empty")).not.toBeNull());
    expect(q<HTMLButtonElement>("settings-provider-claude-apply")!.disabled).toBe(true);
    expect(q("settings-provider-claude-diff-empty")!.textContent).toContain("already matches");
  });

  it("refuses an oversized file on the client without sending a preview", async () => {
    const { request } = setup();
    await chooseFile("x".repeat(MAX_PROVIDER_APPLY_BYTES + 1), "settings.json");
    expect(q("settings-provider-claude-error")!.textContent).toContain("larger than the Provider apply limit");
    expect(request).not.toHaveBeenCalled();
    expect(q<HTMLButtonElement>("settings-provider-claude-apply")!.disabled).toBe(true);
  });

  it("reports an older daemon without Provider apply support in localized copy", async () => {
    setup((msg) => {
      if (msg.type !== "provider.preview") return undefined;
      throw Object.assign(new Error("unknown message type provider.preview"), { code: "unknown_type" });
    });
    await chooseFile(JSON.stringify({ env: { A: "1" } }));
    await vi.waitFor(() => expect(q("settings-provider-claude-error")).not.toBeNull());
    expect(q("settings-provider-claude-error")!.textContent).toContain("does not support Provider apply");
  });

  it("preview again after Apply re-sends the preview (a repeat shows the empty diff)", async () => {
    let calls = 0;
    const { request } = setup((msg) => {
      if (msg.type !== "provider.preview") return undefined;
      return ++calls === 1 ? PREVIEW : { ...PREVIEW, diff: [], changed: false };
    });
    const text = JSON.stringify({ env: { A: "1" } });
    await chooseFile(text);
    await vi.waitFor(() => expect(q<HTMLButtonElement>("settings-provider-claude-apply")!.disabled).toBe(false));
    q<HTMLButtonElement>("settings-provider-claude-apply")!.click();
    await vi.waitFor(() => expect(q("settings-provider-claude-preview-again")).not.toBeNull());
    q("settings-provider-claude-preview-again")!.click();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    expect(request.mock.calls[2]![0]).toEqual({ type: "provider.preview", input: { cli: "claude", settings: text } });
    await vi.waitFor(() => expect(q("settings-provider-claude-diff-empty")).not.toBeNull());
    expect(q<HTMLButtonElement>("settings-provider-claude-apply")!.disabled).toBe(true);
  });
});

describe("Provider apply settings section: Codex", () => {
  it("shows a Codex block with config.toml and optional catalog inputs and a disabled Apply", () => {
    setup();
    const codex = q("settings-provider-codex")!;
    expect(codex).not.toBeNull();
    expect(codex.textContent).toContain("config.toml");
    expect(codex.textContent).toContain("cc-switch-model-catalog.json");
    expect(q("settings-provider-codex-config")).not.toBeNull();
    expect(q("settings-provider-codex-catalog")).not.toBeNull();
    expect(q<HTMLButtonElement>("settings-provider-codex-apply")!.disabled).toBe(true);
    expect(q("settings-provider-codex-preview")).toBeNull();
  });

  it("picks config.toml, previews the Codex profile and applies the same content", async () => {
    const { request } = setup();
    await chooseCodexConfig(CODEX_CONFIG);
    await vi.waitFor(() => expect(q("settings-provider-codex-preview")).not.toBeNull());
    expect(request).toHaveBeenCalledWith({ type: "provider.preview", input: { cli: "codex", config: CODEX_CONFIG } });
    expect(q("settings-provider-codex-summary")!.textContent).toContain("model_provider");
    expect(q("settings-provider-codex-summary")!.textContent).toContain("https://api.deepseek.example/v1");
    expect(q("settings-provider-codex-diff")!.textContent).toContain("model_provider");
    expect(q<HTMLButtonElement>("settings-provider-codex-apply")!.disabled).toBe(false);
    expect(q("settings-provider-codex-error")).toBeNull();

    q<HTMLButtonElement>("settings-provider-codex-apply")!.click();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(request.mock.calls[1]![0]).toEqual({ type: "provider.apply", input: { cli: "codex", config: CODEX_CONFIG } });
    await vi.waitFor(() => expect(q("settings-provider-codex-result")).not.toBeNull());
    expect(q("settings-provider-codex-result")!.textContent).toContain("Applied to the Codex config");
    expect(q<HTMLButtonElement>("settings-provider-codex-apply")!.disabled).toBe(true);
    expect(q("settings-provider-codex-preview-again")).not.toBeNull();
  });

  it("re-previews with the optional catalog and applies config and catalog together", async () => {
    const { request } = setup();
    await chooseCodexConfig(CODEX_CONFIG);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await chooseCodexCatalog(CODEX_CATALOG);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(request.mock.calls[1]![0]).toEqual({ type: "provider.preview", input: { cli: "codex", config: CODEX_CONFIG, catalog: CODEX_CATALOG } });
    await vi.waitFor(() => expect(q("settings-provider-codex-preview")).not.toBeNull());
    expect(q("settings-provider-codex-catalog-filename")!.textContent).toContain("cc-switch-model-catalog.json");
    expect(q("settings-provider-codex-summary")!.textContent).toContain("catalog");
    expect(q("settings-provider-codex-diff")!.textContent).toContain("catalog.cc-switch-model-catalog.json");
    expect(q<HTMLButtonElement>("settings-provider-codex-apply")!.disabled).toBe(false);

    q<HTMLButtonElement>("settings-provider-codex-apply")!.click();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    expect(request.mock.calls[2]![0]).toEqual({ type: "provider.apply", input: { cli: "codex", config: CODEX_CONFIG, catalog: CODEX_CATALOG } });
    await vi.waitFor(() => expect(q("settings-provider-codex-result")).not.toBeNull());
  });

  it("holds a catalog selected before config.toml and includes it once config is picked", async () => {
    const { request } = setup();
    await chooseCodexCatalog(CODEX_CATALOG);
    expect(request).not.toHaveBeenCalled();
    expect(q("settings-provider-codex-catalog-filename")!.textContent).toContain("cc-switch-model-catalog.json");
    expect(q<HTMLButtonElement>("settings-provider-codex-apply")!.disabled).toBe(true);
    await chooseCodexConfig(CODEX_CONFIG);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(request.mock.calls[0]![0]).toEqual({ type: "provider.preview", input: { cli: "codex", config: CODEX_CONFIG, catalog: CODEX_CATALOG } });
    await vi.waitFor(() => expect(q("settings-provider-codex-preview")).not.toBeNull());
  });

  it("shows the daemon's Codex validation error and keeps Apply disabled", async () => {
    setup((msg) => {
      if (msg.type !== "provider.preview" || msg.input?.cli !== "codex") return undefined;
      throw Object.assign(new Error("Codex config.toml has no provider fields"), { code: "bad_provider" });
    });
    await chooseCodexConfig("theme = \"dark\"\n");
    await vi.waitFor(() => expect(q("settings-provider-codex-error")).not.toBeNull());
    const err = q("settings-provider-codex-error")!;
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("no provider fields");
    expect(q<HTMLButtonElement>("settings-provider-codex-apply")!.disabled).toBe(true);
    expect(q("settings-provider-codex-preview")).toBeNull();
  });

  it("disables Codex Apply when the diff is empty", async () => {
    setup((msg) => (msg.type === "provider.preview" && msg.input?.cli === "codex" ? { ...CODEX_PREVIEW, diff: [], changed: false } : undefined));
    await chooseCodexConfig(CODEX_CONFIG);
    await vi.waitFor(() => expect(q("settings-provider-codex-diff-empty")).not.toBeNull());
    expect(q("settings-provider-codex-diff-empty")!.textContent).toContain("already matches");
    expect(q<HTMLButtonElement>("settings-provider-codex-apply")!.disabled).toBe(true);
  });

  it("refuses oversized Codex config and catalog files locally without sending a preview", async () => {
    const { request } = setup();
    await chooseCodexConfig("x".repeat(MAX_PROVIDER_APPLY_BYTES + 1));
    expect(q("settings-provider-codex-error")!.textContent).toContain("larger than the Provider apply limit");
    expect(request).not.toHaveBeenCalled();
    expect(q<HTMLButtonElement>("settings-provider-codex-apply")!.disabled).toBe(true);

    await chooseCodexConfig(CODEX_CONFIG);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await chooseCodexCatalog("x".repeat(MAX_PROVIDER_APPLY_BYTES + 1));
    expect(q("settings-provider-codex-error")!.textContent).toContain("larger than the Provider apply limit");
    expect(request).toHaveBeenCalledTimes(1);
    expect(q<HTMLButtonElement>("settings-provider-codex-apply")!.disabled).toBe(true);
  });

  it("keeps Claude and Codex preview and Apply states independent", async () => {
    const { request } = setup();
    const claudeText = JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://proxy.example/v1" } });
    await chooseFile(claudeText);
    await vi.waitFor(() => expect(q("settings-provider-claude-preview")).not.toBeNull());
    await chooseCodexConfig(CODEX_CONFIG);
    await vi.waitFor(() => expect(q("settings-provider-codex-preview")).not.toBeNull());
    expect(q("settings-provider-claude-preview")).not.toBeNull();
    expect(q<HTMLButtonElement>("settings-provider-claude-apply")!.disabled).toBe(false);
    expect(q<HTMLButtonElement>("settings-provider-codex-apply")!.disabled).toBe(false);

    q<HTMLButtonElement>("settings-provider-codex-apply")!.click();
    await vi.waitFor(() => expect(q("settings-provider-codex-result")).not.toBeNull());
    expect(q("settings-provider-claude-result")).toBeNull();
    expect(q<HTMLButtonElement>("settings-provider-claude-apply")!.disabled).toBe(false);

    q<HTMLButtonElement>("settings-provider-claude-apply")!.click();
    await vi.waitFor(() => expect(q("settings-provider-claude-result")).not.toBeNull());
    expect(request.mock.calls.filter((c) => c[0].type === "provider.apply")).toEqual([
      [{ type: "provider.apply", input: { cli: "codex", config: CODEX_CONFIG } }],
      [{ type: "provider.apply", input: { cli: "claude", settings: claudeText } }],
    ]);
  });

  it("preview again after Codex Apply re-sends config and catalog and shows the empty diff", async () => {
    let codexPreviews = 0;
    const { request } = setup((msg) => {
      if (msg.type !== "provider.preview" || msg.input?.cli !== "codex") return undefined;
      return ++codexPreviews <= 2 ? CODEX_PREVIEW : { ...CODEX_PREVIEW, diff: [], changed: false };
    });
    await chooseCodexConfig(CODEX_CONFIG);
    await vi.waitFor(() => expect(q<HTMLButtonElement>("settings-provider-codex-apply")!.disabled).toBe(false));
    await chooseCodexCatalog(CODEX_CATALOG);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    q<HTMLButtonElement>("settings-provider-codex-apply")!.click();
    await vi.waitFor(() => expect(q("settings-provider-codex-preview-again")).not.toBeNull());
    q("settings-provider-codex-preview-again")!.click();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
    expect(request.mock.calls[3]![0]).toEqual({ type: "provider.preview", input: { cli: "codex", config: CODEX_CONFIG, catalog: CODEX_CATALOG } });
    await vi.waitFor(() => expect(q("settings-provider-codex-diff-empty")).not.toBeNull());
    expect(q<HTMLButtonElement>("settings-provider-codex-apply")!.disabled).toBe(true);
  });
});
