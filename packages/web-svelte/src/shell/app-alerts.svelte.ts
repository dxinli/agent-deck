// Alerts slice: TUI notifications, tab title and favicon, push, keep awake, recommendations (TUI-only, ADR-0011).
import { announcement, faviconHref, setAppleTitle, setAppleTouchIcon, setFavicon } from "@web/attention.ts";
import { cardText, describeCard, IN_APP_EVENT, loadInApp, type Card } from "@web/notify.ts";
import { disablePush, enablePush, pushSupported } from "@web/push.ts";
import { draggedTab } from "@web/tab-status.ts";
import { onDaemonMachine } from "@web/open-external-menu.ts";
import { offer, promptBusy, setRecommendationHost, subscribeRecommendations } from "@web/recommendations.ts";
import { worktreeName } from "@web/sessions.ts";
import { NEW_TAB, projectName } from "@web/tabs.ts";
import { keyText } from "@web/shortcuts.ts";
import { tabTitle } from "@web/unread.ts";
import type { CardItem } from "@/chrome/notifications.types.ts";
import { appIcon, appName } from "@/lib/runes/app-icon.svelte";
import { t } from "@/lib/runes/i18n.svelte";
import { keepAwake } from "@/lib/runes/keep-awake.svelte";
import { keymap } from "@/lib/runes/keymap.svelte";
import type { AlertsSlice, App, ToastState } from "./app-types.ts";
import { watch } from "./runes.svelte.ts";

