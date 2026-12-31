// @module-tag user-visible
import { flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PULL_REQUEST_TEMPLATE_MAX, type Settings, type SideDiscoveryResult, type SideInfo } from "@agent-deck/protocol";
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
    const { q, pick } = await render({ project: { cwd: "/p/app", name: "app" }, overrides: { local: { "/p/app": { history: { enabled: false }, commitMessage: { model: "opus", format: "conventional" }, cli: "codex" } } } as never, onProjectSettings });
    pick("files");
    expect(q("settings-history-enabled-overridden")?.textContent).toContain("Overridden in this project");
    expect(q("settings-history-enabled")!.getAttribute("aria-describedby")).toContain("settings-history-enabled-overridden-text");
    expect(q("settings-git-commitMessageModel-overridden")).not.toBeNull();
    expect(q("settings-git-commitMessageFormat-overridden")).not.toBeNull();
    pick("sessions");
    expect(q("settings-sessions-defaultCli-overridden")).not.toBeNull();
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
});
