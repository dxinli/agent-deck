// @module-tag user-visible
import { flushSync } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectOverrides, Settings } from "@agent-deck/protocol";
import type { Request } from "@web/client.ts";
import { jiraOf, jiraOriginOf } from "@web/project-settings.ts";
import { TEST_CAPABILITIES, TEST_CLI_CAPABILITIES } from "@web/test-fixtures.ts";
import ProjectSettingsDialog from "./project-settings-dialog.svelte";
import { openSelect, pickItem, q, render, settle, typeInto } from "./settings-test-utils.svelte";

let view: ReturnType<typeof render> | undefined;
afterEach(() => view?.unmount());

async function setup({ side = "local", overrides = {}, refuse, tokens, hold, refuseWhen, projectPatch, defaultCli = "claude", cliCapabilities, externalProvider }: { projectPatch?: boolean; side?: string; overrides?: Settings["projects"]["overrides"]; refuse?: string; tokens?: string[]; hold?: string; refuseWhen?: string; defaultCli?: string; cliCapabilities?: typeof TEST_CLI_CAPABILITIES; externalProvider?: { claude: boolean; codex: boolean } } = {}) {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  let saved = tokens;
  let settings = { sessions: { defaultCli }, workflow: { toTickets: "claude", implementSpec: "pi", implement: "pi" }, jira: { url: "https://acme.atlassian.net", email: "ann@example.com", template: "{type}/{key}", jql: "" }, history: { enabled: true, exclude: [] }, claude: { account: "" }, codex: { account: "" }, git: { commitMessageInstruction: "Global rule", commitMessageInstructions: { "/other": "Other rule" }, commitMessageModel: "haiku", commitMessageFormat: "off" }, labels: { projects: { "/other": { name: "Other" } }, sides: {} }, projects: { overrides } } as unknown as Settings;
  const calls: Request[] = [];
  const request = vi.fn(async (msg: Request) => {
    calls.push(msg);
    if (msg.type === hold) await held;
    if (msg.type === "settings.set") {
      if (refuse && (!refuseWhen || JSON.stringify(msg).includes(refuseWhen))) throw new Error(refuse);
      const patch = msg.patch as { projects?: Settings["projects"]; git?: Partial<Settings["git"]>; labels?: Partial<Settings["labels"]> };
      settings = { ...settings, ...(patch.projects && { projects: { overrides: patch.projects.overrides } }), ...(patch.git && { git: { ...settings.git, ...patch.git } }), ...(patch.labels && { labels: { ...settings.labels, ...patch.labels } }) };
    }
    if (msg.type === "settings.project") {
      if (refuse) throw new Error(refuse);
      const { side: sd, cwd: c, overrides: o } = msg as unknown as { side: string; cwd: string; overrides: ProjectOverrides | null };
      const { [c]: _, ...rest } = settings.projects.overrides[sd] ?? {};
      const side2 = o ? { ...rest, [c]: o } : rest;
      const { [sd]: __, ...others } = settings.projects.overrides;
      settings = { ...settings, projects: { overrides: { ...others, ...(Object.keys(side2).length && { [sd]: side2 }) } } };
    }
    if (msg.type === "jira.token") {
      if (refuse) throw new Error(refuse);
      const origin = jiraOriginOf(jiraOf(settings.projects.overrides, side, "/p", settings.jira).url);
      saved = msg.token === null ? saved?.filter((o) => o !== origin) : [...new Set([...(saved ?? []), origin])];
    }
    if (msg.type === "jira.test") return { user: "Dana Center" };
    return { settings, ...(projectPatch && { projectPatch: true }), daemon: { claudeEnvToken: false, ...(externalProvider && { externalProvider }) }, claudeAccounts: [{ id: "a1", name: "Work" }], codexAccounts: [{ id: "c1", name: "Codex Work" }], ...(saved && { jiraTokens: saved }) };
  });
  view?.unmount();
  view = render(ProjectSettingsDialog, { open: true, cwd: "/p", name: "proj", side, request, onClose: () => {}, ...(cliCapabilities && { cliCapabilities }) });
  await settle();
  const requests = (type: string) => calls.filter((c) => c.type === type);
  const patches = () => calls.filter((c) => c.type === "settings.set" && (c as { patch: { projects?: unknown } }).patch.projects).map((c) => (c as { patch: { projects: Settings["projects"] } }).patch.projects.overrides);
  const sets = () => calls.filter((c) => c.type === "settings.set").map((c) => (c as { patch: unknown }).patch);
  return { sets, q, patches, requests, release: async () => (release(), await settle()) };
}
const click = async (el: HTMLElement | null | undefined) => {
  el!.click();
  await settle();
};
/** Opens the select of a row and picks one of its items. */
const choose = async (id: string, value: string) => {
  await openSelect(q(`${id}-select`)!);
  await pickItem(q(`${id}-${value}`)!);
};
const enter = async (id: string) => {
  q(id)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await settle();
};
const GLOBAL_ORIGIN = "https://acme.atlassian.net";

