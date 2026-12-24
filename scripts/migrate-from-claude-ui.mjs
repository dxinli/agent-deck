// One-time migration from the old name (claude-code-ui / claude-ui) to agent-deck. Run once per machine (Hub and every Side)
// while the old daemon is stopped, then delete this file.
//   node scripts/migrate-from-claude-ui.mjs --dry-run     # print the plan and the commands that undo a real run
//   node scripts/migrate-from-claude-ui.mjs               # do it (stop the old daemon first)
// What it does: moves the config dir (all state: token, tui-sessions.json, tmux.sock, history, addons), renames the live tmux
// sessions ccui_<id> -> adeck_<id> in the moved socket, rewrites installed addons' addon.json `claudeUi` -> `agentDeck`, and
// rewrites branch.<name>.claudeUiCreated -> agentDeckCreated in the known projects' git configs.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dryRun = process.argv.includes("--dry-run");
const env = process.env;
const home = homedir();
const xdg = env.XDG_CONFIG_HOME || join(home, ".config");
let oldDir = join(xdg, "claude-ui");
let newDir = join(xdg, "agent-deck");
if (process.platform === "win32" && env.APPDATA && !env.XDG_CONFIG_HOME && !existsSync(oldDir)) {
  oldDir = join(env.APPDATA, "claude-ui");
  newDir = join(env.APPDATA, "agent-deck");
}

const say = (s) => console.log(`${dryRun ? "[dry-run] " : ""}${s}`);
const fail = (s) => {
  console.error(`migrate: ${s}`);
  process.exit(1);
};
const atNew = (p) => (p.startsWith(oldDir) ? newDir + p.slice(oldDir.length) : p);

if (!existsSync(oldDir)) {
  say(`no old config dir at ${oldDir}; nothing to migrate`);
  process.exit(0);
}
if (existsSync(newDir)) fail(`both exist: ${oldDir} and ${newDir}. Move or remove one yourself, then run again.`);

// Refuse while the old daemon is running: it would keep writing to the old path (a dry run only warns).
const daemonPid = (() => {
  try {
    const dj = JSON.parse(readFileSync(join(oldDir, "daemon.json"), "utf8"));
    if (dj && typeof dj.pid === "number") {
      process.kill(dj.pid, 0);
      return dj.pid;
    }
  } catch (e) {
    if (e?.code !== "ESRCH" && e?.code !== "ENOENT") throw e;
  }
  return undefined;
})();
if (daemonPid !== undefined) {
  if (!dryRun) fail(`the old daemon (pid ${daemonPid}) still runs. Stop it first (Ctrl-C, or kill ${daemonPid}), then run again.`);
  say(`note: the old daemon (pid ${daemonPid}) is running; a real run needs it stopped first`);
}

const undo = [];

