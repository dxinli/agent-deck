// @module-tag user-visible
import { afterEach, expect, it, vi } from "vitest";
import type { connect } from "@web/client.ts";
import { askCommitBox } from "@web/commit-ask.ts";
import { setCommitGenerator } from "@web/commit-generator.ts";
import { forgetRemoteOps, remoteOpOf } from "@web/git-remote-ops.ts";
import CommitBox from "./commit-box.svelte";
import { click, q, render, settle, typeInto } from "./dialogs-test-utils.svelte";

let view: ReturnType<typeof render> | undefined;
afterEach(() => {
  view?.unmount();
  forgetRemoteOps();
  setCommitGenerator({ git: { commitMessageModel: "haiku", commitMessageFormat: "off" }, projects: { overrides: {} } } as never);
});

const rows = [
  { path: "/p/a.txt", rel: "a.txt" },
  { path: "/p/n2.txt", rel: "n2.txt", oldPath: "n1.txt" },
  { path: "/p/lib", rel: "lib" },
];
const button = (id: string) => q<HTMLButtonElement>(id)!;
const area = () => q<HTMLTextAreaElement>("commit-message")!;
const defer = () => {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};

async function setup(opts: { checked?: string[]; base?: string; reply?: unknown; reject?: Error; generate?: (m: Record<string, unknown>) => Promise<unknown>; generateGap?: string; side?: string } = {}) {
  const sent: Record<string, unknown>[] = [];
  const client = {
    request: vi.fn((m: Record<string, unknown>) => {
      sent.push(m);
      if (m.type === "git.commitMessage" && opts.generate) return opts.generate(m);
      if (m.type === "git.commitMessageCancel") return Promise.resolve({});
      if (m.type === "git.commit") return Promise.resolve({ commit: { message: "old subject\n\nold body\n" } });
      if (opts.reject) return Promise.reject(opts.reject);
      return Promise.resolve(opts.reply ?? { committed: { hash: "abcdef1234567", output: "ok", refs: "s1" } });
    }),
  } as unknown as ReturnType<typeof connect>;
  const onChecked = vi.fn();
  const onCommitted = vi.fn();
  view?.unmount();
  view = render(CommitBox, { client, cwd: "/p", rows, checked: new Set(opts.checked ?? []), onChecked, project: "/proj", base: opts.base ?? "b".repeat(40), onCommitted, ...(opts.side && { side: opts.side }), ...(opts.generateGap !== undefined && { generateGap: opts.generateGap }) });
  await settle();
  return { sent, onChecked, onCommitted, check: async (paths: string[]) => ((view!.props as { checked: Set<string> }).checked = new Set(paths), await settle()) };
}

it("Commit stays disabled without checked files; an empty message can be generated at commit unless the CLI cannot", async () => {
  const m = await setup({ checked: ["/p/a.txt"] });
  expect(button("commit-button").disabled).toBe(false);
  await typeInto(area(), "msg");
  expect(button("commit-button").disabled).toBe(false);
  expect(button("commit-and-push").disabled).toBe(false);
  await m.check([]);
  expect(button("commit-button").disabled).toBe(true);
  await setup({ checked: ["/p/a.txt"], generateGap: "Codex CLI has no commit message generation integration" });
  expect(button("commit-button").disabled).toBe(true);
});

it("check-all selects every row and clears when all are checked; the count reads n of m", async () => {
  const m = await setup({ checked: ["/p/a.txt"] });
  expect(q("commit-count")!.textContent).toBe("1 of 3");
  await click(q("commit-check-all"));
  expect([...(m.onChecked.mock.calls[0]![0] as Set<string>)]).toEqual(rows.map((r) => r.path));
  await m.check(rows.map((r) => r.path));
  await click(q("commit-check-all"));
  expect((m.onChecked.mock.calls[1]![0] as Set<string>).size).toBe(0);
});

it("Commit sends the checked paths (a rename: both sides) and the message, then clears the box and reports", async () => {
  const m = await setup({ checked: ["/p/a.txt", "/p/n2.txt"] });
  await typeInto(area(), "fix it");
  await click(q("commit-button"));
  expect(m.sent).toEqual([{ type: "git.commitFiles", cwd: "/p", project: "/proj", paths: ["a.txt", "n2.txt", "n1.txt"], message: "fix it" }]);
  expect(remoteOpOf("/p").result).toEqual({ ok: true, text: "Committed abcdef1", output: "ok" });
  expect(area().value).toBe("");
  expect((m.onChecked.mock.calls.at(-1)![0] as Set<string>).size).toBe(0);
  expect(m.onCommitted).toHaveBeenCalledTimes(1);
});