it("an unset field shows Global (<value>) and no reset", async () => {
  const { q } = await setup();
  expect(q("project-account-select")!.textContent).toContain("Global");
  expect(q("project-history-select")!.textContent).toContain("Global (On)");
  expect(q<HTMLInputElement>("project-commit-model-input")!.placeholder).toBe("Global (haiku)");
  expect(q("project-history-status")!.textContent).toBe("Global");
  expect((q("project-history-reset") as HTMLButtonElement).disabled).toBe(true);
});

it("setting a field saves the whole map, shows Project and a reset that unsets it", async () => {
  const { q, patches } = await setup();
  await choose("project-history", "off");
  expect(patches()).toEqual([{ local: { "/p": { history: { enabled: false } } } }]);
  expect(q("project-history-status")!.textContent).toBe("Project");
  expect(q("project-history-select")!.textContent).toContain("Off");
  await click(q("project-history-reset"));
  expect(patches().at(-1)).toEqual({});
  expect(q("project-history-status")!.textContent).toBe("Global");
});

it("a daemon with the per-Project patch gets only this Project's entry (null when it empties) and never the whole map", async () => {
  const { requests, sets } = await setup({ projectPatch: true, overrides: { local: { "/other": { account: "cli" } }, "ssh:x": { "/p": { history: { enabled: false } } } } });
  await choose("project-history", "off");
  expect(requests("settings.project")[0]).toMatchObject({ side: "local", cwd: "/p", overrides: { history: { enabled: false } } });
  await click(q("project-history-reset"));
  expect(requests("settings.project").at(-1)).toMatchObject({ side: "local", cwd: "/p", overrides: null });
  expect(sets()).toEqual([]);
});

it("each remaining select field can be set: history off, account, cli", async () => {
  const { patches } = await setup();
  await choose("project-history", "off");
  await choose("project-account", "a1");
  await choose("project-cli", "codex");
  expect(patches().at(-1)).toEqual({ local: { "/p": { history: { enabled: false }, account: "a1", cli: "codex" } } });
});

it("CLI: shows Global (<global default>), saving sets cli and reset unsets it", async () => {
  const { q, patches } = await setup({ defaultCli: "codex" });
  expect(q("project-cli-select")!.textContent).toContain("Global (Codex)");
  await choose("project-cli", "claude");
  expect(patches()).toEqual([{ local: { "/p": { cli: "claude" } } }]);
  expect(q("project-cli-status")!.textContent).toBe("Project");
  expect(q("project-cli-select")!.textContent).toContain("Claude Code");
  await click(q("project-cli-reset"));
  expect(patches().at(-1)).toEqual({});
  expect(q("project-cli-status")!.textContent).toBe("Global");
  expect(q("project-cli-select")!.textContent).toContain("Global (Codex)");
});

