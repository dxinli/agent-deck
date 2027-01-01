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

function setup(handler?: (msg: any) => unknown) {
  const request = vi.fn(async (msg: any) => {
    const r = handler?.(msg);
    if (r !== undefined) return r;
    return msg.type === "provider.preview" ? PREVIEW : APPLIED;
  });
  view?.unmount();
  view = render(ProviderApply, { request });
  return { request };
}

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