it("Commit with an empty message generates it first and commits the generated message", async () => {
  const m = await setup({ checked: ["/p/a.txt"], generate: async () => ({ message: "feat: generated" }) });
  await click(q("commit-button"));
  await new Promise((r) => setTimeout(r, 0));
  await settle();
  expect(m.sent.filter((x) => x.type === "git.commitMessage")).toHaveLength(1);
  expect(m.sent.at(-1)).toMatchObject({ type: "git.commitFiles", project: "/proj", paths: ["a.txt"], message: "feat: generated" });
  expect(area().value).toBe("");
});

it("the Conventional Commits hook blocks an invalid message before sending and keeps it for editing", async () => {
  setCommitGenerator({ git: { commitMessageModel: "haiku", commitMessageFormat: "conventional" }, projects: { overrides: {} } } as never);
  const m = await setup({ checked: ["/p/a.txt"] });
  await typeInto(area(), "fix bug");
  await click(q("commit-button"));
  expect(m.sent.some((x) => x.type === "git.commitFiles")).toBe(false);
  expect(q("commit-generate-error")!.textContent).toContain("Conventional Commits");
  expect(area().value).toBe("fix bug");
  await typeInto(area(), "fix(ui): repair login");
  await click(q("commit-button"));
  expect(m.sent.at(-1)).toMatchObject({ type: "git.commitFiles", project: "/proj", message: "fix(ui): repair login" });
});

it("an invalid generated message is not committed and stays in the box with the error", async () => {
  setCommitGenerator({ git: { commitMessageModel: "haiku", commitMessageFormat: "conventional" }, projects: { overrides: {} } } as never);
  const m = await setup({ checked: ["/p/a.txt"], generate: async () => ({ message: "bad message" }) });
  await click(q("commit-button"));
  await new Promise((r) => setTimeout(r, 0));
  await settle();
  expect(m.sent.some((x) => x.type === "git.commitFiles")).toBe(false);
  expect(area().value).toBe("bad message");
  expect(q("commit-generate-error")!.textContent).toContain("Conventional Commits");
});

it("a rejected commit shows the hook's output and keeps the message and the checked files", async () => {
  const m = await setup({ checked: ["/p/a.txt"], reject: new Error("hook says no") });
  await typeInto(area(), "blocked");
  await click(q("commit-button"));
  expect(remoteOpOf("/p").result).toEqual({ ok: false, text: "hook says no" });
  expect(area().value).toBe("blocked");
  expect(m.onChecked).not.toHaveBeenCalled();
  expect(m.onCommitted).not.toHaveBeenCalled();
});

it("Amend loads HEAD's message, keeps what was typed and restores it on uncheck; amend is sent", async () => {
  const m = await setup({ checked: ["/p/a.txt"] });
  await typeInto(area(), "typed");
  await click(q("commit-amend"));
  expect(m.sent[0]).toMatchObject({ type: "git.commit", hash: "b".repeat(40) });
  expect(area().value).toBe("old subject\n\nold body");
  await click(q("commit-amend"));
  expect(area().value).toBe("typed");
  await click(q("commit-amend"));
  await click(q("commit-button"));
  expect(m.sent.at(-1)).toMatchObject({ type: "git.commitFiles", amend: true, message: "old subject\n\nold body" });
});

it("Commit and Push opens the push dialog with the command; without a remote the result line says so", async () => {
  const info = { ref: "refs/heads/main", local: "a".repeat(40), remote: "origin", push: ["push", "origin", "refs/heads/main:refs/heads/main"] };
  await setup({ checked: ["/p/a.txt"], reply: { committed: { hash: "abcdef1234567", output: "", refs: null, push: info } } });
  await typeInto(area(), "go");
  await click(q("commit-and-push"));
  expect(q("git-push-dialog")).toBeTruthy();
  expect(q("git-command")!.textContent).toContain("push origin refs/heads/main:refs/heads/main");
  forgetRemoteOps();
  await setup({ checked: ["/p/a.txt"], reply: { committed: { hash: "abcdef1234567", output: "", refs: null, push: { ref: "refs/heads/main", local: "a".repeat(40), why: { push: "No remote" } } } } });
  await typeInto(area(), "go");
  await click(q("commit-and-push"));
  expect(q("git-push-dialog")).toBeNull();
  expect(remoteOpOf("/p").result?.text).toBe("Committed abcdef1. No remote");
});