it("Workflow actions: shows the global defaults, saves a per-action Project override and resets it", async () => {
  const { q, patches } = await setup();
  expect(q("project-workflow-toTickets-select")!.textContent).toContain("Global (Claude Code)");
  expect(q("project-workflow-implementSpec-select")!.textContent).toContain("Global (Pi)");
  expect(q("project-workflow-implement-select")!.textContent).toContain("Global (Pi)");
  await choose("project-workflow-implementSpec", "claude");
  expect(patches()).toEqual([{ local: { "/p": { workflow: { implementSpec: "claude" } } } }]);
  expect(q("project-workflow-implementSpec-status")!.textContent).toBe("Project");
  await choose("project-workflow-implement", "claude");
  expect(patches().at(-1)).toEqual({ local: { "/p": { workflow: { implementSpec: "claude", implement: "claude" } } } });
  await click(q("project-workflow-implementSpec-reset"));
  expect(patches().at(-1)).toEqual({ local: { "/p": { workflow: { implement: "claude" } } } });
  expect(q("project-workflow-implementSpec-status")!.textContent).toBe("Global");
});

it("Workflow override uses settings.project when the daemon supports per-Project patches", async () => {
  const { requests, sets } = await setup({ projectPatch: true });
  await choose("project-workflow-toTickets", "codex");
  expect(requests("settings.project")[0]).toMatchObject({ side: "local", cwd: "/p", overrides: { workflow: { toTickets: "codex" } } });
  expect(sets()).toEqual([]);
});

it("the commit message model field saves under commitMessage and keeps the other fields", async () => {
  const { patches } = await setup();
  const input = q<HTMLInputElement>("project-commit-model-input")!;
  expect(input.placeholder).toBe("Global (haiku)");
  typeInto(input, "opus");
  await enter("project-commit-model-input");
  expect(patches()).toEqual([{ local: { "/p": { commitMessage: { model: "opus" } } } }]);
});

it("the commit message format select saves the Project override and resets to the global one", async () => {
  const { q, patches } = await setup();
  expect(q("project-commit-format-select")!.textContent).toContain("Global (Off)");
  await choose("project-commit-format", "conventional");
  expect(patches()).toEqual([{ local: { "/p": { commitMessage: { format: "conventional" } } } }]);
  expect(q("project-commit-format-select")!.textContent).toContain("Conventional Commits");
  await click(q("project-commit-format-reset"));
  expect(patches().at(-1)).toEqual({});
});

/** Codex capabilities: commit messages are supported, but Claude model aliases are ignored (`haiku` is not a Codex model). */
const CODEX_COMMIT_CAPS = { ...TEST_CAPABILITIES, commitMessage: { supported: true, commitMessageModelAliases: false } };
const CLI_CAPS = { claude: TEST_CAPABILITIES, codex: CODEX_COMMIT_CAPS };
type SetupOptions = NonNullable<Parameters<typeof setup>[0]>;
const claudeProjects: { name: string; opts: SetupOptions }[] = [
  { name: "global default CLI", opts: { defaultCli: "claude" } },
  { name: "Project CLI override", opts: { defaultCli: "codex", overrides: { local: { "/p": { cli: "claude" } } } } },
];
const codexProjects: { name: string; opts: SetupOptions }[] = [
  { name: "global default CLI", opts: { defaultCli: "codex" } },
  { name: "Project CLI override", opts: { defaultCli: "claude", overrides: { local: { "/p": { cli: "codex" } } } } },
];

it.each(claudeProjects)("a Claude project ($name) keeps the Claude commit message model placeholder and hint", async ({ opts }) => {
  await setup({ ...opts, cliCapabilities: CLI_CAPS });
  const input = q<HTMLInputElement>("project-commit-model-input")!;
  expect(input.placeholder).toBe("Global (haiku)");
  const row = q("project-commit-model")!;
  expect(row.textContent).toContain("Commit message model");
  expect(row.textContent).toContain("Claude model alias or id used by Generate in this project.");
});