// 1. tmux sessions ccui_<id> -> adeck_<id> in the socket that travels with the dir (listed before the move, renamed after).
const tmux = (sock, args) => execFileSync("tmux", ["-S", sock, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const sockOld = join(oldDir, "tmux.sock");
const sockNew = join(newDir, "tmux.sock");
let tmuxSessions = [];
if (existsSync(sockOld)) {
  try {
    tmuxSessions = tmux(sockOld, ["list-sessions", "-F", "#{session_name}"])
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.startsWith("ccui_"));
  } catch {
    tmuxSessions = [];
  }
}

// 2. Installed addons: addon.json field claudeUi -> agentDeck (git checkouts under addons/, plus local folders in addons.json).
const manifests = new Set();
const addonsDir = join(oldDir, "addons");
if (existsSync(addonsDir)) {
  for (const e of readdirSync(addonsDir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const f = join(addonsDir, e.name, "addon.json");
    if (existsSync(f)) manifests.add(f);
  }
}
try {
  const reg = JSON.parse(readFileSync(join(oldDir, "addons.json"), "utf8"));
  for (const rec of Object.values(reg?.addons ?? {})) {
    if (rec?.source?.kind === "local" && typeof rec.source.path === "string") {
      const f = join(rec.source.path, "addon.json");
      if (existsSync(f)) manifests.add(f);
    }
  }
} catch {
  // no registry or unreadable: the git checkouts above are the rest
}
const addonEdits = [];
for (const f of manifests) {
  let raw, j;
  try {
    raw = readFileSync(f, "utf8");
    j = JSON.parse(raw);
  } catch {
    continue;
  }
  if (!j || typeof j !== "object" || !("claudeUi" in j)) continue;
  addonEdits.push(f);
}

// 3. git config branch.<name>.claudeUiCreated -> agentDeckCreated in the known projects.
const gitIn = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
let projectDirs = [];
try {
  const pj = JSON.parse(readFileSync(join(oldDir, "projects.json"), "utf8"));
  projectDirs = Object.keys(pj?.opened ?? {}).filter((d) => {
    try {
      return statSync(d).isDirectory();
    } catch {
      return false;
    }
  });
} catch {
  projectDirs = [];
}
const gitEdits = [];
for (const cwd of projectDirs) {
  let out = "";
  try {
    out = gitIn(cwd, ["config", "--get-regexp", "^branch\\..*\\.claudeUiCreated$"]);
  } catch {
    continue;
  }
  for (const line of out.split("\n")) {
    const m = /^(branch\.(.+)\.claudeUiCreated)\s+(\S+)/.exec(line.trim());
    if (m) gitEdits.push({ cwd, branch: m[2], value: m[3] });
  }
}

// The plan.
say(`move ${oldDir} -> ${newDir}`);
for (const name of tmuxSessions) say(`tmux rename-session ${name} -> adeck_${name.slice("ccui_".length)}`);
for (const f of addonEdits) say(`addon.json ${atNew(f)}: claudeUi -> agentDeck`);
for (const g of gitEdits) say(`git config ${g.cwd}: branch.${g.branch}.claudeUiCreated -> branch.${g.branch}.agentDeckCreated`);
say(`${tmuxSessions.length} tmux session(s), ${addonEdits.length} addon manifest(s), ${gitEdits.length} git branch key(s)`);

if (dryRun) {
  say("to undo a real run:");
  console.log(`  mv "${newDir}" "${oldDir}"`);
  for (const name of tmuxSessions) console.log(`  tmux -S "${sockNew}" rename-session -t adeck_${name.slice("ccui_".length)} ${name}`);
  for (const f of addonEdits) console.log(`  # ${atNew(f)}: rename agentDeck back to claudeUi`);
  for (const g of gitEdits) console.log(`  git -C "${g.cwd}" config branch.${g.branch}.claudeUiCreated ${g.value} && git -C "${g.cwd}" config --unset branch.${g.branch}.agentDeckCreated`);
  process.exit(0);
}

// Do it. The move first: everything below reads or writes the new paths.
renameSync(oldDir, newDir);
say(`moved ${oldDir} -> ${newDir}`);
for (const name of tmuxSessions) {
  try {
    tmux(sockNew, ["rename-session", "-t", name, `adeck_${name.slice("ccui_".length)}`]);
    say(`tmux ${name} -> adeck_${name.slice("ccui_".length)}`);
  } catch (e) {
    say(`could not rename tmux session ${name}: ${e?.message ?? e}`);
  }
}
for (const f of addonEdits) {
  const p = atNew(f);
  try {
    const j = JSON.parse(readFileSync(p, "utf8"));
    const next = {};
    for (const [k, v] of Object.entries(j)) next[k === "claudeUi" ? "agentDeck" : k] = v;
    writeFileSync(p, `${JSON.stringify(next, null, 2)}\n`);
    say(`addon.json ${p}: claudeUi -> agentDeck`);
  } catch (e) {
    say(`could not patch ${p}: ${e?.message ?? e}`);
  }
}
for (const g of gitEdits) {
  try {
    gitIn(g.cwd, ["config", `branch.${g.branch}.agentDeckCreated`, g.value]);
    gitIn(g.cwd, ["config", "--unset", `branch.${g.branch}.claudeUiCreated`]);
    say(`git config ${g.cwd}: branch.${g.branch} key renamed`);
  } catch (e) {
    say(`could not patch git config in ${g.cwd}: ${e?.message ?? e}`);
  }
}
say("done. Start the new agent-deck daemon.");
