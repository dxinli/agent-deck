// @module-tag user-visible
import { flushSync } from "svelte";
import type { FsGrepResult, FsReplaceResult, MachineInfoResult, ReplaceFile } from "@agent-deck/protocol";
import { translate } from "@web/i18n.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { q, render } from "@/git/dialogs-test-utils.svelte";
import MachineFsSearch from "./machine-fs-search.svelte";
import type { Client } from "./machine-fs.types";

type Req = { type: string; side?: string; [k: string]: unknown };
type View = ReturnType<typeof render>;

let view: View | undefined;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  view?.unmount();
  view = undefined;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

const en = (key: Parameters<typeof translate>[1], vars?: Parameters<typeof translate>[2]) => translate("en", key, vars);

const DEBOUNCE = 250;

const localInfo: MachineInfoResult = {
  side: "local",
  platform: "linux",
  home: "/home/tester",
  roots: ["/home/tester"],
  wholeMachine: true,
  homeUsable: true,
  terminalUsable: true,
  syntheticRoots: false,
};

const remoteInfo: MachineInfoResult = {
  side: "ssh:box",
  platform: "linux",
  home: "/home/box",
  roots: ["/srv"],
  wholeMachine: false,
  homeUsable: false,
  terminalUsable: false,
  syntheticRoots: false,
};

const GREP: FsGrepResult = {
  files: [
    {
      path: "src/a.ts",
      lines: [
        { n: 1, text: "before" },
        { n: 2, text: "a needle here", ranges: [[2, 8]] },
        { n: 9, text: "needle again", ranges: [[0, 6]] },
      ],
    },
    { path: "b.md", lines: [{ n: 4, text: "needle", ranges: [[0, 6]] }] },
  ],
  matches: 3,
  ms: 2,
  includeIgnored: false,
  git: false,
};

/** Dry-run rows per file: the daemon echoes the selected files with their mtime and size. */
const DRY_FILES: Record<string, ReplaceFile> = {
  "src/a.ts": {
    path: "src/a.ts",
    mtime: 11,
    size: 22,
    lines: [
      { n: 2, after: "a pin here", ranges: [[2, 5]] },
      { n: 9, none: true },
    ],
  },
  "b.md": { path: "b.md", mtime: 33, size: 44, lines: [{ n: 4, after: "pin", ranges: [[0, 3]] }] },
};

const dryResult = (m: Req): FsReplaceResult => ({
  files: (m.files as { path: string }[]).map((f) => DRY_FILES[f.path]!),
  changedFiles: 0,
  changedLines: 0,
});

const APPLIED: FsReplaceResult = { files: [], changedFiles: 2, changedLines: 3, undoId: "u1" };

const UNDONE: FsReplaceResult = { files: [], changedFiles: 2, changedLines: 3 };

const NO_UNDO: FsReplaceResult = { files: [], changedFiles: 1, changedLines: 1 };

/** Let microtasks and Svelte effects run, optionally firing timers up to `ms`. */
async function tick(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
  await Promise.resolve();
  await Promise.resolve();
  flushSync();
}

type OpenOpts = {
  cwd?: string;
  side?: string;
  info?: MachineInfoResult;
  isUnsaved?: (rel: string) => boolean;
  /** Override an answer; return undefined to fall back to the default daemon. */
  handle?: (m: Req) => unknown;
};

async function openSearch(o: OpenOpts = {}) {
  const calls: Req[] = [];
  const request = vi.fn(async (m: Req) => {
    calls.push(m);
    const handled = await o.handle?.(m);
    if (handled !== undefined) return handled;
    if (m.type === "machine.grep") return GREP;
    if (m.type === "machine.replace") return m.dryRun ? dryResult(m) : APPLIED;
    if (m.type === "machine.replaceUndo") return UNDONE;
    throw new Error(`unexpected request: ${m.type}`);
  });
  const onOpen = vi.fn();
  const onClose = vi.fn();
  const onApplied = vi.fn();
  view = render(MachineFsSearch, {
    client: { request } as unknown as Client,
    side: o.side ?? "local",
    info: o.info ?? localInfo,
    cwd: o.cwd ?? "/home/tester/proj",
    onOpen,
    onClose,
    onApplied,
    isUnsaved: o.isUnsaved,
  });
  await tick();
  return { calls, request, onOpen, onClose, onApplied };
}