it.each(codexProjects)("a Codex project ($name) shows a Codex-default placeholder and Codex hint", async ({ opts }) => {
  await setup({ ...opts, cliCapabilities: CLI_CAPS });
  const input = q<HTMLInputElement>("project-commit-model-input")!;
  expect(input.placeholder).toBe("Codex default");
  const row = q("project-commit-model")!;
  expect(row.textContent).toContain("Commit message Codex model");
  expect(row.textContent).toContain("Model id Codex uses for Generate in this project. Claude aliases such as haiku are ignored; empty lets Codex pick its own default.");
});

it("a Codex project still saves and resets the commit message model override", async () => {
  const { q, patches } = await setup({ defaultCli: "codex", cliCapabilities: CLI_CAPS });
  const input = q<HTMLInputElement>("project-commit-model-input")!;
  typeInto(input, "gpt-5-codex");
  await enter("project-commit-model-input");
  expect(patches()).toEqual([{ local: { "/p": { commitMessage: { model: "gpt-5-codex" } } } }]);
  expect(q("project-commit-model-status")!.textContent).toBe("Project");
  expect(q<HTMLInputElement>("project-commit-model-input")!.placeholder).toBe("Codex default");
  await click(q("project-commit-model-reset"));
  expect(patches().at(-1)).toEqual({});
  expect(q("project-commit-model-status")!.textContent).toBe("Global");
});

it("a Project on another Side keys its entry by the Side, allows a CLI override, and has no account or workflow row", async () => {
  const { patches } = await setup({ side: "wsl:Ubuntu" });
  expect(q("project-account")).toBeNull();
  expect(q("project-account-side")).not.toBeNull();
  expect(q("project-cli")).not.toBeNull();
  expect(q("project-settings-workflow")).toBeNull();
  await choose("project-history", "off");
  expect(patches()).toEqual([{ "wsl:Ubuntu": { "/p": { history: { enabled: false } } } }]);
  await choose("project-cli", "codex");
  expect(patches().at(-1)).toEqual({ "wsl:Ubuntu": { "/p": { cli: "codex", history: { enabled: false } } } });
});

it("the daemon's refusal shows under the field", async () => {
  await setup({ refuse: "Jira URL must be https" });
  await choose("project-history", "off");
  expect(q("project-history-error")!.textContent).toBe("Jira URL must be https");
  expect(q("project-history-status")!.textContent).toBe("Global");
});

it("Jira: a daemon without Jira per Project (no jiraTokens) shows no Jira group", async () => {
  await setup();
  expect(q("project-settings-jira")).toBeNull();
});

it("Jira: URL, ticket filter and template are overrides with the global value as placeholder; the Cloud email shows for a Cloud URL", async () => {
  const { patches } = await setup({ tokens: [GLOBAL_ORIGIN] });
  expect(q<HTMLInputElement>("project-jira-url-input")!.placeholder).toBe(`Global (${GLOBAL_ORIGIN})`);
  expect(q<HTMLInputElement>("project-jira-email-input")!.placeholder).toBe("Global (ann@example.com)");
  expect(q<HTMLInputElement>("project-jira-template-input")!.placeholder).toBe("Global ({type}/{key})");
  typeInto(q<HTMLInputElement>("project-jira-jql-input")!, "project = PRJ");
  await enter("project-jira-jql-input");
  typeInto(q<HTMLInputElement>("project-jira-url-input")!, "https://jira.example.com");
  await enter("project-jira-url-input");
  expect(patches().at(-1)).toEqual({ local: { "/p": { jira: { jql: "project = PRJ", url: "https://jira.example.com" } } } });
  expect(q("project-jira-url-status")!.textContent).toBe("Project");
  // A non-Cloud URL needs no email.
  expect(q("project-jira-email")).toBeNull();
  await click(q("project-jira-url-reset"));
  expect(patches().at(-1)).toEqual({ local: { "/p": { jira: { jql: "project = PRJ" } } } });
  expect(q("project-jira-email")).not.toBeNull();
});

