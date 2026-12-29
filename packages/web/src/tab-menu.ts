// Tab context menu above the session items (GH-359): data, so more sections (Split, GH-356) slot in. Only Session tabs offer Split view.
import { t } from "./i18n.ts";

export type TabCommand = "closeOthers" | "closeRight" | "closeAll" | "reopen" | "copyCwd" | "reveal" | "splitRight" | "splitDown" | "moveSide" | "moveBottom" | "goToSession" | "copyPath";
export type TabMenuEntry = { id: "moveLeft" | "moveRight" | "close" | TabCommand; label: string; title?: string; disabled?: boolean; testId: string };

const entry = (id: TabMenuEntry["id"], label: string, disabled = false, title?: string): TabMenuEntry => ({ id, label, disabled, testId: `tab-menu-${id}`, ...(title && { title }) });

/** Sections of the tab context menu, a separator between sections: move, close, copy and reveal, then split for Session tabs. The New session tab (`session` false) has the first two only. */
export function tabMenuSections(s: { session: boolean; first: boolean; last: boolean; canOthers: boolean; canRight: boolean; canAll: boolean; canReopen: boolean; hasCwd: boolean; /** GH-401: wide screens: a session tab can move to the side or bottom panel. */ dock?: boolean; /** A pane tab (GH-395): go to its session; no move-to-panel or split. */ pane?: { label: string; /** A standalone file tab: copy its path (Session file tabs no longer exist). */ item?: "file"; /** GH-1112: a file tab opened by path: no session to go to. */ standalone?: boolean }; /** Split view (GH-356): absent on narrow screens, where there is no split. Only Session tabs read it. */ split?: { can: boolean } }): TabMenuEntry[][] {
  const sections = [
    [entry("moveLeft", t("app.tabMenu.moveLeft"), s.first), entry("moveRight", t("app.tabMenu.moveRight"), s.last)],
    [entry("close", t("app.tabMenu.close")), entry("closeOthers", t("app.tabMenu.closeOthers"), !s.canOthers), entry("closeRight", t("app.tabMenu.closeRight"), !s.canRight), entry("closeAll", t("app.tabMenu.closeAll"), !s.canAll), entry("reopen", t("app.tabMenu.reopen"), !s.canReopen)],
  ];
  if (!s.session) return sections;
  if (s.pane) {
    // A standalone page (ADR 0015) has no dock home; a file tab only copies its path. Panes have fixed panels and never move or split.
    const paneSection: TabMenuEntry[] = s.pane.item === "file" ? [entry("copyPath", t("app.tabMenu.copyPath"))] : [];
    const goToSession = s.pane.standalone ? [] : [[entry("goToSession", t("app.tabMenu.goToSession"))]];
    return [...sections, ...(paneSection.length ? [paneSection] : []), ...goToSession];
  }
  const split = s.split ? [[entry("splitRight", t("app.tabMenu.splitRight"), !s.split.can), entry("splitDown", t("app.tabMenu.splitDown"), !s.split.can)]] : [];
  const dock = s.dock ? [[entry("moveSide", t("app.tabMenu.moveSide")), entry("moveBottom", t("app.tabMenu.moveBottom"))]] : [];
  return [...sections, ...dock, [entry("copyCwd", t("app.tabMenu.copyCwd"), !s.hasCwd), entry("reveal", t("app.tabMenu.reveal"))], ...split];
}

/** The first item of the newest open menu that is not disabled. */
const firstItem = () => [...document.querySelectorAll<HTMLElement>('[role="menu"]')].at(-1)?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"]):not([data-disabled])');

/** After a keyboard open the popup mounts a frame or two later and takes the focus itself: focus its first enabled item (Enter works at once), then once more after the focus manager ran. */
function focusFirstItem(frames = 12) {
  const item = firstItem();
  if (!item) return frames > 0 ? void requestAnimationFrame(() => focusFirstItem(frames - 1)) : undefined;
  item.focus();
  requestAnimationFrame(() => {
    const now = firstItem();
    if (now && document.activeElement !== now && (document.activeElement === document.body || now.closest('[role="menu"]')?.contains(document.activeElement))) now.focus();
  });
}

/** Shift+F10 / the ContextMenu key: opens the element's context menu at its bottom-left (Base UI opens one only on a contextmenu event) and focuses its first enabled item. True when handled. */
export function openContextMenuFromKey(e: Pick<KeyboardEvent, "key" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey" | "preventDefault" | "stopPropagation">, target: HTMLElement): boolean {
  if (!(e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey))) return false;
  e.preventDefault();
  e.stopPropagation();
  const r = target.getBoundingClientRect();
  target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: r.left, clientY: r.bottom }));
  focusFirstItem();
  return true;
}

/** A trusted contextmenu event within this time of the key opener is the browser's own follow-up (Firefox fires one on key release): swallowed. */
export const KEY_FOLLOWUP_MS = 600;
