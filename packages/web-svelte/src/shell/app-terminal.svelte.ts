// Terminal slice: availability per folder, the fixed bottom terminal's mount rules, login and run requests.
// Shell Terminal is fixed in the Bottom panel; it is never a main-area tab.
import type { CliName, TerminalListResult } from "@agent-deck/protocol";
import { t } from "@/lib/runes/i18n.svelte";
import type { App, TermSlice } from "./app-types.ts";
import { watch } from "./runes.svelte.ts";

export function createTerm(app: App): TermSlice {
  // GH-430: the terminal shows only where its folder has running shells (`hasShells`, per cwd, from terminal.list) or after an active
  // open on this page (`termWanted`); it starts a shell only after an active open (`spawnFor`: the cwd to ensure one for).
  let hasShells = $state.raw<Record<string, boolean>>({});
  let termWanted = $state.raw<ReadonlySet<string>>(new Set());
  let spawnFor = $state<string>();
  /** A CLI login terminal was asked for (RawPart's button, Settings): the terminal panel starts its adapter's login once it shows. */
  let loginAsk = $state<CliName | undefined>(undefined);
  /** A shell fence's "Run in terminal": the terminal panel types the command once it shows. */
  let runAsk = $state.raw<{ command: string; n: number }>();
  let terminalTick = $state(0);
  let termFocusReq = $state(0);
  const panelCwd = () => app.panels.panelCwd;

  // While a folder's shells are unknown the last known answer stays (no collapse and remount for one terminal.list round trip).
  let lastAvail = false;
  const termAvail = $derived.by(() => {
    const cwd = panelCwd();
    const known = !!cwd && (hasShells[cwd] !== undefined || termWanted.has(cwd));
    if (known) lastAvail = hasShells[cwd!] === true || termWanted.has(cwd!);
    return known ? lastAvail : lastAvail && !!cwd;
  });
  watch(
    () => [panelCwd(), app.conn.status, app.conn.connectionEpoch],
    () => {
      const cwd = panelCwd();
      if (!cwd || app.conn.status !== "connected") return;
      let live = true;
      app.conn.client!.request<TerminalListResult>({ type: "terminal.list", cwd }).then(
        (r) => {
          if (!live) return;
          const any = !!r.terminals?.length;
          if (hasShells[cwd] !== any) hasShells = { ...hasShells, [cwd]: any };
          // Its shells ended elsewhere (another browser, a daemon restart): no empty terminal for this folder unless an open is pending.
          if (!any && spawnFor !== cwd) unwant(cwd);
        },
        () => {},
      );
      return () => void (live = false);
    },
  );
  watch(
    () => panelCwd(),
    () => {
      spawnFor = undefined;
    },
  );
  const unwant = (cwd: string) => void (termWanted.has(cwd) && (termWanted = new Set([...termWanted].filter((c) => c !== cwd))));
  const wantTerminal = (cwd: string) => void (termWanted.has(cwd) || (termWanted = new Set(termWanted).add(cwd)));
  /** An active open (Toggle terminal, New terminal, the terminal entry): the terminal shows and starts a shell if the folder has none. */
  const askTerminal = () => {
    const cwd = panelCwd();
    if (!cwd) return;
    wantTerminal(cwd);
    spawnFor = cwd;
  };

  // The terminal stays mounted (hidden) while the bottom panel is open, so hiding and showing the panel keeps it as it was.
  const termShows = $derived(app.panels.shows("terminal"));
  const termAreaOpen = $derived(app.ws.lg && app.panels.bottomShown);
  // `termKeep`: it has shown and the bottom panel has stayed open since; it resets when the panel hides, so hiding unmounts it.
  let termKeep = $state(false);
  watch(
    () => [termShows, termAreaOpen],
    () => void (termKeep = termShows || (termKeep && termAreaOpen)),
  );
  const termMounted = $derived(termShows || (termKeep && termAreaOpen));
  // Hidden again: a pending open request (spawn, focus) is void, so a later passive show spawns and focuses nothing.
  watch(
    () => termMounted,
    () => {
      if (termMounted) return;
      spawnFor = undefined;
    },
  );

  /** Reveals the terminal pane the way a login or a command needs it. */
  const revealFor = () => {
    if (!app.ws.lg) return (app.panels.selectPane("terminal"), app.panels.openSheet());
    askTerminal();
    if (app.panels.shows("terminal")) termFocusReq++;
    app.panels.reveal("terminal");
  };
  /** Log in to a CLI (`cli` undefined = the default Claude login): reveals the terminal pane and starts that CLI's login terminal in it. */
  const openLogin = (cli?: CliName) => {
    if (!panelCwd()) return app.ui.setToast(t("app.login.noProject"));
    loginAsk = cli ?? "claude";
    revealFor();
  };
  /** Run a command in the shown project's terminal: reveals the pane like the login does, the panel types the command. */
  const runInTerminal = (command: string) => {
    if (!panelCwd()) return app.ui.setToast(t("app.run.noProject"));
    runAsk = { command, n: (runAsk?.n ?? 0) + 1 };
    revealFor();
  };
  const toggleTerminal = () => {
    const pn = app.panels;
    if (!app.ws.lg) {
      if (pn.sheetShown && pn.sheetPane === "terminal") return pn.closeSheet();
      pn.selectPane("terminal");
      pn.openSheet();
      return;
    }
    if (!pn.inSight("terminal")) return (askTerminal(), pn.shows("terminal") && termFocusReq++, pn.reveal("terminal"));
    pn.openArea("bottom", false);
    app.ws.focusShownPrompt();
  };
  const newTerminal = () => {
    const pn = app.panels;
    if (pn.inSight("terminal")) return void terminalTick++;
    askTerminal();
    // It may be the shown pane already, behind a maximized bottom panel: the shell takes the focus once it is in sight.
    if (pn.shows("terminal")) termFocusReq++;
    pn.reveal("terminal");
  };

  return {
    get terminalTick() {
      return terminalTick;
    },
    set terminalTick(v) {
      terminalTick = v;
    },
    get termFocusReq() {
      return termFocusReq;
    },
    set termFocusReq(v) {
      termFocusReq = v;
    },
    get loginAsk() {
      return loginAsk;
    },
    set loginAsk(v) {
      loginAsk = v;
    },
    get runAsk() {
      return runAsk;
    },
    set runAsk(v) {
      runAsk = v;
    },
    get hasShells() {
      return hasShells;
    },
    set hasShells(v) {
      hasShells = v;
    },
    get termWanted() {
      return termWanted;
    },
    set termWanted(v) {
      termWanted = v;
    },
    get spawnFor() {
      return spawnFor;
    },
    set spawnFor(v) {
      spawnFor = v;
    },
    get termAvail() {
      return termAvail;
    },
    get termMounted() {
      return termMounted;
    },
    wantTerminal,
    askTerminal,
    openLogin,
    runInTerminal,
    toggleTerminal,
    newTerminal,
  };
}