it("Jira: without its own URL the Project uses the global token and cannot change it", async () => {
  const { requests } = await setup({ tokens: [GLOBAL_ORIGIN] });
  expect(q("project-jira-token-global")).not.toBeNull();
  expect(q("project-jira-token")).toBeNull();
  expect(requests("jira.token")).toEqual([]);
});

it("Jira: the token of a Project's own URL is saved, tested and cleared for that Project, never as the global one", async () => {
  const { requests } = await setup({ overrides: { local: { "/p": { jira: { url: "https://jira.example.com" } } } }, tokens: [GLOBAL_ORIGIN] });
  expect(q("project-jira-token-status")!.textContent).toBe("No token for https://jira.example.com");
  expect(q<HTMLButtonElement>("project-jira-test")!.disabled).toBe(true);
  typeInto(q<HTMLInputElement>("project-jira-token")!, "  tok-123 ");
  await click(q("project-jira-token-save"));
  expect(requests("jira.token")).toEqual([{ type: "jira.token", token: "tok-123", project: { side: "local", cwd: "/p" } }]);
  expect(q("project-jira-token-status")!.textContent).toBe("Token saved for https://jira.example.com");
  expect(document.body.innerHTML).not.toContain("tok-123");
  await click(q("project-jira-test"));
  expect(requests("jira.test")).toEqual([{ type: "jira.test", project: { side: "local", cwd: "/p" } }]);
  expect(q("project-jira-test-result")!.textContent).toBe("Connected as Dana Center");
  await click(q("project-jira-token-clear"));
  expect(requests("jira.token").at(-1)).toEqual({ type: "jira.token", token: null, project: { side: "local", cwd: "/p" } });
  expect(q("project-jira-token-status")!.textContent).toBe("No token for https://jira.example.com");
});

it("Jira: a Project on a Side sends its Side id; a token shared with the global settings or other Projects says so", async () => {
  const overrides = { "ssh:box": { "/p": { jira: { url: "https://jira.example.com/a" } } }, local: { "/x": { jira: { url: "https://jira.example.com/b" } } }, "wsl:U": { "/y": { jira: { url: GLOBAL_ORIGIN } }, "/z": { jira: { url: "https://other.example.com" } } } };
  const { requests } = await setup({ side: "ssh:box", overrides, tokens: [] });
  expect(q("project-jira-token-shared")!.textContent).toContain("1 other project.");
  typeInto(q<HTMLInputElement>("project-jira-token")!, "tok");
  await click(q("project-jira-token-save"));
  expect(requests("jira.token")[0]).toMatchObject({ project: { side: "ssh:box", cwd: "/p" } });
  await setup({ side: "ssh:box", overrides: { ...overrides, "ssh:box": { "/p": { jira: { url: GLOBAL_ORIGIN } } } }, tokens: [] });
  expect(q("project-jira-token-shared")!.textContent).toContain("global");
});

it("Jira: a refused token shows under the token", async () => {
  await setup({ overrides: { local: { "/p": { jira: { url: "https://jira.example.com" } } } }, tokens: [], refuse: "The token must be 1 to 2000 printable characters without spaces" });
  typeInto(q<HTMLInputElement>("project-jira-token")!, "tok");
  await click(q("project-jira-token-save"));
  expect(q("project-jira-token-error")!.textContent).toContain("printable");
});

it("Jira: the refused URL stays in the input and the message names the field", async () => {
  await setup({ tokens: [], refuse: "Jira URL must be an https address (http only for localhost or 127.0.0.1)" });
  typeInto(q<HTMLInputElement>("project-jira-url-input")!, "http://jira.example.com");
  await enter("project-jira-url-input");
  expect(q("project-jira-url-error")!.textContent).toContain("Jira URL must be an https address");
  expect(q<HTMLInputElement>("project-jira-url-input")!.value).toBe("http://jira.example.com");
});

