// @module-tag user-visible
import { flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PULL_REQUEST_TEMPLATE_MAX, type Settings, type SideCandidate, type SideCheck, type SideDiscoveryResult, type SideInfo } from "@agent-deck/protocol";
import type { Request } from "@web/client.ts";
import { TEST_CAPABILITIES, TEST_CLI_CAPABILITIES } from "@web/test-fixtures.ts";
import SettingsDialog from "./settings-dialog.svelte";
import { openSelect, pickItem } from "./settings-test-utils.svelte";

let app: ReturnType<typeof mount> | undefined;
afterEach(() => {
  if (app) unmount(app);
  app = undefined;
  document.body.innerHTML = "";
});

const SETTINGS = {
  sessions: { defaultCli: "claude" },
  workflow: { toTickets: "claude", implementSpec: "pi", implement: "pi" },
  notifications: { desktop: true },
  power: { keepAwake: false },
  performance: { monitor: true },
  claude: { account: "" },
  codex: { account: "" },
  history: { enabled: true, exclude: [] },
  jira: { url: "", email: "", template: "{type}/{key}-{summary}", jql: "" },
  git: { autoRepositoryDetection: true, repositoryScanIgnoredFolders: [], scanRepositories: [], ignoredRepositories: [], detectSubmodules: true, ignoreSubmodules: false, commitMessageInstruction: "", commitMessageInstructions: {}, commitMessageModel: "haiku", commitMessageFormat: "off", pullRequestTemplate: "" },
  launcher: { port: 4280, roots: [], tailscale: false, lan: false, updateCheck: true, osNotify: true, open: true },
  labels: { projects: {}, sides: {} },
  projects: { overrides: {} },
  editor: { command: "", name: "" },
  app: { icon: "", name: "" },
} as unknown as Settings;

type Extra = { project?: { cwd: string; name: string }; overrides?: Settings["projects"]["overrides"]; onProjectSettings?: () => void; cliCapabilities?: typeof TEST_CLI_CAPABILITIES; defaultCli?: "claude" | "codex"; tabAutoClose?: "off" | "1h" | "1d"; sides?: SideInfo[]; reply?: (msg: Request) => unknown };
async function render({ project, overrides, onProjectSettings, cliCapabilities, defaultCli, tabAutoClose, sides, reply }: Extra = {}) {
  localStorage.removeItem("agent-deck.settingsGroup");
  let settings = { ...SETTINGS, ...(defaultCli && { sessions: { defaultCli } }), projects: { overrides: overrides ?? {} } } as Settings;
  const calls: Request[] = [];
  const request = vi.fn(async (msg: Request) => {
    calls.push(msg);
    if (reply) {
      const r = reply(msg);
      if (r !== undefined) return r;
    }
    if (msg.type === "settings.set") {
      const patch = msg.patch as Record<string, object>;
      settings = Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, patch[k] ? { ...(v as object), ...patch[k] } : v])) as unknown as Settings;
    }
    if (msg.type === "perf.report") return { daemon: { pid: 1, since: 0, monitor: true, eld: { resolutionMs: 50 }, elu: 0, handlers: {}, spans: {}, children: {}, memory: [], worst: [], cost: { ownMs: 0, wallMs: 0 } } };
    return { settings, daemon: { host: "box" }, claudeAccounts: [], codexAccounts: [{ id: "cx1", name: "Codex Work" }] };
  });
  const props = $state({ open: true, changed: 0, request: request as never, onClose: () => {}, project, onProjectSettings, ...(sides && { sides }), ...(cliCapabilities && { cliCapabilities }), ...(tabAutoClose && { tabAutoClose, onTabAutoClose: () => {} }) });
  app = mount(SettingsDialog, { target: document.body, props });
  await vi.waitFor(() => expect(calls.some((c) => c.type === "settings.get")).toBe(true));
  await Promise.resolve();
  flushSync();
  const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const pick = (group: string) => (q(`settings-group-${group}`)!.click(), flushSync());
  return { q, pick, calls, props };
}
const type = (input: HTMLInputElement | HTMLTextAreaElement, v: string) => {
  input.value = v;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
};
const blur = (el: HTMLElement) => (el.dispatchEvent(new FocusEvent("focusout", { bubbles: true })), el.dispatchEvent(new FocusEvent("blur")), flushSync());
const sets = (calls: Request[]) => calls.filter((c) => c.type === "settings.set").map((c) => (c as { patch: unknown }).patch);