it("while generating the box is read-only and the button is Stop; Stop sends a cancel, keeps the typed text and ignores the late reply", async () => {
  const d = defer();
  const m = await setup({ checked: ["/p/a.txt"], generate: () => d.promise });
  await typeInto(area(), "draft text");
  await click(q("commit-generate"));
  expect(area().readOnly).toBe(true);
  expect(area().getAttribute("aria-busy")).toBe("true");
  expect(button("commit-generate").getAttribute("aria-label")).toBe("Stop generating");
  expect(button("commit-button").disabled).toBe(true);
  await click(q("commit-generate"));
  expect(m.sent.filter((x) => x.type === "git.commitMessageCancel")).toEqual([{ type: "git.commitMessageCancel", cwd: "/p" }]);
  expect(area().readOnly).toBe(false);
  d.resolve({ message: "late" });
  await settle();
  expect(area().value).toBe("draft text");
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

it("Generate fills the message from the reply; Mod+Enter commits, Alt+M toggles Amend", async () => {
  const m = await setup({ checked: ["/p/a.txt", "/p/n2.txt"], generate: async () => ({ message: "feat: add a\n\nbody" }) });
  await click(q("commit-generate"));
  expect(m.sent.find((x) => x.type === "git.commitMessage")).toEqual({ type: "git.commitMessage", cwd: "/p", paths: ["a.txt", "n2.txt", "n1.txt"], project: "/proj" });
  expect(area().value).toBe("feat: add a\n\nbody");
  const key = async (init: KeyboardEventInit) => (area().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })), await settle());
  await key({ key: "µ", code: "KeyM", altKey: true });
  expect(q<HTMLInputElement>("commit-amend")!.checked).toBe(true);
  await typeInto(area(), "msg");
  await key({ key: "Enter", ctrlKey: true });
  expect(m.sent.at(-1)).toMatchObject({ type: "git.commitFiles", message: "msg", amend: true });
  expect(m.sent.at(-1)).not.toHaveProperty("push");
});

it("a CLI without commit message generation keeps the Generate button disabled with the reason, and sends no request (GH-54)", async () => {
  const m = await setup({ checked: ["/p/a.txt"], generateGap: "Codex CLI has no commit message generation integration" });
  const btn = button("commit-generate");
  expect(btn.disabled).toBe(true);
  expect(btn.getAttribute("aria-disabled")).toBe("true");
  expect(btn.title).toBe("Codex CLI has no commit message generation integration");
  await click(btn);
  expect(m.sent.some((x) => x.type === "git.commitMessage")).toBe(false);
});

it("the app's Commit key focuses the message; Push opens the push dialog of HEAD's branch", async () => {
  const info = { ref: "refs/heads/main", local: "a".repeat(40), remote: "origin", push: ["push", "origin", "refs/heads/main:refs/heads/main"] };
  const m = await setup({ reply: { log: { commits: [], more: false, head: "refs/heads/main" }, branch: info } });
  askCommitBox("commit");
  await settle();
  expect(document.activeElement).toBe(area());
  askCommitBox("push");
  await settle();
  expect(m.sent.slice(-2)).toEqual([{ type: "git.log", cwd: "/p", limit: 1 }, { type: "git.branch", cwd: "/p", ref: "refs/heads/main" }]);
  expect(q("git-command")!.textContent).toContain("push origin refs/heads/main:refs/heads/main");
});

it("a Side commit sends git.commitFiles and git.commitMessage with its explicit Side", async () => {
  const m = await setup({ checked: ["/p/a.txt"], side: "wsl:Ubuntu", generate: async () => ({ message: "feat: side" }) });
  await click(q("commit-button"));
  await new Promise((r) => setTimeout(r, 0));
  await settle();
  expect(m.sent.filter((x) => x.type === "git.commitMessage").every((x) => x.side === "wsl:Ubuntu")).toBe(true);
  expect(m.sent.at(-1)).toMatchObject({ type: "git.commitFiles", cwd: "/p", paths: ["a.txt"], message: "feat: side", side: "wsl:Ubuntu" });
});