it("Jira: a refused URL does not stay in the input once another field's save took the message away", async () => {
  await setup({ tokens: [], refuse: "Jira URL must be an https address", refuseWhen: "http://jira.example.com" });
  typeInto(q<HTMLInputElement>("project-jira-url-input")!, "http://jira.example.com");
  await enter("project-jira-url-input");
  expect(q("project-jira-url-error")).not.toBeNull();
  await choose("project-history", "off");
  expect(q("project-jira-url-error")).toBeNull();
  expect(q<HTMLInputElement>("project-jira-url-input")!.value).toBe("");
});

it("Jira: clearing a token that others use asks first and names who loses it", async () => {
  const overrides = { local: { "/p": { jira: { url: "https://jira.example.com" } }, "/x": { jira: { url: "https://jira.example.com" } } } };
  const { requests } = await setup({ overrides, tokens: ["https://jira.example.com"] });
  await click(q("project-jira-token-clear"));
  expect(requests("jira.token")).toEqual([]);
  expect(document.querySelector('[data-testid="project-jira-clear-dialog"]')!.textContent).toContain("1 other project");
  await click(document.querySelector('[data-testid="project-jira-clear-cancel"]'));
  expect(requests("jira.token")).toEqual([]);
  await click(q("project-jira-token-clear"));
  await click(document.querySelector('[data-testid="project-jira-clear-confirm"]'));
  expect(requests("jira.token")).toEqual([{ type: "jira.token", token: null, project: { side: "local", cwd: "/p" } }]);
});

it("Jira: the spinner is only on the button that runs (Test connection while testing, not while Save runs)", async () => {
  const overrides = { local: { "/p": { jira: { url: "https://jira.example.com" } } } };
  const spinner = () => q("project-jira-test")!.querySelector("svg.animate-spin");
  const saving = await setup({ overrides, tokens: [], hold: "jira.token" });
  typeInto(q<HTMLInputElement>("project-jira-token")!, "tok");
  await click(q("project-jira-token-save"));
  expect(spinner()).toBeNull();
  await saving.release();
  const testing = await setup({ overrides, tokens: ["https://jira.example.com"], hold: "jira.test" });
  await click(q("project-jira-test"));
  expect(spinner()).not.toBeNull();
  await testing.release();
  expect(spinner()).toBeNull();
});

const blurAfter = async (el: HTMLTextAreaElement | HTMLInputElement, v: string) => {
  typeInto(el, v);
  el.dispatchEvent(new FocusEvent("blur"));
  flushSync();
  await settle();
};

it("the commit message instruction row saves this project's key in the map and keeps the other projects' keys; blank removes only its key", async () => {
  const { sets } = await setup();
  const ta = q<HTMLTextAreaElement>("project-commit-instruction-input")!;
  expect(ta.placeholder).toBe("Global rule");
  await blurAfter(ta, "  Use Vietnamese.  ");
  expect(sets().at(-1)).toEqual({ git: { commitMessageInstructions: { "/other": "Other rule", "/p": "Use Vietnamese." } } });
  expect(q<HTMLTextAreaElement>("project-commit-instruction-input")!.value).toBe("Use Vietnamese.");
  await blurAfter(q<HTMLTextAreaElement>("project-commit-instruction-input")!, "   ");
  expect(sets().at(-1)).toEqual({ git: { commitMessageInstructions: { "/other": "Other rule" } } });
});