describe("Settings dialog", () => {
  it("lists the TUI-only groups under category headings and shows one group at a time", async () => {
    const { q, pick } = await render();
    expect([...document.querySelectorAll("[role=tab]")].map((x) => x.textContent?.trim())).toEqual(["Appearance", "General", "Layout", "Sessions", "Accounts", "Jira", "Files & Git", "Sides", "Launcher", "Help & diagnostics"]);
    const heads = [...q("settings-groups")!.querySelectorAll('[data-testid^="settings-category-"]')];
    expect(heads.map((h) => h.textContent?.trim())).toEqual(["App", "Integrations", "System"]);
    expect(q("settings-category-integrations")!.nextElementSibling).toBe(q("settings-group-engines"));
    expect(q("settings-appearance")).not.toBeNull();
    expect(q("settings-group-appearance")!.getAttribute("aria-selected")).toBe("true");
  });

  it("picking another group shows it and remembers it", async () => {
    const { q, pick } = await render();
    pick("files");
    expect(q("settings-appearance")).toBeNull();
    expect(q("settings-git")).not.toBeNull();
    expect(q("settings-group-files")!.getAttribute("aria-selected")).toBe("true");
    expect(localStorage.getItem("agent-deck.settingsGroup")).toBe("files");
  });

  it("Layout keeps tab auto-close and shake settings, without tab grouping or compact controls", async () => {
    const { q, pick } = await render({ tabAutoClose: "off" });
    pick("layout");
    expect(q("settings-tabs-autoclose")).not.toBeNull();
    expect(q("settings-tabs-shake")).not.toBeNull();
    expect(q("settings-tabs-grouping")).toBeNull();
    expect(q("settings-tabs-compact")).toBeNull();
    expect(q("settings-panel")!.textContent).not.toContain("Tab grouping");
    expect(q("settings-panel")!.textContent).not.toContain("Compact tabs");
  });

  it("arrow keys move through the groups (roving tabindex), Home and End jump", async () => {
    const { q } = await render();
    const key = (k: string) => (document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })), flushSync());
    q("settings-group-appearance")!.focus();
    key("ArrowDown");
    expect(document.activeElement).toBe(q("settings-group-general"));
    key("ArrowDown");
    expect(document.activeElement).toBe(q("settings-group-layout"));
    key("ArrowDown");
    expect(document.activeElement).toBe(q("settings-group-sessions"));
    key("ArrowDown");
    expect(document.activeElement).toBe(q("settings-group-engines"));
    expect(q("settings-group-appearance")!.getAttribute("tabindex")).toBe("-1");
    expect(q("settings-group-layout")!.getAttribute("tabindex")).toBe("-1");
    expect(q("settings-group-engines")!.getAttribute("tabindex")).toBe("0");
    key("End");
    expect(document.activeElement).toBe(q("settings-group-help"));
    key("ArrowDown");
    expect(document.activeElement).toBe(q("settings-group-appearance"));
    key("ArrowUp");
    expect(document.activeElement).toBe(q("settings-group-help"));
  });

  it("Files & Git shows the Provider section with Claude file selection and runs preview/apply through the dialog", async () => {
    const preview = {
      cli: "claude",
      summary: { cli: "claude", files: ["settings.json"], fields: 1, items: [{ key: "env.ANTHROPIC_BASE_URL", value: "https://proxy.example/v1" }] },
      diff: [{ path: "env.ANTHROPIC_BASE_URL", change: "add", after: "https://proxy.example/v1" }],
      changed: true,
    };
    const { q, pick, calls } = await render({
      reply: (m: Request) => (m.type === "provider.preview" ? preview : m.type === "provider.apply" ? { cli: "claude", changed: true, backups: ["settings.json.x.bak"] } : undefined),
    });
    pick("files");
    expect(q("settings-provider")).not.toBeNull();
    const input = q("settings-provider-claude-file") as HTMLInputElement;
    const text = JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://proxy.example/v1" } });
    Object.defineProperty(input, "files", { value: [new File([text], "settings.json", { type: "application/json" })], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(calls.some((c) => c.type === "provider.preview")).toBe(true));
    await vi.waitFor(() => expect(q("settings-provider-claude-diff")).not.toBeNull());
    flushSync();
    expect(calls.find((c) => c.type === "provider.preview")).toEqual({ type: "provider.preview", input: { cli: "claude", settings: text } });
    expect((q("settings-provider-claude-apply") as HTMLButtonElement).disabled).toBe(false);
    q("settings-provider-claude-apply")!.click();
    await vi.waitFor(() => expect(calls.some((c) => c.type === "provider.apply")).toBe(true));
    await vi.waitFor(() => expect(q("settings-provider-claude-result")).not.toBeNull());
    expect(calls.find((c) => c.type === "provider.apply")).toEqual({ type: "provider.apply", input: { cli: "claude", settings: text } });
  });

  it("Files & Git Provider section includes Codex and runs a Codex preview/apply through the dialog", async () => {
    const preview = {
      cli: "codex",
      summary: { cli: "codex", files: ["config.toml", "cc-switch-model-catalog.json"], fields: 2, items: [{ key: "model_provider", value: "deepseek" }, { key: "catalog", value: "cc-switch-model-catalog.json" }] },
      diff: [{ path: "model_provider", change: "add", after: "deepseek" }, { path: "catalog.cc-switch-model-catalog.json", change: "add" }],
      changed: true,
    };
    const applied = { cli: "codex", changed: true, backups: ["config.toml.x.bak"] };
    const { q, pick, calls } = await render({
      reply: (m: Request) => (m.type === "provider.preview" ? preview : m.type === "provider.apply" ? applied : undefined),
    });
    pick("files");
    expect(q("settings-provider-codex")).not.toBeNull();
    const config = 'model_provider = "deepseek"\n[model_providers.deepseek]\nbase_url = "https://api.deepseek.example/v1"\n';
    const catalog = '{"models":[]}';
    const configInput = q("settings-provider-codex-config") as HTMLInputElement;
    Object.defineProperty(configInput, "files", { value: [new File([config], "config.toml", { type: "text/plain" })], configurable: true });
    configInput.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(calls.some((c) => c.type === "provider.preview")).toBe(true));
    await vi.waitFor(() => expect(q("settings-provider-codex-diff")).not.toBeNull());
    flushSync();
    expect(calls.find((c) => c.type === "provider.preview")).toEqual({ type: "provider.preview", input: { cli: "codex", config } });

    const catalogInput = q("settings-provider-codex-catalog") as HTMLInputElement;
    Object.defineProperty(catalogInput, "files", { value: [new File([catalog], "cc-switch-model-catalog.json", { type: "application/json" })], configurable: true });
    catalogInput.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(calls.filter((c) => c.type === "provider.preview")).toHaveLength(2));
    await vi.waitFor(() => expect((q("settings-provider-codex-apply") as HTMLButtonElement).disabled).toBe(false));
    flushSync();
    expect(calls.filter((c) => c.type === "provider.preview")[1]).toEqual({ type: "provider.preview", input: { cli: "codex", config, catalog } });
    q("settings-provider-codex-apply")!.click();
    await vi.waitFor(() => expect(calls.some((c) => c.type === "provider.apply")).toBe(true));
    await vi.waitFor(() => expect(q("settings-provider-codex-result")).not.toBeNull());
    expect(calls.find((c) => c.type === "provider.apply")).toEqual({ type: "provider.apply", input: { cli: "codex", config, catalog } });
  });

  it("Files & Git Provider section includes Pi and runs a Pi preview/apply through the dialog", async () => {
    const preview = {
      cli: "pi",
      summary: { cli: "pi", files: ["models.json", "settings.json"], fields: 2, items: [{ key: "providers.shared.baseUrl", value: "https://new.example/v1" }, { key: "settings.defaultProvider", value: "shared" }] },
      diff: [{ path: "providers.shared.baseUrl", change: "add", after: "https://new.example/v1" }, { path: "settings.defaultProvider", change: "update", before: "old", after: "shared" }],
      changed: true,
    };
    const applied = { cli: "pi", changed: true, backups: ["models.json.x.bak"] };
    const { q, pick, calls } = await render({
      reply: (m: Request) => (m.type === "provider.preview" ? preview : m.type === "provider.apply" ? applied : undefined),
    });
    pick("files");
    expect(q("settings-provider-pi")).not.toBeNull();
    const models = JSON.stringify({ providers: { shared: { baseUrl: "https://new.example/v1" } } });
    const settings = JSON.stringify({ defaultProvider: "shared" });
    const modelsInput = q("settings-provider-pi-models") as HTMLInputElement;
    Object.defineProperty(modelsInput, "files", { value: [new File([models], "models.json", { type: "application/json" })], configurable: true });
    modelsInput.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(calls.some((c) => c.type === "provider.preview")).toBe(true));
    await vi.waitFor(() => expect(q("settings-provider-pi-diff")).not.toBeNull());
    flushSync();
    expect(calls.find((c) => c.type === "provider.preview")).toEqual({ type: "provider.preview", input: { cli: "pi", models } });

    const settingsInput = q("settings-provider-pi-settings") as HTMLInputElement;
    Object.defineProperty(settingsInput, "files", { value: [new File([settings], "settings.json", { type: "application/json" })], configurable: true });
    settingsInput.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(calls.filter((c) => c.type === "provider.preview")).toHaveLength(2));
    await vi.waitFor(() => expect((q("settings-provider-pi-apply") as HTMLButtonElement).disabled).toBe(false));
    flushSync();
    expect(calls.filter((c) => c.type === "provider.preview")[1]).toEqual({ type: "provider.preview", input: { cli: "pi", models, settings } });
    q("settings-provider-pi-apply")!.click();
    await vi.waitFor(() => expect(calls.some((c) => c.type === "provider.apply")).toBe(true));
    await vi.waitFor(() => expect(q("settings-provider-pi-result")).not.toBeNull());
    expect(calls.find((c) => c.type === "provider.apply")).toEqual({ type: "provider.apply", input: { cli: "pi", models, settings } });
  });

  it("a switch saves its own patch; a refused save shows the daemon's error in a banner", async () => {
    const { q, pick, calls, props } = await render();
    pick("general");
    expect(q("settings-notifications-desktop")!.getAttribute("aria-checked")).toBe("true");
    q("settings-notifications-desktop")!.click();
    await vi.waitFor(() => expect(sets(calls)).toEqual([{ notifications: { desktop: false } }]));
    props.request = (async (msg: Request) => {
      if (msg.type === "settings.set") throw new Error("Desktop notifications refused");
      return { settings: SETTINGS, claudeAccounts: [] };
    }) as never;
    flushSync();
    q("settings-notifications-desktop")!.click();
    await vi.waitFor(() => expect(q("banner-error")?.textContent).toContain("Desktop notifications refused"));
  });

  it("two fields edited before the refetch of the first save both keep their edit", async () => {
    const { q, pick, calls, props } = await render();
    pick("files");
    const first = q("settings-git-commitMessageModel") as HTMLInputElement;
    const second = q("settings-git-commitMessageInstruction-input") as HTMLTextAreaElement;
    type(first, "sonnet");
    type(second, "Use Vietnamese.");
    blur(first);
    props.changed++;
    await vi.waitFor(() => expect(calls.filter((c) => c.type === "settings.get").length).toBeGreaterThan(1));
    await Promise.resolve();
    flushSync();
    expect((q("settings-git-commitMessageInstruction-input") as HTMLTextAreaElement).value).toBe("Use Vietnamese.");
    blur(second);
    await vi.waitFor(() => expect(sets(calls)).toEqual([{ git: { commitMessageModel: "sonnet" } }, { git: { commitMessageInstruction: "Use Vietnamese." } }]));
  });

  it("the commit message format select saves git.commitMessageFormat", async () => {
    const { q, pick, calls } = await render();
    pick("files");
    expect(q("settings-git-commitMessageFormat")!.textContent).toContain("Off");
    await openSelect(q("settings-git-commitMessageFormat")!);
    await pickItem(q("settings-git-commitMessageFormat-conventional")!);
    await vi.waitFor(() => expect(sets(calls).at(-1)).toEqual({ git: { commitMessageFormat: "conventional" } }));
    expect(q("settings-git-commitMessageFormat")!.textContent).toContain("Conventional Commits");
  });

  it("the default pull request template textarea saves git.pullRequestTemplate with its own max length", async () => {
    const { q, pick, calls } = await render();
    pick("files");
    const area = q("settings-git-pullRequestTemplate-input") as HTMLTextAreaElement;
    expect(area).not.toBeNull();
    expect(area.getAttribute("maxlength")).toBe(String(PULL_REQUEST_TEMPLATE_MAX));
    type(area, "## My PR\n\n- [ ] Tested");
    blur(area);
    await vi.waitFor(() => expect(sets(calls).at(-1)).toEqual({ git: { pullRequestTemplate: "## My PR\n\n- [ ] Tested" } }));
  });

  it("Enter in a field commits it and is default-prevented, so it cannot activate the Back button the focus falls to on a phone", async () => {
    const { q, pick } = await render();
    pick("files");
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    q("settings-git-commitMessageModel")!.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(q("settings-panel")!.className).not.toContain("max-md:hidden");
  });

  it("the global default CLI select saves sessions.defaultCli and shows the chosen CLI", async () => {
    const { q, pick, calls } = await render();
    pick("sessions");
    expect(q("settings-sessions-defaultCli")!.textContent).toContain("Claude Code");
    await openSelect(q("settings-sessions-defaultCli")!);
    await pickItem(q("settings-sessions-defaultCli-codex")!);
    await vi.waitFor(() => expect(sets(calls)).toEqual([{ sessions: { defaultCli: "codex" } }]));
    await vi.waitFor(() => expect(q("settings-sessions-defaultCli")!.textContent).toContain("Codex"));
  });

  it("shows per-action Workflow CLI selects and saves workflow overrides", async () => {
    const { q, pick, calls } = await render();
    pick("sessions");
    expect(q("settings-workflow-toTickets")!.textContent).toContain("Claude Code");
    expect(q("settings-workflow-implementSpec")!.textContent).toContain("Pi");
    expect(q("settings-workflow-implement")!.textContent).toContain("Pi");
    await openSelect(q("settings-workflow-implementSpec")!);
    await pickItem(q("settings-workflow-implementSpec-claude")!);
    await vi.waitFor(() => expect(sets(calls).at(-1)).toEqual({ workflow: { implementSpec: "claude" } }));
    await vi.waitFor(() => expect(q("settings-workflow-implementSpec")!.textContent).toContain("Claude Code"));
  });

  it("shows the Codex account section: switch, add and remove a saved API key account", async () => {
    const { q, pick, calls } = await render({ cliCapabilities: { claude: TEST_CAPABILITIES, codex: TEST_CAPABILITIES } });
    pick("engines");
    expect(q("settings-account")).not.toBeNull();
    expect(q("settings-codex-account")).not.toBeNull();
    expect(q("settings-codex-account-list")!.textContent).toContain("Default (Codex login)");
    expect(q("settings-codex-account-list")!.textContent).toContain("Codex Work");
    const all = [...document.querySelectorAll<HTMLElement>('[data-testid="settings-codex-account-option"]')];
    expect(all).toHaveLength(2);
    all[1]!.click();
    await vi.waitFor(() => expect(calls.some((c) => c.type === "settings.set" && JSON.stringify(c).includes('"codex"'))).toBe(true));
    expect(sets(calls)).toContainEqual({ codex: { account: "cx1" } });
    // Add a key account.
    type(q("settings-codex-account-name") as HTMLInputElement, "Personal");
    type(q("settings-codex-account-key") as HTMLInputElement, "sk-test");
    q("settings-codex-account-add")!.click();
    await vi.waitFor(() => expect(calls).toContainEqual({ type: "codex.account.add", name: "Personal", token: "sk-test" }));
  });

  it("the Claude account group follows the effective CLI's accountSwitch capability (GH-54)", async () => {
    const claude = await render({ cliCapabilities: TEST_CLI_CAPABILITIES });
    claude.pick("engines");
    expect(claude.q("settings-account-gap")).toBeNull();
    expect(claude.q("settings-account")).not.toBeNull();
    app && unmount(app);

    const codex = await render({ cliCapabilities: TEST_CLI_CAPABILITIES, defaultCli: "codex" });
    codex.pick("engines");
    expect(codex.q("settings-account")).toBeNull();
    expect(codex.q("settings-account-gap")!.textContent).toContain("accountSwitch is not supported by this CLI");
    app && unmount(app);

    // A Project override to Claude keeps the section even when the global default is Codex.
    const overridden = await render({
      cliCapabilities: TEST_CLI_CAPABILITIES,
      project: { cwd: "/p/app", name: "app" },
      overrides: { local: { "/p/app": { cli: "claude" } } } as never,
    });
    overridden.pick("engines");
    expect(overridden.q("settings-account-gap")).toBeNull();
  });

  it("marks each global row the shown Project overrides, with a button that opens its Project settings", async () => {
    const onProjectSettings = vi.fn();
    const { q, pick } = await render({ project: { cwd: "/p/app", name: "app" }, overrides: { local: { "/p/app": { history: { enabled: false }, commitMessage: { model: "opus", format: "conventional" }, cli: "codex", workflow: { implementSpec: "claude" } } } } as never, onProjectSettings });
    pick("files");
    expect(q("settings-history-enabled-overridden")?.textContent).toContain("Overridden in this project");
    expect(q("settings-history-enabled")!.getAttribute("aria-describedby")).toContain("settings-history-enabled-overridden-text");
    expect(q("settings-git-commitMessageModel-overridden")).not.toBeNull();
    expect(q("settings-git-commitMessageFormat-overridden")).not.toBeNull();
    pick("sessions");
    expect(q("settings-sessions-defaultCli-overridden")).not.toBeNull();
    expect(q("settings-workflow-implementSpec-overridden")).not.toBeNull();
    pick("files");
    q("settings-history-enabled-overridden-open")!.click();
    expect(onProjectSettings).toHaveBeenCalledTimes(1);
  });

  it("Settings › Sides Add Side probes once when opened, refreshes on demand, shows agent-deck and switchable aliases", async () => {
    let discovers = 0;
    const fingerprint = (c: string) => c.repeat(64);
    const first: SideDiscoveryResult = {
      candidates: [
        {
          id: "docker:dev",
          kind: "docker",
          name: "dev",
          label: "Docker: dev",
          aliases: [
            { id: "docker:dev", kind: "docker", name: "dev", label: "Docker: dev" },
            { id: "ssh:devbox", kind: "ssh", name: "devbox", label: "SSH: devbox" },
          ],
          fingerprint: fingerprint("f"),
          platform: "linux",
          hostname: "devbox",
          agentDeck: { version: "1.2.3", schema: [2, 2], compatible: true },
        },
        {
          id: "ssh:plain",
          kind: "ssh",
          name: "plain",
          label: "SSH: plain",
          aliases: [{ id: "ssh:plain", kind: "ssh", name: "plain", label: "SSH: plain" }],
          fingerprint: fingerprint("e"),
          platform: "linux",
          hostname: "plainbox",
        },
      ],
    };
    const second: SideDiscoveryResult = { candidates: [first.candidates[1]!] };
    const { q, pick, calls } = await render({ sides: [{ id: "local", label: "Linux", state: "ready" }], reply: (m) => (m.type === "side.discover" ? (++discovers === 1 ? first : second) : undefined) });
    pick("sides");
    expect(q("add-side-panel")).toBeNull();
    q("add-side-toggle")!.click();
    await vi.waitFor(() => expect(q("side-candidate-docker:dev")).not.toBeNull());
    expect(calls.filter((c) => c.type === "side.discover")).toHaveLength(1);
    expect(q("side-candidate-ssh:plain")).not.toBeNull();
    expect(q("side-candidate-name")!.textContent).toBe("Docker: dev");
    expect(q("side-candidate-host")!.textContent).toContain("devbox");
    const decks = [...document.querySelectorAll<HTMLElement>('[data-testid="side-candidate-agentdeck"]')];
    expect(decks.map((d) => d.dataset.agentdeck)).toEqual(["running", "none"]);
    expect(decks[0]!.textContent).toContain("Agent Deck running (1.2.3)");
    expect(decks[1]!.textContent).toContain("No Agent Deck running");
    // The merged candidate's alias is switchable.
    q("side-candidate-alias-ssh:devbox")!.click();
    flushSync();
    expect(q("side-candidate-ssh:devbox")).not.toBeNull();
    expect(q("side-candidate-name")!.textContent).toBe("SSH: devbox");
    expect(q("side-candidate-alias-ssh:devbox")!.getAttribute("aria-pressed")).toBe("true");
    // No background probing: still one request while the panel stays open.
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.filter((c) => c.type === "side.discover")).toHaveLength(1);
    // Refresh probes again and replaces the list.
    q("add-side-refresh")!.click();
    await vi.waitFor(() => expect(q("side-candidate-docker:dev")).toBeNull());
    expect(calls.filter((c) => c.type === "side.discover")).toHaveLength(2);
    expect(q("side-candidate-ssh:plain")).not.toBeNull();
    // Closing and reopening the panel probes once more.
    q("add-side-toggle")!.click();
    flushSync();
    expect(q("add-side-panel")).toBeNull();
    q("add-side-toggle")!.click();
    await vi.waitFor(() => expect(calls.filter((c) => c.type === "side.discover")).toHaveLength(3));
  });

  it("Settings › Sides Add Side offers the Add SSH host entry and reports a discovery failure", async () => {
    let fail = true;
    const { q, pick, calls } = await render({
      sides: [{ id: "local", label: "Linux", state: "ready" }],
      reply: (m) => {
        if (m.type === "side.discover") return fail ? Promise.reject(new Error("older daemon")) : { candidates: [] };
        if (m.type === "ssh.add") return { side: "ssh:added" };
        return undefined;
      },
    });
    pick("sides");
    q("add-side-toggle")!.click();
    await vi.waitFor(() => expect(q("add-side-error")?.textContent).toContain("older daemon"));
    expect(q("add-ssh-host")).not.toBeNull();
    fail = false;
    q("add-ssh-host")!.click();
    flushSync();
    expect(q("add-ssh-host-dialog")).not.toBeNull();
    const input = q("add-ssh-host-command") as HTMLInputElement;
    type(input, "ssh me@newbox");
    q("add-ssh-host-submit")!.click();
    await vi.waitFor(() => expect(calls.some((c) => c.type === "ssh.add" && (c as { command?: string }).command === "ssh me@newbox")).toBe(true));
    await vi.waitFor(() => expect(calls.filter((c) => c.type === "side.discover")).toHaveLength(2));
    await vi.waitFor(() => expect(q("add-side-empty")).not.toBeNull());
  });

  it("Settings › Sides lists Configured Sides only (not this machine), with blocked/offline reasons, Retry, Update and Remove", async () => {
    const local: SideInfo = { id: "local", label: "Linux", state: "ready", hostname: "hubbox" };
    const ready: SideInfo = { id: "wsl:Ubuntu", label: "WSL: Ubuntu", state: "ready", autoStart: true };
    const off: SideInfo = { id: "docker:off", label: "Docker: off", state: "off" };
    const blocked: SideInfo = { id: "ssh:blocked", label: "SSH: blocked", state: "off", blocked: { reason: "tmux_missing", message: "SSH: blocked has no tmux." } };
    const old: SideInfo = { id: "ssh:old", label: "SSH: old", state: "error", mismatch: { local: "2.0.0", remote: "1.0.0", localSchema: [2, 2], remoteSchema: [1, 1], remoteOlder: true } };
    let current = [local, ready, off, blocked, old];
    const { q, pick, calls } = await render({
      sides: current,
      reply: (m) => {
        if (m.type === "side.list") return { sides: current };
        if (m.type === "side.remove") {
          current = current.filter((s) => s.id !== (m as { side?: string }).side);
          return {};
        }
        if (m.type === "side.start" || m.type === "side.updateRemote" || m.type === "side.prefs") return {};
        return undefined;
      },
    });
    pick("sides");
    await vi.waitFor(() => expect(q("settings-side-wsl:Ubuntu")).not.toBeNull());
    expect(q("settings-side-local"), "this machine is not managed as a Side").toBeNull();
    expect(q("settings-side-ssh:blocked")!.textContent).toContain("SSH: blocked has no tmux.");
    expect(q("settings-side-docker:off")!.textContent).toContain("Not running");
    // Retry and Update actions.
    q("settings-side-retry-ssh:blocked")!.click();
    await vi.waitFor(() => expect(calls.some((c) => c.type === "side.start" && (c as { side?: string }).side === "ssh:blocked")).toBe(true));
    q("settings-side-update-remote-ssh:old")!.click();
    await vi.waitFor(() => expect(calls.some((c) => c.type === "side.updateRemote" && (c as { side?: string }).side === "ssh:old")).toBe(true));
    // Remove clears the row through a fresh side.list.
    q("settings-side-remove-wsl:Ubuntu")!.click();
    await vi.waitFor(() => expect(q("settings-side-wsl:Ubuntu")).toBeNull());
    expect(calls).toContainEqual(expect.objectContaining({ type: "side.remove", side: "wsl:Ubuntu" }));
    expect(calls.filter((c) => c.type === "side.list").length).toBeGreaterThanOrEqual(1);
  });

  it("Settings › Sides Add Side checks candidates: blocked tmux / CLI cannot be added; passing candidates save and start with the right setup; failures offer Retry", async () => {
    const local: SideInfo = { id: "local", label: "Linux", state: "ready" };
    const candidates: SideCandidate[] = [
      { id: "docker:blocked", kind: "docker", name: "blocked", label: "Docker: blocked", aliases: [{ id: "docker:blocked", kind: "docker", name: "blocked", label: "Docker: blocked" }], fingerprint: "a".repeat(64), platform: "linux", hostname: "box1" },
      { id: "wsl:U", kind: "wsl", name: "U", label: "WSL: U", aliases: [{ id: "wsl:U", kind: "wsl", name: "U", label: "WSL: U" }], fingerprint: "b".repeat(64), platform: "linux", hostname: "box2" },
      { id: "ssh:box", kind: "ssh", name: "box", label: "SSH: box", aliases: [{ id: "ssh:box", kind: "ssh", name: "box", label: "SSH: box" }], fingerprint: "c".repeat(64), platform: "linux", hostname: "box3", agentDeck: { version: "1.1.0", schema: [1, 1], compatible: false } },
    ];
    const checks: Record<string, SideCheck> = {
      "docker:blocked": { verdict: "blocked", reason: "tmux_missing", message: "Docker: blocked has no tmux.", key: "k", facts: { reachable: true, installed: "none", clis: { claude: "2.0.0" } } },
      "wsl:U": { verdict: "install", message: "Install agent-deck there.", key: "k", facts: { reachable: true, installed: "none", tmux: "tmux 3.4", clis: { claude: "2.0.0" } } },
      "ssh:box": { verdict: "installed", key: "k", facts: { reachable: true, installed: "current", tmux: "tmux 3.4", clis: { claude: "2.0.0" }, hub: { version: "1.2.3" } } },
    };
    let live: SideInfo[] = [local];
    let failStart = false;
    const put = (row: SideInfo) => {
      live = [...live.filter((x) => x.id !== row.id), row];
    };
    const { q, pick, calls } = await render({
      sides: live,
      reply: (m) => {
        if (m.type === "side.discover") return { candidates };
        if (m.type === "side.check") return checks[(m as { side?: string }).side ?? ""]!;
        if (m.type === "side.prefs") {
          const side = (m as { side?: string }).side!;
          put({ id: side, label: side, state: "off" });
          return {};
        }
        if (m.type === "side.start") {
          const side = (m as { side?: string }).side!;
          if (failStart && side === "ssh:box") {
            failStart = false;
            throw new Error("start failed");
          }
          put({ id: side, label: side, state: "ready", autoStart: true });
          return {};
        }
        if (m.type === "side.list") return { sides: live };
        return undefined;
      },
    });
    pick("sides");
    q("add-side-toggle")!.click();
    await vi.waitFor(() => expect(q("side-candidate-docker:blocked")).not.toBeNull());
    const inRow = (id: string, tid: string) => q(`side-candidate-${id}`)!.querySelector<HTMLElement>(`[data-testid="${tid}"]`);
    expect(inRow("ssh:box", "side-candidate-update")?.textContent).toContain("Agent Deck 1.1.0");

    // Every discovered candidate is checked read-only before Add; blocked shows its reason and tmux / CLI facts.
    await vi.waitFor(() => expect(calls.filter((c) => c.type === "side.check").map((c) => (c as { side?: string }).side).sort()).toEqual(["docker:blocked", "ssh:box", "wsl:U"]));
    await vi.waitFor(() => expect(inRow("docker:blocked", "side-candidate-blocked")).not.toBeNull());
    expect(inRow("docker:blocked", "side-candidate-blocked")!.textContent).toContain("tmux");
    expect((inRow("docker:blocked", "side-candidate-add-docker:blocked") as HTMLButtonElement).disabled).toBe(true);
    expect(inRow("docker:blocked", "side-candidate-fact-tmux")!.dataset.status).toBe("missing");
    expect(inRow("docker:blocked", "side-candidate-fact-claude")!.dataset.status).toBe("ok");
    expect(inRow("docker:blocked", "side-candidate-fact-codex")!.dataset.status).toBe("missing");
    expect(inRow("docker:blocked", "side-candidate-fact-pi")!.dataset.status).toBe("missing");
    expect(inRow("docker:blocked", "side-candidate-recheck")).not.toBeNull();
    expect(calls.some((c) => (c.type === "side.prefs" || c.type === "side.start") && (c as { side?: string }).side === "docker:blocked")).toBe(false);
    inRow("docker:blocked", "side-candidate-recheck")!.click();
    await vi.waitFor(() => expect(calls.filter((c) => c.type === "side.check" && (c as { side?: string }).side === "docker:blocked")).toHaveLength(2));
    await vi.waitFor(() => expect(inRow("docker:blocked", "side-candidate-blocked")).not.toBeNull());

    // Install candidate: already checked, single-CLI absence is visible, Add is enabled; save (start: true), then start with setup needed.
    await vi.waitFor(() => expect(inRow("wsl:U", "side-candidate-fact-claude")).not.toBeNull());
    expect(inRow("wsl:U", "side-candidate-fact-claude")!.dataset.status).toBe("ok");
    expect(inRow("wsl:U", "side-candidate-fact-codex")!.dataset.status).toBe("missing");
    await vi.waitFor(() => expect((inRow("wsl:U", "side-candidate-add-wsl:U") as HTMLButtonElement).disabled).toBe(false));
    q("side-candidate-add-wsl:U")!.click();
    await vi.waitFor(() => expect(inRow("wsl:U", "side-candidate-added")).not.toBeNull());
    expect(calls.filter((c) => c.type === "side.check" && (c as { side?: string }).side === "wsl:U")).toHaveLength(1);
    expect(calls).toContainEqual(expect.objectContaining({ type: "side.prefs", side: "wsl:U", start: true }));
    expect(calls).toContainEqual(expect.objectContaining({ type: "side.start", side: "wsl:U", setup: "needed" }));

    // Installed candidate starts with setup never; a failed start shows the reason and Retry starts again.
    failStart = true;
    await vi.waitFor(() => expect((inRow("ssh:box", "side-candidate-add-ssh:box") as HTMLButtonElement).disabled).toBe(false));
    q("side-candidate-add-ssh:box")!.click();
    await vi.waitFor(() => expect(inRow("ssh:box", "side-candidate-error")).not.toBeNull());
    expect(inRow("ssh:box", "side-candidate-error")!.textContent).toContain("start failed");
    expect(calls).toContainEqual(expect.objectContaining({ type: "side.start", side: "ssh:box", setup: "never" }));
    inRow("ssh:box", "side-candidate-retry")!.click();
    await vi.waitFor(() => expect(inRow("ssh:box", "side-candidate-added")).not.toBeNull());
    expect(calls.filter((c) => c.type === "side.start" && (c as { side?: string }).side === "ssh:box")).toHaveLength(2);
  });

  it("Settings › Sides Add Side checks the selected alias of a merged candidate before Add", async () => {
    const local: SideInfo = { id: "local", label: "Linux", state: "ready" };
    const candidate: SideCandidate = {
      id: "ssh:ok",
      kind: "ssh",
      name: "ok",
      label: "SSH: ok",
      aliases: [
        { id: "ssh:ok", kind: "ssh", name: "ok", label: "SSH: ok" },
        { id: "ssh:blocked", kind: "ssh", name: "blocked", label: "SSH: blocked" },
      ],
      fingerprint: "d".repeat(64),
      platform: "linux",
      hostname: "box",
    };
    const checks: Record<string, SideCheck> = {
      "ssh:ok": { verdict: "installed", key: "k", facts: { reachable: true, installed: "current", tmux: "tmux 3.4", clis: { claude: "2.0.0", codex: "0.9.0", pi: "1.0.0" } } },
      "ssh:blocked": { verdict: "blocked", reason: "cli_missing", message: "SSH: blocked has no supported CLI.", key: "k", facts: { reachable: true, installed: "current", tmux: "tmux 3.4", clis: {} } },
    };
    const { q, pick, calls } = await render({
      sides: [local],
      reply: (m) => {
        if (m.type === "side.discover") return { candidates: [candidate] };
        if (m.type === "side.check") return checks[(m as { side?: string }).side ?? ""]!;
        return undefined;
      },
    });
    pick("sides");
    q("add-side-toggle")!.click();
    await vi.waitFor(() => expect(q("side-candidate-ssh:ok")).not.toBeNull());
    const inRow = (id: string, tid: string) => q(`side-candidate-${id}`)!.querySelector<HTMLElement>(`[data-testid="${tid}"]`);
    await vi.waitFor(() => expect((inRow("ssh:ok", "side-candidate-add-ssh:ok") as HTMLButtonElement).disabled).toBe(false));
    q("side-candidate-alias-ssh:blocked")!.click();
    flushSync();
    await vi.waitFor(() => expect(q("side-candidate-ssh:blocked")).not.toBeNull());
    await vi.waitFor(() => expect(inRow("ssh:blocked", "side-candidate-blocked")).not.toBeNull());
    expect(inRow("ssh:blocked", "side-candidate-fact-claude")!.dataset.status).toBe("missing");
    expect((inRow("ssh:blocked", "side-candidate-add-ssh:blocked") as HTMLButtonElement).disabled).toBe(true);
    expect(calls.filter((c) => c.type === "side.check" && (c as { side?: string }).side === "ssh:blocked")).toHaveLength(1);
  });
});