export function createAlerts(app: App): AlertsSlice {
  const specOf = keymap();
  const icon = appIcon();
  const name = appName();
  let inApp = $state(loadInApp());
  let pushOn = $state(false);
  let pushBusy = $state(false);
  let pushError = $state.raw<string>();
  let cardFocus = $state(0);
  let rec = $state.raw<ToastState>();
  let recKey = 0;
  let slept = false;
  let cards = $state.raw<Card[]>([]);
  let cardsNow = $state(Date.now());
  let everWaiting = $state(false);

  const client = () => app.conn.client!;
  const sv = () => app.conn.settingsView;

  $effect(() => {
    const sync = (e: globalThis.Event) => (inApp = (e as CustomEvent<boolean>).detail ?? loadInApp());
    window.addEventListener(IN_APP_EVENT, sync);
    return () => window.removeEventListener(IN_APP_EVENT, sync);
  });
  $effect(() => () => clearInterval(timer));
  const timer = setInterval(() => (cardsNow = Date.now()), 60_000);

  /** A session row of the current target (Hub or Side) or of a cached inactive Side (multi-Side tabs); title/cwd fallbacks use it too. */
  const rowOf = (id: string) => app.conn.list.find((s) => s.id === id) ?? app.conn.infos[id];
  const stateOf = (id: string) => app.conn.tuiStates[id]?.state ?? rowOf(id)?.state;
  const sideOf = (id: string, row?: { cwd?: string }) => app.conn.sessionSides[id] ?? (row?.cwd ? app.conn.sideOf.sideOf(row.cwd) : app.conn.sidebarSide);
  const anyRunning = $derived(app.conn.list.some((s) => ["running", "needs_input"].includes(stateOf(s.id) ?? s.state)));
  const awake = keepAwake(() => anyRunning);
  const computerAwake = () => app.conn.computerAwake;
  // Audited idempotent write: keepAwake is a desired boolean setting (replaying the same patch converges to the same state),
  // so queueing it across a short reconnect keeps the toggle the user chose instead of dropping it.
  const setComputer = (on: boolean) => client().request({ type: "settings.set", patch: { power: { keepAwake: on } } }, { queueOffline: true }).catch((e) => void (app.conn.error = (e as Error).message));
  const toggleScreen = () => (awake.toggle(), computerAwake()?.supported && void setComputer(!awake.setting.on));

  // Needs input count (tab title, favicon, status region).
  const waitingN = $derived(app.conn.list.filter((s) => stateOf(s.id) === "needs_input").length);
  watch(
    () => waitingN,
    () => {
      if (waitingN > 0) everWaiting = true;
    },
  );
  watch(
    () => [waitingN, icon.current, name.current],
    () => {
      document.title = tabTitle(waitingN, name.current);
      setAppleTitle(name.current);
      setFavicon(faviconHref(waitingN, icon.current));
    },
  );
  watch(
    () => icon.current,
    () => setAppleTouchIcon(icon.current),
  );

  // The daemon suppresses pushes for the session a focused, visible tab shows; resent after every reconnect.
  watch(
    () => [app.conn.status, app.ui.focused, app.ws.activeId],
    () => {
      if (app.conn.status !== "connected") return;
      const id = app.ws.activeId;
      const sessionId = app.ui.focused && id && id !== NEW_TAB ? id : undefined;
      client().request({ type: "push.focus", ...(sessionId && { sessionId }) }).catch(() => {});
    },
  );

  // In-app cards from TUI state transitions (current target or a cached Side): needs input and finished while this page is focused.
  const prevStates = new Map<string, string>();
  const tuiStateKey = $derived(Object.entries(app.conn.tuiStates).map(([id, s]) => `${id}:${s.state}`).join());
  watch(
    () => [app.conn.list, app.conn.infos, app.conn.sessionSides, tuiStateKey],
    () => {
      const next = new Map<string, string>();
      const visible = new Set(app.split.visibleIds);
      const add: Card[] = [];
      const ids = new Set<string>([...app.conn.list.map((s) => s.id), ...Object.keys(app.conn.infos), ...Object.keys(app.conn.tuiStates)]);
      for (const id of ids) {
        const row = rowOf(id);
        const state = stateOf(id);
        if (!state) continue;
        next.set(id, state);
        const prev = prevStates.get(id);
        if (!inApp || !app.ui.focused || visible.has(id)) continue;
        if (prev !== state && (prev === "running" || prev === "needs_input")) {
          const side = sideOf(id, row);
          if (state === "idle") add.push({ sessionId: id, kind: "finished", text: t("notify.finished"), since: Date.now(), side });
          else if (state === "needs_input" && prev !== "needs_input") add.push({ sessionId: id, kind: "question", text: t("sidebar.state.needs_input"), since: Date.now(), side });
        }
      }
      prevStates.clear();
      for (const [id, st] of next) prevStates.set(id, st);
      if (add.length) cards = [...add, ...cards.filter((c) => !add.some((a) => a.sessionId === c.sessionId))];
    },
  );
  // Cards of sessions shown, gone or with in-app notifications off leave.
  $effect(() => {
    const list = app.conn.list;
    const infos = app.conn.infos;
    const titles = app.conn.titles;
    const visible = new Set(app.split.visibleIds);
    const on = inApp;
    const sides = app.conn.sessionSides;
    const keep = cards.filter((c) => on && !visible.has(c.sessionId) && (list.some((s) => s.id === c.sessionId) || !!infos[c.sessionId] || !!titles[c.sessionId] || !!sides[c.sessionId] || !!app.ws.tabTitleSnapshot(c.sessionId)));
    if (keep.length !== cards.length) cards = keep;
  });

  // Settings › Notifications owns the switch; its error shows under the row (not in the sidebar).
  async function togglePush() {
    pushError = undefined;
    pushBusy = true;
    try {
      if (pushOn) await disablePush();
      else await enablePush(client());
      pushOn = !pushOn;
    } catch (e) {
      const m = (e as Error).message;
      pushError = /blocked/.test(m) ? t("app.main.pushBlocked") : m;
    } finally {
      pushBusy = false;
    }
  }

  const desktopOn = () => onDaemonMachine() && !!sv()?.desktop && !sv()!.desktopForcedOff;
  function offerPush() {
    return !!pushSupported() && !pushOn && window.isSecureContext && "Notification" in window && Notification.permission === "default" && desktopOn()
      ? offer("push", { needed: true, pushOn, supported: pushSupported(), secure: true, permission: Notification.permission, local: true, desktopOn: desktopOn() }, () => void togglePush())
      : false;
  }
  function offerKeepAwake() {
    offer("keepAwake", { slept, supported: !!computerAwake()?.supported, on: !!computerAwake()?.on }, () => void setComputer(true));
  }
  $effect(() => {
    setRecommendationHost({
      blocked: () => !!app.guide.guideRun || draggedTab() !== undefined || promptBusy(),
      show: (message, b) => (rec = { key: ++recKey, message, ...(b && { action: { label: b.label, onClick: b.run } }) }),
    });
    return () => setRecommendationHost(undefined);
  });
  const tabOpened = () => {
    const tabs = app.ws.store.get().tabs.filter((x) => x !== NEW_TAB);
    offer("cleanupTabs", { count: tabs.length }, () => ((app.cmds.paletteOpener = document.activeElement), (app.cmds.palette = { start: "tab.cleanup" })));
  };
  $effect(() => {
    const onVis = () => {
      if (document.visibilityState === "visible") offerPush() || offerKeepAwake();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  });

  const cardItems = $derived<CardItem[]>(
    cards.map((card) => {
      const s = rowOf(card.sessionId);
      const cwd = s?.cwd ?? "";
      const title = (s as { title?: string } | undefined)?.title || app.conn.titles[card.sessionId] || app.ws.tabTitleSnapshot(card.sessionId) || t("app.palette.untitled");
      return { card, d: describeCard(card), title, place: cwd ? (worktreeName(cwd, app.conn.worktrees) ?? projectName(cwd)) : "", cwd: cwd || undefined };
    }),
  );

  const noteText = $derived.by(() => {
    void specOf("notifications.focus");
    const card = cards[0];
    if (!card) return undefined;
    const s = rowOf(card.sessionId);
    const title = (s as { title?: string } | undefined)?.title || app.conn.titles[card.sessionId] || app.ws.tabTitleSnapshot(card.sessionId) || t("app.palette.untitled");
    return cardText({ kind: card.kind, title, body: card.text ?? "" });
  });

  return {
    get waitingN() {
      return waitingN;
    },
    get inApp() {
      return inApp;
    },
    get cards() {
      return cards;
    },
    get cardItems() {
      return cardItems;
    },
    get cardsNow() {
      return cardsNow;
    },
    get cardFocus() {
      return cardFocus;
    },
    set cardFocus(v) {
      cardFocus = v;
    },
    dismissCard: (sessionId) => (cards = cards.filter((c) => c.sessionId !== sessionId)),
    get statusText() {
      return noteText !== undefined ? `${noteText} ${announcement(waitingN, everWaiting)}`.trim() : announcement(waitingN, everWaiting);
    },
    get pushOn() {
      return pushOn;
    },
    set pushOn(v) {
      pushOn = v;
    },
    get pushBusy() {
      return pushBusy;
    },
    get pushError() {
      return pushError;
    },
    togglePush,
    awake,
    toggleScreen,
    setComputer,
    get rec() {
      return rec;
    },
    set rec(v) {
      rec = v;
    },
    tabOpened,
    offerKeepAwake,
    offerPush,
    noteSlept() {
      slept = true;
      offerKeepAwake();
    },
  };
}