it("the Label row opens the name and icon dialog, saves into labels.projects with the other keys kept, and Reset removes only this key", async () => {
  const { sets } = await setup();
  expect(q("project-label-name")!.textContent).toBe("proj");
  await click(q("project-label-edit"));
  typeInto(document.querySelector<HTMLInputElement>('[data-testid="label-name"]')!, "  Shop  ");
  await click(document.querySelector<HTMLElement>('[data-testid="label-save"]'));
  expect(sets().at(-1)).toEqual({ labels: { projects: { "/other": { name: "Other" }, "/p": { name: "Shop" } } } });
  expect(document.querySelector('[data-testid="label-dialog"]')).toBeNull();
  expect(q("project-label-name")!.textContent).toBe("Shop");
  await click(q("project-label-edit"));
  await click(document.querySelector<HTMLElement>('[data-testid="label-reset"]'));
  expect(sets().at(-1)).toEqual({ labels: { projects: { "/other": { name: "Other" } } } });
});

it("a refused label stays in the label dialog with the daemon's message", async () => {
  await setup({ refuse: "Label name too long", refuseWhen: "labels" });
  await click(q("project-label-edit"));
  typeInto(document.querySelector<HTMLInputElement>('[data-testid="label-name"]')!, "x");
  await click(document.querySelector<HTMLElement>('[data-testid="label-save"]'));
  expect(document.querySelector('[data-testid="label-error"]')!.textContent).toBe("Label name too long");
});

it("a refused commit message instruction shows under the row; the label dialog returns focus to its button", async () => {
  await setup({ refuse: "Instruction too long", refuseWhen: "commitMessageInstructions" });
  await blurAfter(q<HTMLTextAreaElement>("project-commit-instruction-input")!, "x");
  expect(q("project-commit-instruction-error")!.textContent).toBe("Instruction too long");
  const edit = q("project-label-edit")!;
  await click(edit);
  await click(document.querySelector<HTMLElement>('[data-testid="label-cancel"]'));
  await settle();
  expect(document.activeElement).toBe(edit);
});

it("a Codex Project's account row lists its saved Codex accounts and saves the shared account override", async () => {
  const { q, patches } = await setup({ defaultCli: "codex", cliCapabilities: { claude: TEST_CAPABILITIES, codex: TEST_CAPABILITIES } });
  expect(q("project-account")).not.toBeNull();
  expect(q("project-account-select")!.textContent).toContain("Default (Codex login)");
  await choose("project-account", "c1");
  expect(patches()).toEqual([{ local: { "/p": { account: "c1" } } }]);
  expect(q("project-account-select")!.textContent).toContain("Codex Work");
});

it("a Project whose CLI lacks account switching and commit message generation hides those rows with the reason (GH-54)", async () => {
  await setup({ defaultCli: "codex", cliCapabilities: TEST_CLI_CAPABILITIES });
  expect(q("project-account")).toBeNull();
  expect(q("project-account-gap")!.textContent).toContain("accountSwitch is not supported by this CLI");
  expect(q("project-commit-model")).toBeNull();
  expect(q("project-commit-gap")!.textContent).toContain("commitMessage is not supported by this CLI");
  // The CLI row and the other rows stay: only the Claude-only controls are gated.
  expect(q("project-cli")).not.toBeNull();
  expect(q("project-history")).not.toBeNull();
});

it("a Project that overrides its CLI to one with every capability keeps the Claude-only rows (GH-54)", async () => {
  await setup({ defaultCli: "codex", overrides: { local: { "/p": { cli: "claude" } } }, cliCapabilities: TEST_CLI_CAPABILITIES });
  expect(q("project-account")).not.toBeNull();
  expect(q("project-commit-model")).not.toBeNull();
  expect(q("project-account-gap")).toBeNull();
  expect(q("project-commit-gap")).toBeNull();
});

it("an external provider replaces the account row with a notice", async () => {
  const { q } = await setup({ externalProvider: { claude: true, codex: false } });
  expect(q("project-account")).toBeNull();
  expect(q("project-account-external-provider")).not.toBeNull();
  expect(q("project-cli-select")).not.toBeNull();
});
