// @module-tag user-visible
import { expect, it } from "vitest";
import { KEYS, SHORTCUTS, canon, defaultSpec, keyLabels, matchesKey } from "./shortcuts.ts";
import { bindingError } from "./keymap.ts";

const ev = (key: string, init: KeyboardEventInit = {}) => ({ key, code: "", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...init }) as KeyboardEvent;

it("mod is Ctrl off macOS and Cmd on macOS; other modifiers must match exactly", () => {
  expect(matchesKey("mod+k", ev("k", { ctrlKey: true }), false)).toBe(true);
  expect(matchesKey("mod+k", ev("k", { metaKey: true }), false)).toBe(false);
  expect(matchesKey("mod+k", ev("k", { metaKey: true }), true)).toBe(true);
  expect(matchesKey("mod+k", ev("k", { ctrlKey: true }), true)).toBe(false);
  expect(matchesKey("mod+k", ev("K", { ctrlKey: true, shiftKey: true }), false)).toBe(false);
  expect(matchesKey("mod+shift+p", ev("P", { ctrlKey: true, shiftKey: true }), false)).toBe(true);
  expect(matchesKey("mod+p", ev("p", { ctrlKey: true, altKey: true }), false)).toBe(false);
  // Explicit ctrl stays Ctrl on macOS (OpenCode input.focus is ctrl+l).
  expect(matchesKey("ctrl+l", ev("l", { ctrlKey: true }), true)).toBe(true);
});

it("with Alt, letters match by physical key (macOS Option turns Option+W into ∑)", () => {
  expect(matchesKey("mod+alt+w", ev("∑", { metaKey: true, altKey: true, code: "KeyW" }), true)).toBe(true);
  expect(matchesKey("mod+alt+arrowright", ev("ArrowRight", { ctrlKey: true, altKey: true }), false)).toBe(true);
});

it("Ctrl+P and Cmd+P are quick open, not Ctrl+Shift+P", () => {
  expect(matchesKey(KEYS["file.open"], ev("p", { ctrlKey: true }), false)).toBe(true);
  expect(matchesKey(KEYS["file.open"], ev("p", { metaKey: true }), true)).toBe(true);
  expect(matchesKey(KEYS["file.open"], ev("P", { ctrlKey: true, shiftKey: true }), false)).toBe(false);
  expect(matchesKey(KEYS["file.open"], ev("p"), false)).toBe(false);
});

it("Ctrl+Shift+F and Cmd+Shift+F are Find in files, not plain Ctrl+F", () => {
  expect(matchesKey(KEYS["find.files"], ev("F", { ctrlKey: true, shiftKey: true }), false)).toBe(true);
  expect(matchesKey(KEYS["find.files"], ev("F", { metaKey: true, shiftKey: true }), true)).toBe(true);
  expect(matchesKey(KEYS["find.files"], ev("f", { ctrlKey: true }), false)).toBe(false);
});

it("labels each key for the palette's keybind chips", () => {
  expect(keyLabels("mod+shift+p", false)).toEqual(["Ctrl", "Shift", "P"]);
  expect(keyLabels("mod+shift+p", true)).toEqual(["⌘", "⇧", "P"]);
  expect(keyLabels("mod+alt+arrowleft", true)).toEqual(["⌘", "⌥", "←"]);
  expect(keyLabels("ctrl+l", true)).toEqual(["⌃", "L"]);
  expect(keyLabels("escape", false)).toEqual(["Esc"]);
  expect(keyLabels("mod+'", false)).toEqual(["Ctrl", "'"]);
});

it("every app shortcut needs Ctrl, Cmd or Alt, so typing in the prompt box never fires one", () => {
  for (const k of Object.values(KEYS)) expect(k).toMatch(/^(mod|ctrl|alt)\+/);
  for (const s of SHORTCUTS.filter((x) => x.key)) for (const mac of [false, true]) expect(defaultSpec(s, mac)).toMatch(/^(mod|ctrl|alt)\+/);
  // A plain or shifted letter matches none of them.
  for (const k of Object.values(KEYS)) for (const e of [ev("k"), ev("P", { shiftKey: true }), ev("'")]) expect(matchesKey(k, e, false)).toBe(false);
});

it("registry: ids are unique, no default is browser-reserved, no two defaults collide per platform", () => {
  expect(new Set(SHORTCUTS.map((s) => s.id)).size).toBe(SHORTCUTS.length);
  for (const mac of [false, true]) {
    const specs = SHORTCUTS.filter((s) => s.key).map((s) => canon(defaultSpec(s, mac)!, mac));
    expect(new Set(specs).size).toBe(specs.length);
    // The macOS prefix key Option+A is the one default the recorder would refuse for a user's own binding (it types å).
    for (const s of SHORTCUTS) if (s.key && !(mac && s.id === "leader")) expect(bindingError(defaultSpec(s, mac)!, mac)).toBeUndefined();
  }
});

it("removed tab grouping and pin commands are not in the shortcut registry", () => {
  const ids = SHORTCUTS.map((s) => s.id);
  expect(ids).not.toContain("tab.closeGroup");
  expect(ids).not.toContain("tab.pin");
});