const input = (id: string) => q<HTMLInputElement>(id)!;

async function type(id: string, value: string) {
  const el = input(id);
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  await tick();
}

async function clickEl(el: Element) {
  (el as HTMLElement).click();
  await tick();
}

/** Types the query and lets the debounce settle. */
async function search(query: string) {
  await type("machine-fs-search-input", query);
  await tick(DEBOUNCE);
}

const grepsOf = (calls: Req[]) => calls.filter((m) => m.type === "machine.grep");
const replacesOf = (calls: Req[]) => calls.filter((m) => m.type === "machine.replace");
const matchRows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="machine-fs-search-match"]')];

it("1. Debounces machine.grep on the explicit Side and cwd, renders match rows, and opens a match at the absolute path and line", async () => {
  const { calls, onOpen } = await openSearch({ side: "ssh:box", info: remoteInfo, cwd: "/srv/app" });

  // Typing several characters quickly sends nothing until the debounce elapses; then one grep with the explicit Side and cwd.
  await type("machine-fs-search-input", "n");
  await type("machine-fs-search-input", "needle");
  await tick(100);
  expect(grepsOf(calls)).toEqual([]);
  await tick(DEBOUNCE - 100);
  expect(grepsOf(calls)).toEqual([{ type: "machine.grep", side: "ssh:box", cwd: "/srv/app", query: "needle", regex: false }]);

  // Results render with grouped file rows, line numbers, matches marked and context lines kept.
  expect(matchRows().map((m) => `${m.dataset.path}:${m.dataset.line}`)).toEqual(["src/a.ts:2", "src/a.ts:9", "b.md:4"]);
  expect([...document.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["needle", "needle", "needle"]);
  const results = q("machine-fs-search-results")!;
  expect(results.textContent).toContain("before");
  expect(results.textContent).toContain("src/a.ts");
  expect(document.querySelector('[role="status"]')!.textContent).toContain("3 matches in 2 files");

  // A match opens the file at the cwd-joined absolute path and its line.
  await clickEl(matchRows()[1]!);
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(onOpen).toHaveBeenCalledWith("/srv/app/src/a.ts", 9);

  // A new query cancels the old timer: only the latest query is grepped.
  await type("machine-fs-search-input", "other");
  await tick(100);
  expect(grepsOf(calls)).toHaveLength(1);
  await type("machine-fs-search-input", "other2");
  await tick(DEBOUNCE);
  expect(grepsOf(calls).map((m) => m.query)).toEqual(["needle", "other2"]);
});

it("2. Replace preview: confirm stays unavailable until the dry run is ready, then applies with the preview's mtime and size", async () => {
  let releaseDry: (() => void) | undefined;
  const dryGate = new Promise<void>((resolve) => (releaseDry = resolve));
  let releaseApply: (() => void) | undefined;
  const applyGate = new Promise<void>((resolve) => (releaseApply = resolve));
  const { calls, onApplied } = await openSearch({
    handle: (m) => {
      if (m.type === "machine.replace" && m.dryRun) return dryGate.then(() => dryResult(m));
      if (m.type === "machine.replace" && !m.dryRun) return applyGate.then(() => APPLIED);
      return undefined;
    },
  });

  await search("needle");
  await type("machine-fs-replace-input", "pin");

  // Nothing is previewed or applied before the user asks for a preview.
  expect(q("machine-fs-replace-preview")).toBeNull();
  expect(q("machine-fs-replace-confirm")).toBeNull();
  expect(replacesOf(calls)).toEqual([]);

  await clickEl(q("machine-fs-preview-replace")!);

  // While the dry run is in flight its request is on the wire, but no preview or confirm exists yet.
  expect(replacesOf(calls)).toEqual([
    {
      type: "machine.replace",
      side: "local",
      cwd: "/home/tester/proj",
      query: "needle",
      replace: "pin",
      regex: false,
      dryRun: true,
      files: [
        { path: "src/a.ts", lines: [2, 9] },
        { path: "b.md", lines: [4] },
      ],
    },
  ]);
  expect(q("machine-fs-replace-preview")).toBeNull();
  expect(q("machine-fs-replace-confirm")).toBeNull();
  expect(q<HTMLButtonElement>("machine-fs-preview-replace")!.disabled).toBe(true);

  releaseDry?.();
  await tick();

  // The preview shows per-file before/after rows and the counts; confirm is enabled only now.
  const preview = q("machine-fs-replace-preview")!;
  expect(preview).not.toBeNull();
  expect(preview.textContent).toContain("Will replace 2 matches in 2 files");
  expect(preview.textContent).toContain("src/a.ts");
  expect(preview.textContent).toContain("b.md");
  expect(preview.textContent).toContain(en("app.filesystem.previewBefore"));
  expect(preview.textContent).toContain(en("app.filesystem.previewAfter"));
  expect(preview.textContent).toContain("a needle here");
  expect(preview.textContent).toContain("a pin here");
  expect(preview.textContent).toContain(en("app.find.replaceNone"));
  expect(q<HTMLButtonElement>("machine-fs-replace-confirm")!.disabled).toBe(false);

  await clickEl(q("machine-fs-replace-confirm")!);

  // Confirm sends dryRun:false with each file's preview mtime/size; it is disabled while applying.
  expect(replacesOf(calls).filter((m) => m.dryRun === false)).toEqual([
    {
      type: "machine.replace",
      side: "local",
      cwd: "/home/tester/proj",
      query: "needle",
      replace: "pin",
      regex: false,
      dryRun: false,
      files: [
        { path: "src/a.ts", lines: [2], mtime: 11, size: 22 },
        { path: "b.md", lines: [4], mtime: 33, size: 44 },
      ],
    },
  ]);
  expect(q<HTMLButtonElement>("machine-fs-replace-confirm")!.disabled).toBe(true);

  releaseApply?.();
  await tick();

  // The summary reports what was replaced and offers undo; the app is told to refresh.
  expect(q("machine-fs-replace-preview")).toBeNull();
  expect(q("machine-fs-replace-summary")!.textContent).toContain("Replaced 3 matches in 2 files.");
  expect(q("machine-fs-replace-undo")).not.toBeNull();
  expect(onApplied).toHaveBeenCalledTimes(1);
});

it("3. Undo: calls machine.replaceUndo with the explicit Side, cwd and id, and shows the undone summary", async () => {
  const { calls, onApplied } = await openSearch();

  await search("needle");
  await type("machine-fs-replace-input", "pin");
  await clickEl(q("machine-fs-preview-replace")!);
  await clickEl(q("machine-fs-replace-confirm")!);

  expect(q("machine-fs-replace-summary")!.textContent).toContain("Replaced 3 matches in 2 files.");
  await clickEl(q("machine-fs-replace-undo")!);

  expect(calls.filter((m) => m.type === "machine.replaceUndo")).toEqual([
    { type: "machine.replaceUndo", side: "local", cwd: "/home/tester/proj", id: "u1" },
  ]);
  const summary = q("machine-fs-replace-summary")!;
  expect(summary.textContent).toContain("Undid the replace in 2 files.");
  expect(q("machine-fs-replace-undo")).toBeNull();
  expect(onApplied).toHaveBeenCalledTimes(2);
});

it("3b. An apply without an undoId says the replace cannot be undone here", async () => {
  const { calls } = await openSearch({
    handle: (m) => (m.type === "machine.replace" && !m.dryRun ? NO_UNDO : undefined),
  });

  await search("needle");
  await type("machine-fs-replace-input", "pin");
  await clickEl(q("machine-fs-preview-replace")!);
  await clickEl(q("machine-fs-replace-confirm")!);

  expect(replacesOf(calls).filter((m) => m.dryRun === false)).toHaveLength(1);
  const summary = q("machine-fs-replace-summary")!;
  expect(summary.textContent).toContain("Replaced 1 match in 1 file.");
  expect(summary.textContent).toContain(en("app.find.cannotUndo"));
  expect(q("machine-fs-replace-undo")).toBeNull();
});

it("4. Unsaved editor drafts: the file is left out of the replace draft and a warning note is shown", async () => {
  const { calls } = await openSearch({ isUnsaved: (rel) => rel === "b.md" });

  await search("needle");
  const note = q("machine-fs-unsaved-note")!;
  expect(note).not.toBeNull();
  expect(note.getAttribute("role")).toBe("status");
  expect(note.textContent).toBe(`${en("app.find.skipped", { count: 1 })} (${en("app.find.skip.unsaved")})`);

  await type("machine-fs-replace-input", "pin");
  await clickEl(q("machine-fs-preview-replace")!);

  // The dry run never mentions the unsaved file, and neither does the preview or the apply.
  const dry = replacesOf(calls).find((m) => m.dryRun === true)!;
  expect(dry.files).toEqual([{ path: "src/a.ts", lines: [2, 9] }]);
  expect(q("machine-fs-replace-preview")!.textContent).not.toContain("b.md");

  await clickEl(q("machine-fs-replace-confirm")!);
  const apply = replacesOf(calls).find((m) => m.dryRun === false)!;
  expect(apply.files).toEqual([{ path: "src/a.ts", lines: [2], mtime: 11, size: 22 }]);
});

it("5a. A grep failure shows its localized error instead of results", async () => {
  const { calls } = await openSearch({
    handle: (m) => {
      if (m.type === "machine.grep") throw Object.assign(new Error("unterminated group"), { code: "bad_regex" });
      return undefined;
    },
  });

  await search("needle(");

  const error = q("machine-fs-search-error")!;
  expect(error).not.toBeNull();
  expect(error.getAttribute("role")).toBe("alert");
  expect(error.textContent).toBe(en("app.filesystem.err.bad_regex"));
  expect(q("machine-fs-search-results")!.textContent!.trim()).toBe("");
  expect(replacesOf(calls)).toEqual([]);
});

it("5b. A replace failure shows its localized error and reports no completion", async () => {
  const { calls, onApplied } = await openSearch({
    handle: (m) => {
      if (m.type === "machine.replace" && !m.dryRun) throw Object.assign(new Error("changed on disk"), { code: "conflict" });
      return undefined;
    },
  });

  await search("needle");
  await type("machine-fs-replace-input", "pin");
  await clickEl(q("machine-fs-preview-replace")!);
  await clickEl(q("machine-fs-replace-confirm")!);

  expect(replacesOf(calls).filter((m) => m.dryRun === false)).toHaveLength(1);
  const error = q("machine-fs-replace-error")!;
  expect(error).not.toBeNull();
  expect(error.getAttribute("role")).toBe("alert");
  expect(error.textContent).toBe(en("app.filesystem.err.conflict"));
  expect(q("machine-fs-replace-summary")).toBeNull();
  expect(onApplied).not.toHaveBeenCalled();
});

it("5c. Replace at / is refused by the model: no machine.replace is sent and the reason is shown", async () => {
  const { calls } = await openSearch({ cwd: "/", info: localInfo });

  await search("needle");
  await type("machine-fs-replace-input", "pin");
  await clickEl(q("machine-fs-preview-replace")!);

  expect(replacesOf(calls)).toEqual([]);
  expect(q("machine-fs-replace-preview")).toBeNull();
  expect(q("machine-fs-replace-confirm")).toBeNull();
  expect(q("machine-fs-replace-error")!.textContent).toBe(en("app.filesystem.searchDisabledRoot"));
});

it("5d. Replace in a read-only folder is refused by the model: no machine.replace is sent and the reason is shown", async () => {
  const { calls } = await openSearch({ cwd: "/proc", info: localInfo });

  await search("needle");
  await type("machine-fs-replace-input", "pin");
  await clickEl(q("machine-fs-preview-replace")!);

  expect(replacesOf(calls)).toEqual([]);
  expect(q("machine-fs-replace-preview")).toBeNull();
  expect(q("machine-fs-replace-confirm")).toBeNull();
  expect(q("machine-fs-replace-error")!.textContent).toBe(en("app.filesystem.searchDisabledReadOnly"));
});

it("6. Editing the draft while a preview is in flight cancels the model preview; the stale reply is ignored and buttons follow repl.phase", { tags: ["regression"] }, async () => {
  let releaseDry: (() => void) | undefined;
  const dryGate = new Promise<void>((resolve) => (releaseDry = resolve));
  const { calls } = await openSearch({
    handle: (m) => (m.type === "machine.replace" && m.dryRun ? dryGate.then(() => dryResult(m)) : undefined),
  });

  await search("needle");
  await type("machine-fs-replace-input", "pin");
  await clickEl(q("machine-fs-preview-replace")!);

  // Previewing phase: the button is disabled and there is no error.
  expect(replacesOf(calls)).toHaveLength(1);
  expect(q<HTMLButtonElement>("machine-fs-preview-replace")!.disabled).toBe(true);
  expect(q("machine-fs-replace-error")).toBeNull();

  // An explicit draft edit during previewing returns the model to editing; the disabled state follows
  // repl.phase rather than a leftover parallel busy flag.
  await type("machine-fs-replace-input", "pong");
  expect(q<HTMLButtonElement>("machine-fs-preview-replace")!.disabled).toBe(false);
  expect(q("machine-fs-replace-error")).toBeNull();

  // The stale dry-run completion is ignored by the model's key check.
  releaseDry?.();
  await tick();
  expect(q("machine-fs-replace-preview")).toBeNull();
  expect(q("machine-fs-replace-confirm")).toBeNull();
  expect(q("machine-fs-replace-error")).toBeNull();
  expect(q<HTMLButtonElement>("machine-fs-preview-replace")!.disabled).toBe(false);
});

it("6b. A stale preview failure does not show an error after the draft changed", { tags: ["regression"] }, async () => {
  let rejectDry: ((e: unknown) => void) | undefined;
  const dryGate = new Promise<never>((_, reject) => (rejectDry = reject));
  await openSearch({
    handle: (m) => (m.type === "machine.replace" && m.dryRun ? dryGate : undefined),
  });

  await search("needle");
  await type("machine-fs-replace-input", "pin");
  await clickEl(q("machine-fs-preview-replace")!);
  await type("machine-fs-replace-input", "pong");
  rejectDry?.(Object.assign(new Error("changed on disk"), { code: "conflict" }));
  await tick();

  expect(q("machine-fs-replace-error")).toBeNull();
  expect(q("machine-fs-replace-preview")).toBeNull();
  expect(q<HTMLButtonElement>("machine-fs-preview-replace")!.disabled).toBe(false);
});

it("6c. Editing the draft while an apply is in flight leaves the applying phase in control of the buttons", { tags: ["regression"] }, async () => {
  let releaseApply: (() => void) | undefined;
  const applyGate = new Promise<void>((resolve) => (releaseApply = resolve));
  const { calls, onApplied } = await openSearch({
    handle: (m) => (m.type === "machine.replace" && !m.dryRun ? applyGate.then(() => APPLIED) : undefined),
  });

  await search("needle");
  await type("machine-fs-replace-input", "pin");
  await clickEl(q("machine-fs-preview-replace")!);
  await clickEl(q("machine-fs-replace-confirm")!);

  const cancel = [...q("machine-fs-replace-preview")!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.trim() === en("sidebar.cancel"))!;
  expect(q<HTMLButtonElement>("machine-fs-replace-confirm")!.disabled).toBe(true);
  expect(q<HTMLButtonElement>("machine-fs-preview-replace")!.disabled).toBe(true);
  expect(cancel.disabled).toBe(true);

  // Editing the replacement during applying does not disturb the model's applying phase; disabled states stay
  // derived from the model phase.
  await type("machine-fs-replace-input", "pong");
  expect(q<HTMLButtonElement>("machine-fs-replace-confirm")!.disabled).toBe(true);
  expect(q<HTMLButtonElement>("machine-fs-preview-replace")!.disabled).toBe(true);
  expect(q("machine-fs-replace-error")).toBeNull();

  releaseApply?.();
  await tick();
  expect(onApplied).toHaveBeenCalledTimes(1);
  expect(q("machine-fs-replace-error")).toBeNull();
  expect(replacesOf(calls).filter((m) => m.dryRun === false)).toHaveLength(1);
});
