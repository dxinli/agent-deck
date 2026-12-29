// Pure parts of the sidebar context menus (GH-358): menu entries.
import type { SessionListItem } from "@agent-deck/protocol";
import type { SessionGroup, WorktreeRow } from "./sessions.ts";
import { t } from "./i18n.ts";

/** A rendered icon: opaque here (a React node in the React UI, a component in the Svelte UI). */
export type MenuIcon = unknown;

export type MenuEntry =
  | { kind: "item"; id: string; label: string; onSelect: () => void; disabled?: boolean; destructive?: boolean; icon?: MenuIcon }
  /** A line of text that is not an item: where the row is (merged group, touch has no tooltip). */
  | { kind: "info"; label: string; icon?: MenuIcon }
  | { kind: "check"; id: string; label: string; checked: boolean; onChange: (on: boolean) => void }
  | { kind: "label"; label: string }
  | { kind: "sep" };

export const ARCHIVE_DAYS = [1, 7, 30] as const;
export const daysLabel = (d: number) => t("sidebar.days", { count: d });

/** Ends and doubled separators dropped (a section may be empty). */
export function tidy(entries: MenuEntry[]): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const e of entries) {
    if (e.kind === "sep" && (!out.length || out.at(-1)!.kind === "sep")) continue;
    out.push(e);
  }
  while (out.at(-1)?.kind === "sep") out.pop();
  return out;
}

/** Every session a project row lists (its own and those of its worktree rows) or one worktree row lists. */
export const groupSessions = (g: SessionGroup | WorktreeRow): SessionListItem[] => ("worktrees" in g ? [...g.sessions, ...g.worktrees.flatMap((r) => r.sessions)] : g.sessions);

/** At most `max` names, then "+k more". */
export function confirmNames(names: string[], max = 10) {
  return names.length > max ? t("sidebar.namesMore", { names: names.slice(0, max).join(", "), count: names.length - max }) : names.join(", ");
}


/** Menu of a project or worktree row (also the kebab below md). `prefix`: test id prefix, e.g. "group-menu-". */
export function groupEntries(o: {
  prefix: string;
  newSession?: () => void;
  /** `quick`: "New worktree", at once with a generated name; else "Create worktree…", the modal. */
  newWorktree?: ((quick: boolean) => void) | { label: string; icon?: MenuIcon; onSelect: () => void }[];
  needsAttention: boolean;
  setNeedsAttention: (on: boolean) => void;
  /** Copy path (GH-456): the folder path as its side sees it, the row tooltip. */
  copyPath?: () => void;
  /** "Change name and icon…" (GH-515): the Label dialog of this project. */
  rename?: () => void;
  /** "Project settings…" (GH-894): the Project settings dialog of this project. A list (merged group): one item per Side project, "Project settings · <Side>…". */
  projectSettings?: (() => void) | { label: string; icon?: MenuIcon; onSelect: () => void }[];
  /** "Databases": the Databases page focused on this Project's compose configs. A list (merged group): one item per Side project. */
  databases?: (() => void) | { label: string; icon?: MenuIcon; onSelect: () => void }[];
  /** The open-in-app section of the project / worktree folder (open-external-menu.ts): "Open in <app>". */
  apps?: { id: string; label: string; title?: string; disabled?: boolean; onSelect: () => void }[];
  /** First lines of the menu, not items: the Sides and paths a merged row or group stands for. */
  info?: { label: string; icon?: MenuIcon }[];
  /** "Clean up…" (GH-377): the Clean up dialog scoped to this project. */
  cleanUp?: () => void;
  /** Last section (Remove from list, Delete worktree…). */
  tail?: { id: string; label: string; onSelect: () => void };
}): MenuEntry[] {
  const p = o.prefix;
  const e: MenuEntry[] = [];
  for (const i of o.info ?? []) e.push({ kind: "info", ...i });
  if (o.info?.length) e.push({ kind: "sep" });
  if (o.newSession) e.push({ kind: "item", id: `${p}new-session`, label: t("sidebar.menu.newSession"), onSelect: o.newSession });
  if (o.newWorktree) {
    const nw = o.newWorktree;
    const own = typeof nw === "function" ? [{ label: t("sidebar.menu.createWorktree"), onSelect: () => nw(false), icon: undefined }] : nw;
    own.forEach((x, i) => e.push({ kind: "item", id: `${p}create-worktree${own.length > 1 ? `-${i}` : ""}`, label: x.label, icon: x.icon, onSelect: x.onSelect }));
  }
  if (o.apps?.length) {
    e.push({ kind: "sep" });
    for (const a of o.apps) e.push({ kind: "item", id: `${p}${a.id}`, label: a.label, onSelect: a.onSelect, disabled: a.disabled });
  }
  if (o.copyPath) e.push({ kind: "sep" }, { kind: "item", id: `${p}copy-path`, label: t("sidebar.menu.copyPath"), onSelect: o.copyPath });
  if (o.rename) e.push(...(o.copyPath ? [] : [{ kind: "sep" as const }]), { kind: "item", id: `${p}rename`, label: t("sidebar.menu.rename"), onSelect: o.rename });
  if (o.projectSettings) {
    const own = typeof o.projectSettings === "function" ? [{ label: t("sidebar.menu.projectSettings"), onSelect: o.projectSettings, icon: undefined }] : o.projectSettings;
    own.forEach((x, i) => e.push(...(i === 0 && !o.copyPath && !o.rename ? [{ kind: "sep" as const }] : []), { kind: "item", id: `${p}project-settings${own.length > 1 ? `-${i}` : ""}`, label: x.label, icon: x.icon, onSelect: x.onSelect }));
  }
  if (o.databases) {
    const own = typeof o.databases === "function" ? [{ label: t("sidebar.menu.databases"), onSelect: o.databases, icon: undefined }] : o.databases;
    own.forEach((x, i) => e.push({ kind: "item", id: `${p}databases${own.length > 1 ? `-${i}` : ""}`, label: x.label, icon: x.icon, onSelect: x.onSelect }));
  }
  e.push({ kind: "sep" }, { kind: "check", id: `${p}needs-attention`, label: t("sidebar.menu.needsAttention"), checked: o.needsAttention, onChange: o.setNeedsAttention });
  if (o.cleanUp) e.push({ kind: "sep" }, { kind: "item", id: `${p}cleanup`, label: t("sidebar.menu.cleanUp"), onSelect: o.cleanUp });
  if (o.tail) e.push({ kind: "sep" }, { kind: "item", id: o.tail.id, label: o.tail.label, destructive: true, onSelect: o.tail.onSelect });
  return tidy(e);
}