it("Tools is one bindable command (tools.open) with no default key, replacing the three old tool commands", () => {
  const tools = SHORTCUTS.find((s) => s.id === "tools.open");
  expect(tools?.title).toBe("Open tools");
  expect(tools?.key).toBeUndefined();
  expect(tools?.mac).toBeUndefined();
  const ids = SHORTCUTS.map((s) => s.id);
  for (const gone of ["filesystem.open", "homeTerminal.open", "databases.open"]) expect(ids).not.toContain(gone);
});

it("Go to notifications is Ctrl/Cmd+Alt+N: a modifier, not Escape, no clash (GH-158)", () => {
  const spec = KEYS["notifications.focus"]!;
  expect(spec).toBe("mod+alt+n");
  expect(spec).not.toMatch(/escape/);
  expect(SHORTCUTS.filter((s) => s.key && canon(defaultSpec(s)!) === canon(spec))).toHaveLength(1);
  expect(bindingError(spec)).toBeUndefined();
  expect(matchesKey(spec, ev("n", { ctrlKey: true, altKey: true }), false)).toBe(true);
  // A Polish AltGr+N types "ń": typing, not the shortcut.
  expect(matchesKey(spec, ev("ń", { ctrlKey: true, altKey: true, code: "KeyN" }), false)).toBe(false);
});

it("a digit never matches by code while Ctrl and Alt are both down (AltGr on Windows)", () => {
  const altGr = ev("{", { code: "Digit7", ctrlKey: true, altKey: true });
  expect(matchesKey("mod+alt+7", altGr, false)).toBe(false);
  // Alt alone still matches by the physical key (Czech Alt+1 types "+").
  expect(matchesKey("alt+1", ev("+", { code: "Digit1", altKey: true }), false)).toBe(true);
});

it("the + key: \"mod++\" is Ctrl and +, \"mod+shift++\" is Ctrl, Shift and +", () => {
  expect(matchesKey("mod++", ev("+", { ctrlKey: true, code: "BracketRight" }), false)).toBe(true);
  expect(matchesKey("mod++", ev("=", { ctrlKey: true, code: "Equal" }), false)).toBe(false);
  expect(matchesKey("mod+shift++", ev("+", { ctrlKey: true, shiftKey: true, code: "Equal" }), false)).toBe(true);
  expect(matchesKey("mod++", ev("+", { ctrlKey: true, shiftKey: true, code: "Equal" }), false)).toBe(false);
  expect(canon("mod+shift++", false)).toBe("ctrl+shift++");
  expect(keyLabels("mod+shift++", false)).toEqual(["Ctrl", "Shift", "+"]);
  expect(bindingError("mod++", false)).toBeUndefined();
  expect(bindingError("shift++", false)).toMatch(/Ctrl, Cmd or Alt/);
});

it("Git replaces Changes and Git graph: pane.git uses mod+shift+g; old pane.changes/pane.graph and mod+shift+h are gone", () => {
  const ids = SHORTCUTS.map((s) => s.id);
  expect(SHORTCUTS.find((s) => s.id === "pane.git")).toMatchObject({ key: "mod+shift+g" });
  expect(KEYS["pane.git"]).toBe("mod+shift+g");
  for (const gone of ["pane.changes", "pane.graph"]) {
    expect(ids).not.toContain(gone);
    expect(gone in KEYS).toBe(false);
  }
  // No default key uses mod+shift+h (the old Git graph shortcut).
  expect(SHORTCUTS.filter((s) => s.key && canon(defaultSpec(s, false)!) === canon("mod+shift+h", false))).toHaveLength(0);
});

it("unbound registry commands have no default and no KEYS entry", () => {
  for (const id of [
  "guide.start", "mcp.open", "skills.open", "plugins.open",
  "git.rollback", "git.branchNew", "git.checkout", "git.checkoutSmart", "git.stash", "git.annotate", "git.merge", "git.rebase", "file.reveal", "changes.addToPrompt", "changes.sendSelection", "account.switch",
  ]) {
    const s = SHORTCUTS.find((x) => x.id === id)!;
    expect(defaultSpec(s, false), id).toBeUndefined();
    expect(defaultSpec(s, true), id).toBeUndefined();
    expect(id in KEYS, id).toBe(false);
  }
});

it("keyLabels of an unbound command is empty, not a crash", () => {
  expect(keyLabels(undefined)).toEqual([]);
  expect(keyLabels("mod+b", false)).toEqual(["Ctrl", "B"]);
});


it("Work pane is a bindable command without a default key; old spec/tickets/artifacts commands are gone", () => {
  const work = SHORTCUTS.find((s) => s.id === "pane.work");
  expect(work).toMatchObject({ id: "pane.work", title: "Show work", group: "Panels" });
  expect(work?.key).toBeUndefined();
  expect(work?.mac).toBeUndefined();
  expect("pane.work" in KEYS).toBe(false);
  const ids = SHORTCUTS.map((s) => s.id);
  for (const gone of ["pane.plan", "pane.tickets", "pane.artifacts"]) expect(ids).not.toContain(gone);
});

it("only the three new pane commands exist in the shortcut registry, with no aliases", () => {
  expect(SHORTCUTS.filter((s) => s.id.startsWith("pane.")).map((s) => s.id)).toEqual(["pane.files", "pane.git", "pane.work"]);
});
