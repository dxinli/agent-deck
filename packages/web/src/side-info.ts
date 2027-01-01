// Pure side helpers (no React, no JSX); sides.tsx re-exports them.
import { LOCAL_SIDE, type SideInfo } from "@agent-deck/protocol";
import type { Label } from "@agent-deck/protocol";
import { t } from "./i18n.ts";

/** The side lookups of a session list: `sides` absent or only local = one side. */
/** `names`: the custom name and icon per side id (GH-515); a custom name replaces both `label` and `short`. */
/** The local Hub's title in Side lists: concise "Hub"; tooltips add the hostname (ADR-0048: it is not a Side). */
export const localSideTitle = () => t("side.localHub");
/** The local Hub and the ready Configured Sides: the only targets of normal selectors (Sidebar, Tool view, cross-Side copy). */
export const usableSides = (sides: SideInfo[] | undefined): SideInfo[] => (sides ?? []).filter((s) => s.id === LOCAL_SIDE || (s.state === "ready" && !s.blocked && !s.missing));
/** Hostname hint of this Hub (tooltip / subtitle of the local entry); undefined when the daemon did not send it. */
export const localHostname = (sides: SideInfo[] | undefined) => sides?.find((s) => s.id === LOCAL_SIDE)?.hostname;

export function sideLookup(sides: SideInfo[] | undefined, cwdSides: Record<string, string> = {}, names: Record<string, Label> = {}) {
  const many = !!sides && sides.length > 1;
  const ofId = (id: string) => sides?.find((s) => s.id === id);
  const sideOf = (cwd: string) => cwdSides[cwd] ?? LOCAL_SIDE;
  const customOf = (id: string) => (Object.hasOwn(names, id) ? names[id] : undefined);
  const labelOf = (id: string) => {
    if (!many) return undefined;
    if (id === LOCAL_SIDE) return localSideTitle();
    return ofId(id) ? (customOf(id)?.name ?? ofId(id)!.label) : undefined;
  };
  const label = (cwd: string) => labelOf(sideOf(cwd));
  const count = (prefix: string) => (sides ?? []).filter((s) => s.id.startsWith(prefix)).length;
  const badgeOf = (id: string) => {
    const l = labelOf(id);
    if (!l) return undefined;
    const side = id;
    const short =
      side === LOCAL_SIDE ? t("side.hubShort") : side.startsWith("docker:") ? (count("docker:") > 1 ? side.slice("docker:".length) : "Docker") : side.startsWith("ssh:") ? (count("ssh:") > 1 ? side.slice("ssh:".length) : "SSH") : count("wsl:") > 1 ? side.slice("wsl:".length) : "WSL";
    const c = customOf(id);
    return { label: l, short: c?.name ?? short, ...(c?.icon && { icon: c.icon }) };
  };
  const badge = (cwd: string) => badgeOf(sideOf(cwd));
  const titleOf = (id: string) => {
    if (id === LOCAL_SIDE) return localSideTitle();
    const s = ofId(id);
    return s ? sideTitle(s, names) : undefined;
  };
  return { many, ofId, sideOf, labelOf, titleOf, label, badgeOf, badge };
}

/** What the sidebar says under a project of a side that is not ready; `action`: Retry (side.start) or Update (side.start with setup needed). */
export type SideStatus = { text: string; details?: string; action?: "retry" | "update" | "updateRemote" };
/** A side message is a summary line, then the details (the tool output) after the first newline. */
export const splitMessage = (m: string): { summary: string; details?: string } => {
  const i = m.indexOf("\n");
  return i < 0 ? { summary: m } : { summary: m.slice(0, i), details: m.slice(i + 1).trim() || undefined };
};
const sideMessage = (m: string): Pick<SideStatus, "text" | "details"> => {
  const { summary, details } = splitMessage(m);
  return { text: summary, ...(details && { details }) };
};
export function sideStatus(side: SideInfo | undefined): SideStatus | undefined {
  if (!side || side.id === LOCAL_SIDE) return undefined;
  if (side.state === "ready") return side.updatePending ? { text: t("side.updatePending") } : undefined;
  if (side.state === "starting") return { text: t("side.starting") };
  if (side.state === "reconnecting") return { text: t("side.reconnecting") };
  // The Hub there cannot work with this one (ADR 0023): both versions; Update only when the one there is older.
  if (side.state === "error" && side.mismatch) return { text: t(side.mismatch.remoteOlder ? "side.mismatch" : "side.mismatchNewer", { remote: side.mismatch.remote, local: side.mismatch.local }), ...(side.mismatch.remoteOlder && { action: "updateRemote" as const }) };
  if (side.blocked) return { ...sideMessage(side.blocked.message), action: "retry" };
  if (side.state === "error") return { ...sideMessage(side.message ?? t("side.couldNotStart")), action: "retry" };
  // The Hub there ended (Grace period): off with the way back, until the next start. Offline Configured Sides keep Retry in Settings.
  if (side.state === "off" && side.message) return { ...sideMessage(side.message), action: "retry" };
  return side.update ? { text: t("side.needsUpdate"), action: "update" } : { text: t("side.notRunning"), action: "retry" };
}

/** The side's name in lists: the local Hub is "Hub"; a Side uses the custom name (GH-515), else its own label. */
export const sideTitle = (s: SideInfo, names: Record<string, Label>) => (s.id === LOCAL_SIDE ? localSideTitle() : ((Object.hasOwn(names, s.id) ? names[s.id]?.name : undefined) ?? s.label));

/** The sidebar's Side selector (ADR-0048): remembered per browser; Open project follows its selection. */
export const SIDEBAR_SIDE_KEY = "agent-deck.sidebarSide";
/** The Side remembered by the sidebar selector; `local` (this Hub) by default. */
export const loadSidebarSide = (): string => {
  try {
    return localStorage.getItem(SIDEBAR_SIDE_KEY) || LOCAL_SIDE;
  } catch {
    return LOCAL_SIDE;
  }
};
/** Remembers the sidebar selector's Side for this browser. */
export const saveSidebarSide = (id: string) => {
  try {
    localStorage.setItem(SIDEBAR_SIDE_KEY, id);
  } catch {
    // Storage blocked: the selector starts on this Hub next time.
  }
};

/** The kind of Side id, used for icons: local, WSL, Docker or SSH. */
export type SideKind = "local" | "wsl" | "docker" | "ssh";
export const sideKind = (id: string): SideKind => (id.startsWith("wsl:") ? "wsl" : id.startsWith("docker:") ? "docker" : id.startsWith("ssh:") ? "ssh" : "local");

/** The Side whose machine Tool views (Filesystem, HOME Terminal) an "open" shows: the active Session's Side (ADR-0048, from the tab's owning Side), else the shown Session's cwd Side, else the new-session project's Side, else the Hub's local Side. */
export function machineSideOf(o: { shownCwd?: string; shownSide?: string; draftCwd?: string; sideOf: (cwd: string) => string }): string {
  if (o.shownSide !== undefined && o.shownSide !== "") return o.shownSide;
  const shown = o.shownCwd === undefined ? undefined : o.sideOf(o.shownCwd);
  const draft = o.draftCwd === undefined ? undefined : o.sideOf(o.draftCwd);
  return shown ?? draft ?? LOCAL_SIDE;
}
