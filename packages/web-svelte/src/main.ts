import { mount } from "svelte";
import { startBrowserLogs } from "@web/browser-logs.ts";
import { startFrameCap } from "@web/frame-cap.ts";
import { takeFirstUseSnapshot } from "@web/guide.ts";
import { consumeLaunches } from "@web/launch-queue.ts";
import { adoptToken } from "@web/pairing.ts";
import { reloadOnStalePage } from "@web/preload-reload.ts";
import { stallLog } from "@web/stall-log.ts";
import { applyColorTheme, applyTheme, loadColorTheme, loadPref } from "@web/theme.ts";
import App from "./shell/app-root.svelte";
import "./index.css";

// One-time migration from the old `claude-ui.*` keys (deleted after every browser has loaded once): copy to `agent-deck.*`,
// drop the old key. Before takeFirstUseSnapshot so an existing browser stays "not fresh" and skips the guided tour.
for (let i = localStorage.length - 1; i >= 0; i--) {
  const k = localStorage.key(i);
  if (!k?.startsWith("claude-ui.")) continue;
  const next = `agent-deck.${k.slice("claude-ui.".length)}`;
  if (localStorage.getItem(next) === null) localStorage.setItem(next, localStorage.getItem(k) ?? "");
  localStorage.removeItem(k);
}

// First thing, before the theme or the app write any agent-deck.* key: the guided tour starts only in a browser that has none (docs/spec.md "First-use guide").
takeFirstUseSnapshot();

// Keep console errors, window errors and rejections of this browser for the bug report export (docs/spec.md "Browser logs"). Before the service worker registration so its failure is kept.
startBrowserLogs();
// After the console capture: its busy-page lines (docs/spec.md "Browser logs") reach the export and, with a reconnect, the daemon log.
stallLog.start();

// Spinners and theme effects at 25 frames a second, not 60: each frame repaints the page (frame-cap.ts).
startFrameCap();

// Before the first render, so a dark theme does not flash light. App's effect owns the "system" listener; stop this one.
applyColorTheme(loadColorTheme());
applyTheme(loadPref())();

// Pasting the pairing URL into an already open tab only changes the fragment; reload to reconnect with the token.
addEventListener("hashchange", () => location.hash.includes("token=") && location.reload());

// An installed app window that `agent-deck open` focuses gets the launch URL here (manifest launch_handler); its fragment goes through the hashchange handlers.
consumeLaunches();

reloadOnStalePage();

// Web Push needs a service worker; secure contexts only (https or localhost).
void navigator.serviceWorker?.register("/sw.js").catch((e) => console.error("service worker:", e));

// A `#token=` fragment is adopted before the first connect (it may need one GET /auth); without a fragment this resolves at once.
void adoptToken().finally(() => mount(App, { target: document.getElementById("root")! }));
