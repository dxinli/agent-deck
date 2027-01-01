// WSL distros (Windows), running Linux Docker containers and SSH hosts (ADR 0023): the Hub also serves each of them
// through the Hub of that machine: `agent-deck side --attach` (the bridge, side-attach.ts) connects the stdio of wsl.exe, docker exec or ssh to the attach
// socket of the Hub there (or first starts one), and the wire protocol runs over it without HTTP. The hub routes each
// browser request to the side that owns its session, terminal or path; one URL, one pairing, one page for every side.
// Frames are JSON lines. hub -> side: {c, o} opens virtual connection c, {c, m} a client message, {c, x} closes it;
// {db: {r, op: "open" | data | close}} streams one Hub Data endpoint connection to a Side source (ADR-0048).
// side -> hub: {ready} once listening, {c, m} a server message, {push} a Web Push payload, {db: {r, ...}} relay frames. Other stdout lines are ignored.
// Git of a WSL project the hub opened by its Windows path: hub -> side {g, git: {cwd, args, env, input?, timeout?, maxBuffer?, killTree?}} runs git in
// the side; side -> hub {g, out: <base64 stdout>, err, error?: {message, code?, killed, signal?}} answers it (`wsl-git.ts`).
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { homedir, hostname as osHostname } from "node:os";
import { join, posix } from "node:path";
import type { Readable, Writable } from "node:stream";
import { perf, type PerfSpanHandle } from "./perf.ts";
import { CHUNK_BYTES, CLI_NAMES, LOCAL_SIDE, NODE_MIN, NODE_MIN_MAJOR, TRANSFER_MAX_BYTES, TRANSFER_MAX_ENTRIES, tuiSessionOf, tuiTerminalId, type CliName, type ClientMessage, type FsChunkResult, type FsWalkResult, type MachineInfo, type PushPayload, type ServerMessage, type SettingsResult, type Settings, type SideCheck, type SideCheckFacts, type SideCheckReason, type SideDiscoveryResult, type SshAddResult, type DockerState, type SideInfo, type SideListResult, type SidePhase, type SideSetup } from "@agent-deck/protocol";
import type { BundleSource, Exec } from "./docker-side.ts";
import type { GitRunOptions, GitRunOutput, GitRunner } from "./git-runner.ts";
import { SideGone } from "./wsl-git.ts";
import { kindOf, nameOf, NOUN, sideTarget, startOptIn } from "./side-kinds.ts";
import { archOf, isDarwin, safeKey, type BundleTarget } from "./side-bundle.ts";
import { bundleParts, installMethodOf, NVM_LINE, parseTarget, sideBuild, TARGET_PROBE_LINES, TARGET_PROBE_LINES_POSIX, USABLE_NODE_FN, VER_FN, type ContainerTarget } from "./side-bundle.ts";
import { HUB_PROBE, parseHub } from "./hub-probe.ts";
import { discoverSideCandidates, handshakeCandidate, localFingerprint, type SideHandshakeResult } from "./side-handshake.ts";
import { MEDIA_PIECE_TIMEOUT_MS } from "./media.ts";
import type { Push } from "./push.ts";
import { EndpointStoreError, type DatabasesEndpointManager } from "./databases-endpoints.ts";
import { parseSideDatabasesConnection, parseSideDatabasesForget, parseSideDatabasesList } from "./databases-side.ts";
import { DB_RELAY_CHUNK_BYTES, logPrefix, MAX_SIDE_LINE_CHARS, parseHubDbFrame, parseSideFrame, schemaOverlap, SIDE_SCHEMA, type HubDbFrame, type Schema, type SideDbFrame } from "./side-frame.ts";
import { routeOf, type Route } from "./side-routes.ts";
import { createSideRequestLedger, defaultTimeoutMs, READ_TIMEOUT_MS, sideRequestPolicy } from "./side-request-ledger.ts";
import { sideSettings } from "./settings.ts";
import { shq } from "./side-util.ts";
/** Server messages that stream before the reply of their request (`reqId`): a Side's are relayed until the reply or error. */
/** Minutes the Hub that an attach started on a Side keeps running with no Hub attached, no browser and no turn (the Grace period). */
export const SIDE_GRACE_MINUTES = 30;
const STREAMED: ReadonlySet<string> = new Set(["sessions.search.result", "project.clone.progress"]);
const isStreamed = (m: ServerMessage): m is Extract<ServerMessage, { type: "sessions.search.result" | "project.clone.progress" }> => STREAMED.has(m.type);

export { MAX_SIDE_LINE_CHARS };

/** A started side process: `wsl.exe -d <distro> ...` or `docker exec -i <name> ...` (tests: an in-process side). */
export type SideProcess = { stdin: Writable; stdout: Readable; stderr: Readable; kill(): void; on(event: "exit", l: (code: number | null) => void): unknown };

/** A browser connection's view of one side. */
type Conn = { send(m: ClientMessage): void; close(): void };

/** Distro names from `wsl.exe -l -q` (UTF-16LE; UTF-8 with WSL_UTF8=1). Docker and Rancher Desktop distros are no user side. */
export function parseDistros(out: Buffer) {
  const text = out.includes(0) ? out.toString("utf16le") : out.toString("utf8");
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/^﻿/, "").trim())
    .filter((d) => d && !/^(docker-desktop|rancher-desktop)/.test(d));
}

/** What a row says when the Hub there cannot work with this one: which side is older decides the way out. */
export function mismatchMessage(label: string, m: NonNullable<SideInfo["mismatch"]>) {
  return m.remoteOlder ? `${label} runs Agent Deck ${m.remote}, this is ${m.local}: they cannot work together. Update it there; it attaches by itself afterwards.` : `${label} runs Agent Deck ${m.remote}, newer than this ${m.local}: they cannot work together. Update this Agent Deck.`;
}

/** Appended to a failed Docker start that installed with npm: why the bundle was not used. */
const fallbackNote = (s: { id: string; fallback?: string }) => (s.fallback ? `\nagent-deck used npm in the ${NOUN[kindOf(s.id) ?? "wsl"]} because ${s.fallback}.` : "");

/** A side started with the hub ("Start with Agent Deck"): `key`: the agent-deck build it last ran; `update: false`: no automatic update. */
export type SavedSide = { id: string; key?: string; update?: false; /** Configured, but "Start with Agent Deck" is off: connects only when attached at the last shutdown, never starts a Hub. */ start?: false };
/** sides.json: `{sides: [...]}`, or a legacy array of IDs (entries without a key). Anything else reads as none. */
export function parseSaved(raw: unknown): SavedSide[] {
  const rows = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray((raw as { sides?: unknown }).sides) ? (raw as { sides: unknown[] }).sides : [];
  return rows.flatMap((r): SavedSide[] => {
    const o = typeof r === "string" ? { id: r } : (r as { id?: unknown; key?: unknown; update?: unknown; start?: unknown } | null);
    if (typeof o?.id !== "string") return [];
    return [{ id: o.id, key: typeof (o as { key?: unknown }).key === "string" ? ((o as { key: string }).key) : undefined, ...((o as { update?: unknown }).update === false && { update: false as const }), ...((o as { start?: unknown }).start === false && { start: false as const }) }];
  });
}

/** The setup mode a start runs with: an automatic update (`bundleOnly`) without a usable bundle runs what is installed only (no npm). */
export const effectiveSetup = (setup: SideSetup, bundleOnly: boolean | undefined, hasBundle: boolean): SideSetup => (bundleOnly && !hasBundle ? "never" : setup);

/** A side the hub can start. */
export type SideTarget = { id: string; label: string };
export const wslSide = (distro: string) => sideTarget("wsl", distro);
export const dockerSide = (name: string) => sideTarget("docker", name);
const kindName = (id: string) => ({ docker: "Docker", ssh: "SSH", wsl: "WSL" })[kindOf(id) ?? "wsl"];
const isDocker = (id: string) => kindOf(id) === "docker";

/** Setup errors the side's start script reports as `AGENT_DECK_SETUP <code> <detail>`. */
export function setupMessage(code: string, detail: string, side: string, kind: boolean | "host" = false) {
  const host = kind === "host";
  const docker = kind === true;
  switch (code) {
    case "npm_missing":
      return `npm is not installed on ${side}. Install Node.js with npm there (e.g. nvm install ${NODE_MIN_MAJOR}), then retry.`;
    case "home_not_writable":
      return `${side} has no writable home folder: agent-deck is installed in $HOME/.local/share/agent-deck. Make the home folder writable there, then retry.`;
    case "node_missing":
      return host ? `Node.js ${NODE_MIN} or newer is not installed on ${side}. Install it there (e.g. nvm install ${NODE_MIN_MAJOR}), then retry.` : docker ? `Node.js ${NODE_MIN} or newer is not installed in ${side}. Use an image with Node.js ${NODE_MIN_MAJOR}+ (e.g. node:${NODE_MIN_MAJOR}) or install it in the container, then retry.` : `Node.js ${NODE_MIN} or newer is not installed in ${side}. Install it there (e.g. nvm install ${NODE_MIN_MAJOR}), then retry.`;
    case "node_changed":
      return `The Node.js in ${side} changed while it started. Retry: agent-deck then brings its own Node.js.`;
    case "node_old":
      return docker ? `Node.js ${detail} in ${side} is too old: ${NODE_MIN} or newer is needed. Use an image with Node.js ${NODE_MIN_MAJOR}+ (e.g. node:${NODE_MIN_MAJOR}), then retry.` : `Node.js ${detail} in ${side} is too old: ${NODE_MIN} or newer is needed. Update it there (e.g. nvm install ${NODE_MIN_MAJOR}), then retry.`;
    case "build_tools_missing":
      return `${side} needs make, python3 and g++ to build the terminal support (node-pty). Install them there (Debian/Ubuntu: apt-get install -y make python3 g++; Alpine: apk add make python3 g++), then retry.`;
    case "no_daemon":
      return `No Agent Deck runs in ${side} (its Grace period ran out). Open it again to start one; sessions resume from their transcripts.`;
    case "not_installed":
      return `agent-deck is not installed in ${side} yet. Install it first.`;
    case "unpack_tools_missing":
      return `${side} needs ${detail.trim() ? detail.trim().split(/\s+/).join(" and ") : "tar and gzip"} to unpack agent-deck. Install ${detail.trim().includes(" ") ? "them" : "it"} ${host ? "on the host" : `in the ${docker ? "container" : "distro"}`} (Debian or Ubuntu: apt-get install -y tar gzip), then retry.`;
    case "install_failed":
      return `Installing agent-deck in ${side} failed. Check its network and npm, then retry.${detail ? `\n${detail}` : ""}`;
    default:
      return `${side} could not start (${code}${detail ? ` ${detail}` : ""}).`;
  }
}

/**
 * Shell script run in the side: POSIX sh in a container (the image's environment; nvm sourced when present), bash -lic in a WSL
 * distro (nvm and PATH from .bashrc). Checks the Node.js of `engines.node`, then installs this agent-deck's package once per
 * `key` (version and build), so no registry or unpublished version matters. wsl: `source` is the Windows package folder (read
 * through /mnt; npm packs it); docker: `source` is the tarball's path in the container. Then runs it.
 */
/** The install sweep of a setup script: removes the other builds under `$root` (our own install root, never the Hub's `versions/`) except `$dir` and the build a running attach-started Hub records in `$root/.live`. */
/** The Daemon's build (install folder name `<version>-<mtime>`) is older than `hub`'s, or unknown (a Daemon of the previous build names none; unparsable names differ). */
export function isNewerBuild(hub: string, daemon: string | undefined): boolean {
  if (daemon === undefined) return true;
  const n = (b: string) => /^(\d+)\.(\d+)\.(\d+)(?:[^-]*)(?:-(\d+))?$/.exec(b)?.slice(1).map((x) => Number(x ?? 0));
  const [h, d] = [n(hub), n(daemon)];
  if (!h || !d) return hub !== daemon;
  for (let i = 0; i < 4; i++) if (h[i]! !== d[i]!) return h[i]! > d[i]!;
  return false;
}
export const SWEEP_LINE = '  live=$(cat "$root/.live" 2>/dev/null); for d in "$root"/* "$root"/.new-* "$root"/.old-*; do [ "$d" = "$dir" ] || [ "${d##*/}" = "${live##*/}" ] || rm -rf "$d"; done';
/** `runArgs`: what the installed cli runs at the end: the bridge to the Hub of that machine (`attachArgs`). */
export function setupScript(source: string, key: string, kind: "wsl" | "docker" | "ssh" = "wsl", mode: SideSetup = "needed", bundle?: SideBundle, runArgs = attachArgs(false)) {
  const docker = kind !== "wsl";
  const host = kind === "ssh";
  // never: only an installed build runs (else `not_installed`, the side stays off); force: installed again whatever is there.
  const never = mode === "never";
  if (docker && bundle && !never) return bundleScript(source, key, mode, bundle, host, runArgs);
  if (!docker && bundle?.host && !never) return wslBundleScript(key, mode, bundle, bundle.host, runArgs);
  const src = shq(source);
  return [
    "say() { printf 'AGENT_DECK_SETUP %s\\n' \"$*\"; exit 3; }",
    ...(docker ? [NVM_LINE] : []),
    USABLE_NODE_FN,
    'root="$HOME/.local/share/agent-deck/side"',
    ...(host && !never ? [HOME_CHECK] : []),
    `dir="$root/${key.replace(/[^\w.-]/g, "_")}"`,
    'cli="$dir/node_modules/agent-deck/dist/cli.js"',
    // A reattach installs nothing: it bridges from this build's install when there is one, else from the one a running attach-started Hub records in `.live`.
    ...(runArgs === attachArgs(true) ? ['[ -f "$cli" ] || { live=$(cat "$root/.live" 2>/dev/null); [ -n "$live" ] && [ -f "$live/node_modules/agent-deck/dist/cli.js" ] || say no_daemon; dir="$live"; cli="$dir/node_modules/agent-deck/dist/cli.js"; }'] : []),
    // A bundle install of this build carries its own Node.js; running it needs none in the container or distro (force reinstalls with npm: it does).
    ...(mode !== "force" ? ['if [ -x "$dir/node/bin/node" ] && [ -f "$cli" ]; then :; else'] : []),
    // The side runs on the real binary of the found node (`$n`), never on a shim.
    `  usable_node "" ${host ? "posix " : ""}|| { command -v node >/dev/null 2>&1 && say node_old "$(node -v 2>/dev/null)"; say node_missing; }`,
    ...(mode !== "force" ? ["fi"] : []),
    ...(docker && !never ? [`src=${src}`] : []),
    ...(never
      ? ['if [ ! -f "$cli" ]; then say not_installed; fi']
      : [
    mode === "force" ? "if true; then" : 'if [ ! -f "$cli" ]; then',
    docker
      ? `  [ -f "$src" ] || say install_failed "the agent-deck package was not copied in"`
      : `  src=$(wslpath -u ${src}) && [ -f "$src/dist/cli.js" ] || say install_failed "the Windows agent-deck package was not found"`,
    "  printf 'AGENT_DECK_PHASE %s\\n' installing",
    ...(host ? ["  command -v npm >/dev/null 2>&1 || say npm_missing"] : []),
    // node-pty has no Linux prebuilds: npm install compiles it.
    "  { command -v make && command -v python3 && { command -v g++ || command -v c++; }; } >/dev/null 2>&1 || say build_tools_missing",
    // Dot names: the sweep of earlier versions below ("$root"/*) never matches them.
    '  new="$root/.new-$$"; old="$root/.old-$$"',
    '  rm -rf "$new"; mkdir -p "$new" || say install_failed',
    // node-gyp downloads the Node headers unless npm_config_nodedir names a folder with include/node: use the side's own headers, only
    // when they are the running node's version (else node-gyp downloads as before). A set npm_config_nodedir stays.
    "  nd=; if [ -z \"$npm_config_nodedir\" ]; then",
    '    nv=$(node -p process.versions.node 2>/dev/null)',
    '    for c in "$(dirname "$(dirname "$(node -p process.execPath 2>/dev/null)")")" /usr /usr/local; do',
    '      h="$c/include/node/node_version.h"; [ -f "$c/include/node/node.h" ] && [ -f "$h" ] || continue',
    '      hv=$(for k in MAJOR MINOR PATCH; do sed -n "s/^#define NODE_${k}_VERSION \\([0-9][0-9]*\\).*/\\1/p" "$h" | head -n 1; done | tr \'\\n\' . | sed \'s/\\.$//\')',
    '      [ -n "$nv" ] && [ "$hv" = "$nv" ] && { nd="$c"; break; }',
    "    done",
    "  fi",
    `  out=$({ [ -z "$nd" ] || export npm_config_nodedir="$nd"; npm install --prefix "$new" ${docker ? "" : "--install-links "}--omit=dev --no-save --no-fund --no-audit --loglevel=error "$src" 2>&1 >/dev/null; }) || { rm -rf "$new"; say install_failed "$(printf '%s' "$out" | tail -n 3 | tr '\\n' ' ')"; }`,
    '  [ -f "$new/node_modules/agent-deck/dist/cli.js" ] || { rm -rf "$new"; say install_failed "the package has no dist/cli.js"; }',
    // The new install must run (node exits non-zero on a missing or unloadable dependency) before it replaces the old one.
    '  node "$new/node_modules/agent-deck/dist/cli.js" --version >/dev/null 2>&1 || { rm -rf "$new"; say install_failed "the new install does not start"; }',
    // Swap: mv onto an existing folder would move into it, so the old one moves aside first (put back if the new one cannot move in).
    '  if [ -e "$dir" ]; then mv "$dir" "$old" || { rm -rf "$new"; say install_failed "the old install could not be moved aside"; }; fi',
    '  mv "$new" "$dir" || { rm -rf "$dir" "$new"; [ -e "$old" ] && mv "$old" "$dir"; say install_failed "the new install could not be moved in"; }',
    '  rm -rf "$old"',
    // Earlier versions and builds, leftovers of killed runs.
    // A running attach-started Hub (ADR 0023) records its install folder in "$root/.live": that folder stays while it runs.
    SWEEP_LINE,
    "fi",
    ]),
    ...(docker && !never ? ['rm -f "$src" 2>/dev/null'] : []),
    ...(docker ? runDocker(runArgs) : runWsl(runArgs)),
  ].join("\n");
}

/** A Docker or SSH side's bundle (side-bundle.ts): its target and the names inside it. Darwin targets: SSH hosts only. */
export type SideBundle = {
  target: BundleTarget;
  /** Absent: the target's own Node.js runs the side (nothing of Node.js is unpacked). */
  nodeDir?: string;
  /** WSL: no tar is sent; the distro reads the host's cached parts and `dist/side` through /mnt (Windows paths). `partsId`: what the parts are (see wslBundleScript). */
  host?: { partsDir: string; sideDir: string; version: string; partsId: string };
};

/** An SSH host's install folder must be creatable: the one message when the home folder is read-only or missing. */
const HOME_CHECK = 'mkdir -p "$root" 2>/dev/null && [ -w "$root" ] || say home_not_writable';
/** Roots, then the side runs on its own Node.js when the install carries one (a bundle install), else on the container's. */
/** The cli arguments of a Side's run: the bridge between the stdio of the launching process and the attach socket of the Hub there; `--start` starts a Hub when none runs (a launch; a reattach never does). */
export const attachArgs = (attachOnly: boolean) => (attachOnly ? "side --attach" : "side --attach --start");
const runDocker = (args: string) => [
  '[ -n "$AGENT_DECK_ROOTS" ] || case "$PWD" in /|"$HOME"|"$HOME"/*) export AGENT_DECK_ROOTS="$HOME" ;; *) export AGENT_DECK_ROOTS="$HOME:$PWD" ;; esac',
  "printf 'AGENT_DECK_PHASE %s\\n' starting",
  `if [ -x "$dir/node/bin/node" ]; then exec "$dir/node/bin/node" "$cli" ${args}; fi`,
  `exec "\${n:-node}" "$cli" ${args}`,
];

/** WSL: the bridge runs on its own Node.js when the install carries one (a bundle install), else on the distro's. */
const runWsl = (args: string) => ["printf 'AGENT_DECK_PHASE %s\\n' starting", `if [ -x "$dir/node/bin/node" ]; then exec "$dir/node/bin/node" "$cli" ${args}; fi`, `exec "\${n:-node}" "$cli" ${args}`];

/** The unpack of the four parts found in `parts` (a folder: the unpacked Docker tar, or the host cache read by a WSL distro) into `$new`. */
function unpackLines(parts: string, withNode: boolean) {
  return [
    `  mkdir -p ${withNode ? '"$new/node/bin" ' : ""}"$new/node_modules" "$new/b/pty" || fail "no folder could be made in $root"`,
    ...(withNode ? [`  tar -xzf "${parts}/node.tar.gz" -C "$new/b" "$nd/bin/node" "$nd/LICENSE" 2>/dev/null && mv "$new/b/$nd/bin/node" "$new/node/bin/node" && mv "$new/b/$nd/LICENSE" "$new/node/LICENSE" || fail "Node.js could not be unpacked"`] : []),
    `  tar -xzf "${parts}/node-pty.tgz" -C "$new/b/pty" 2>/dev/null && mv "$new/b/pty/package" "$new/node_modules/node-pty" || fail "node-pty could not be unpacked"`,
    // Only this target's prebuild stays (the package also carries the other platforms' builds).
    '  for p in "$new/node_modules/node-pty/prebuilds"/*; do [ "${p##*/}" = "$tg" ] || rm -rf "$p"; done',
  ];
}

/** The common end of a bundle install: complete? starts on its own Node.js? then swap it in and sweep the other installs. `before`: lines run on `$new` first. */
function finishLines(found: boolean, before: string[] = []) {
  return [
    '  [ -f "$new/node_modules/agent-deck/dist/cli.js" ] || fail "the bundle is incomplete"',
    ...before,
    // The new install must run on its Node.js `$nb` (a missing library or a node-pty that does not load shows here) before it replaces the old one.
    // It must print a version, not only exit 0. A found Node.js that fails here is not the end: the hub starts again with its own (`node_unusable`).
    `  ver "$nb" "$new/node_modules/agent-deck/dist/cli.js" || { e=$("$nb" "$new/node_modules/agent-deck/dist/cli.js" --version 2>&1 | tail -n 2 | tr '\\n' ' '); ${found ? 'rm -rf "$new"; rm -f "$src"; say node_unusable "$e"' : 'fail "the new install does not start: $e"'}; }`,
    '  if [ -e "$dir" ]; then mv "$dir" "$old" || fail "the old install could not be moved aside"; fi',
    '  mv "$new" "$dir" || { rm -rf "$dir" "$new"; [ -e "$old" ] && mv "$old" "$dir"; say install_failed "the new install could not be moved in"; }',
    '  rm -rf "$old"',
    // A running attach-started Hub (ADR 0023) records its install folder in "$root/.live": that folder stays while it runs.
    SWEEP_LINE,
  ];
}

/** The node of a bundle install: found (`$n`, set by usable_node in the target) or the bundle's own. The arch is process.arch's name of the target; a darwin target takes a macOS Node.js (`posix`). */
const foundNodeLines = (b: SideBundle, docker: boolean) => (b.nodeDir ? [] : [...(docker ? [NVM_LINE] : []), USABLE_NODE_FN, `usable_node ${shq(archOf(b.target))}${isDarwin(b.target) ? " posix" : ""}`]);
/** Keeps an install that has a Node.js of its own (also when the target has one now) or, in found mode, runs on the found one; else installs. */
const keepCondition = (b: SideBundle) => `if [ ! -f "$cli" ] || ${b.nodeDir ? '[ ! -x "$dir/node/bin/node" ]' : '{ [ ! -x "$dir/node/bin/node" ] && [ -z "$n" ]; }'}; then`;

/**
 * Docker setup from the host-assembled bundle (`source`: the bundle tar in the container): needs sh, tar and gzip, no Node.js, npm,
 * network or build tools. Unpacks into a temp folder next to the old install (Node.js binary and license, node-pty with only this
 * target's prebuild, the side JS), checks that it starts on its own Node.js, then swaps it in like
 * the npm install. An install of this build that carries its Node.js is kept (needed); force unpacks again.
 */
function bundleScript(source: string, key: string, mode: SideSetup, b: SideBundle, host = false, runArgs = attachArgs(false)) {
  const q = shq;
  return [
    "say() { printf 'AGENT_DECK_SETUP %s\\n' \"$*\"; exit 3; }",
    'root="$HOME/.local/share/agent-deck/side"',
    ...(host && mode !== "never" ? [HOME_CHECK] : []),
    `dir="$root/${key.replace(/[^\w.-]/g, "_")}"`,
    'cli="$dir/node_modules/agent-deck/dist/cli.js"',
    `src=${q(source)}; ${b.nodeDir ? `nd=${q(b.nodeDir)}; ` : ""}tg=${q(b.target)}`,
    VER_FN,
    ...foundNodeLines(b, true),
    mode === "force" ? "if true; then" : keepCondition(b),
    ...(b.nodeDir ? [] : ['  [ -n "$n" ] || { rm -f "$src"; say node_changed; }']),
    '  [ -f "$src" ] || say install_failed "the agent-deck bundle was not copied in"',
    "  printf 'AGENT_DECK_PHASE %s\\n' installing",
    "  { command -v tar && command -v gzip; } >/dev/null 2>&1 || { rm -f \"$src\"; say unpack_tools_missing \"$(for t in tar gzip; do command -v $t >/dev/null 2>&1 || printf '%s ' $t; done)\"; }",
    '  new="$root/.new-$$"; old="$root/.old-$$"',
    b.nodeDir ? '  nb="$new/node/bin/node"' : '  nb="$n"',
    '  fail() { rm -rf "$new"; rm -f "$src"; say install_failed "$1"; }',
    '  rm -rf "$new"; mkdir -p "$new/b" || fail "no folder could be made in $root"',
    '  tar -xf "$src" -C "$new/b" 2>/dev/null || fail "the bundle could not be unpacked (is the disk full?)"',
    '  rm -f "$src"',
    ...unpackLines('$new/b', !!b.nodeDir),
    '  mv "$new/b/app" "$new/node_modules/agent-deck" || fail "the agent-deck files could not be unpacked"',
    '  rm -rf "$new/b"',
    ...finishLines(!b.nodeDir),
    "fi",
    'rm -f "$src" 2>/dev/null',
    ...runDocker(runArgs),
  ].join("\n");
}

/**
 * WSL setup from the same verified parts (the host's cache, read through /mnt: no tar is sent, nothing is copied to a temp file,
 * the host's files are never removed): needs bash, tar and gzip, no Node.js, npm, network or build tools. `parts.id` in the install
 * names the parts it was made from: when another install under `$root` has the same id and a working Node.js, its `node/` and
 * `node_modules/` (all but agent-deck) are hard-linked (cp -al) instead of unpacked, so a rebuild with the same parts takes seconds.
 * Then the side JS (`dist/side`) is copied in like assembleBundle does, started on its own Node.js and swapped in.
 */
function wslBundleScript(key: string, mode: SideSetup, b: SideBundle, h: NonNullable<SideBundle["host"]>, runArgs: string) {
  const q = shq;
  const pkg = JSON.stringify({ name: "agent-deck", version: h.version, type: "module" });
  return [
    "say() { printf 'AGENT_DECK_SETUP %s\\n' \"$*\"; exit 3; }",
    'root="$HOME/.local/share/agent-deck/side"',
    `dir="$root/${key.replace(/[^\w.-]/g, "_")}"`,
    'cli="$dir/node_modules/agent-deck/dist/cli.js"',
    `${b.nodeDir ? `nd=${q(b.nodeDir)}; ` : ""}tg=${q(b.target)}; id=${q(h.partsId)}`,
    VER_FN,
    // Another install made from the same parts, hard-linked into $new (any failure: the caller unpacks the parts). The hard links
    // assume installs are immutable: nothing writes in place inside node/ or node_modules/ after the swap (a new build is a new
    // folder), so a file shared by two installs never changes under one of them. The candidate must be complete and run.
    `reuse() { for d in "$root"/*; do [ -d "$d" ] ${mode === "force" ? '&& [ "$d" != "$dir" ] ' : ""}&& [ "$(cat "$d/parts.id" 2>/dev/null)" = "$id" ] && [ -f "$d/node_modules/agent-deck/dist/cli.js" ] && ${b.nodeDir ? '[ -x "$d/node/bin/node" ] && "$d/node/bin/node" --version >/dev/null 2>&1' : '[ ! -e "$d/node" ]'} || continue; mkdir -p "$new/node_modules" && ${b.nodeDir ? 'cp -al "$d/node" "$new/node" && ' : ""}for m in "$d"/node_modules/* "$d"/node_modules/.[!.]*; do [ -e "$m" ] || continue; [ "\${m##*/}" = agent-deck ] || cp -al "$m" "$new/node_modules/" || return 1; done && return 0; return 1; done; return 1; }`,
    ...foundNodeLines(b, false),
    mode === "force" ? "if true; then" : keepCondition(b),
    ...(b.nodeDir ? [] : ['  [ -n "$n" ] || say node_changed']),
    `  pd=$(wslpath -u ${q(h.partsDir)} 2>/dev/null) || say install_failed "the verified agent-deck parts were not found from the distro"`,
    `  sd=$(wslpath -u ${q(h.sideDir)} 2>/dev/null) && [ -f "$sd/cli.js" ] || say install_failed "the agent-deck side files were not found from the distro"`,
    "  printf 'AGENT_DECK_PHASE %s\\n' installing",
    "  { command -v tar && command -v gzip; } >/dev/null 2>&1 || say unpack_tools_missing \"$(for t in tar gzip; do command -v $t >/dev/null 2>&1 || printf '%s ' $t; done)\"",
    '  new="$root/.new-$$"; old="$root/.old-$$"',
    b.nodeDir ? '  nb="$new/node/bin/node"' : '  nb="$n"',
    '  fail() { rm -rf "$new"; say install_failed "$1"; }',
    '  rm -rf "$new"; mkdir -p "$new/b" || fail "no folder could be made in $root"',
    // The app: the side JS, its licenses and the plugins folder (dist/side without side.json), then package.json.
    `  app() { mkdir -p "$new/node_modules/agent-deck/dist" || return 1; for f in "$sd"/*.js "$sd/THIRD_PARTY_LICENSES.txt"; do [ -f "$f" ] && { cp "$f" "$new/node_modules/agent-deck/dist/" || return 1; }; done; { [ ! -d "$sd/plugins" ] || cp -R "$sd/plugins" "$new/node_modules/agent-deck/dist/"; } || return 1; printf '%s' ${shq(pkg)} > "$new/node_modules/agent-deck/package.json"; }`,
    // A reused install must start before it is trusted; if not, it is dropped and the parts are unpacked (once).
    '  reused=; if reuse && app && [ -f "$new/node_modules/agent-deck/dist/cli.js" ] && ver "$nb" "$new/node_modules/agent-deck/dist/cli.js"; then reused=1; rm -rf "$new/b"; fi',
    '  if [ -z "$reused" ]; then',
    '  rm -rf "$new"; mkdir -p "$new/b" || fail "no folder could be made in $root"',
    '  [ -f "$pd/node-pty.tgz" ] || fail "the verified agent-deck parts were not found from the distro"',
    ...unpackLines("$pd", !!b.nodeDir),
    '  rm -rf "$new/b"',
    '  app || fail "the agent-deck files could not be copied"',
    "  fi",
    ...finishLines(!b.nodeDir, ['  printf \'%s\\n\' "$id" > "$new/parts.id" || fail "the new install could not be written"']),
    "fi",
    ...runWsl(runArgs),
  ].join("\n");
}

/** Whether this agent-deck has the build a side installs: dist/cli.js (a Docker side also serves dist/web/index.html). */
export const hasBuild = (pkgDir: string, docker: boolean) => existsSync(join(pkgDir, "dist", "cli.js")) && (!docker || existsSync(join(pkgDir, "dist", "web", "index.html")));

/**
 * Read-only script for `side.check`, run where the setup script runs (same shell, same nvm): prints `AGENT_DECK_CHECK <k>=<v>` lines
 * (node, make, python3, cxx, package [wsl], writable [docker], then installed and installedKey). It never installs,
 * writes, copies, starts the side, reads a file's contents (but `daemon.json`: port, pid, version, socket path, schema, exec; no token) or prints an environment variable's value: HOME, PATH and NVM_DIR only
 * name places (a writable home folder is reported as the text $HOME).
 */
export function checkScript(key: string, kind: "wsl" | "docker" | "ssh", source = "") {
  const docker = kind !== "wsl";
  const host = kind === "ssh";
  const probe = host ? TARGET_PROBE_LINES_POSIX : TARGET_PROBE_LINES;
  return [
    "emit() { printf 'AGENT_DECK_CHECK %s=%s\\n' \"$1\" \"$2\"; }",
    ...(docker ? [NVM_LINE] : []),
    "if command -v node >/dev/null 2>&1; then emit node \"$(node -p 'process.versions.node' 2>/dev/null || echo none)\"; else emit node none; fi",
    "command -v make >/dev/null 2>&1 && emit make 1 || emit make 0",
    "command -v python3 >/dev/null 2>&1 && emit python3 1 || emit python3 0",
    "{ command -v g++ || command -v c++; } >/dev/null 2>&1 && emit cxx 1 || emit cxx 0",
    "if command -v tmux >/dev/null 2>&1; then v=$(tmux -V 2>/dev/null | head -n 1); emit tmux \"${v:-yes}\"; else emit tmux none; fi",
    "for c in claude codex pi; do if command -v $c >/dev/null 2>&1; then v=$($c --version 2>/dev/null | head -n 1); emit cli_$c \"${v:-yes}\"; else emit cli_$c none; fi; done",
    ...(docker
      ? [
          `w=; wr() { [ -d "$1" ] && [ -w "$1" ] && w="$w\${w:+,}$2"; }; wr /tmp /tmp; wr /dev/shm /dev/shm; wr "$HOME" '$HOME'; emit writable "$w"`,
          // The bundle's target (arch, libc, libstdc++) and the other items of "What this container needs".
          ...probe.slice(1),
          "for t in tar gzip git npm; do command -v $t >/dev/null 2>&1 && emit $t 1 || emit $t 0; done",
        ]
      : [
          `src=$(wslpath -u ${shq(source)} 2>/dev/null) && [ -f "$src/dist/cli.js" ] && emit package 1 || emit package 0`,
          // Same facts as a container: the bundle needs a covered target, tar and gzip.
          ...probe.slice(1),
          "for t in tar gzip git npm; do command -v $t >/dev/null 2>&1 && emit $t 1 || emit $t 0; done",
        ]),
    'root="$HOME/.local/share/agent-deck/side"',
    `dir="$root/${key.replace(/[^\w.-]/g, "_")}"`,
    '[ -x "$dir/node/bin/node" ] && emit bundled 1 || emit bundled 0',
    'if [ -f "$dir/node_modules/agent-deck/dist/cli.js" ]; then emit installed current',
    'else o=; for d in "$root"/*; do [ -d "$d" ] && [ "$d" != "$dir" ] && o="${d##*/}" && break; done',
    '  if [ -n "$o" ]; then emit installed other; emit installedKey "$o"',
    '  elif [ -d "$dir" ]; then emit installed other; emit installedKey "${dir##*/}"',
    "  else emit installed none; fi",
    "fi",
    // A live Hub there (GH-619): the one file this script reads, daemon.json.
    HUB_PROBE,
    // An SSH host may run anything: the probe of its OS tells a Windows host (not supported) from a POSIX one.
    ...(host ? ['emit os "$(uname -s 2>/dev/null)"'] : []),
  ].join("\n");
}

type Checked = {
  node?: string;
  /** A Node.js in range that the side can run on (the one rule of usable_node). */
  foundNode?: boolean;
  /** tmux version line; absent when tmux is missing. */
  tmux?: string;
  /** Supported CLIs found on the side (id -> version line); missing CLIs are absent. */
  clis?: Partial<Record<CliName, string>>;
  /** The check script reported tmux / CLI facts (an older or manually built check has none). */
  depsChecked?: boolean;
  make: boolean;
  python3: boolean;
  cxx: boolean;
  /** WSL: the Windows package is readable from the distro. */
  packageVisible?: boolean;
  /** Docker: writable folders. */
  writable?: string[];
  installed: "current" | "other" | "none";
  installedKey?: string;
  /** Docker: the container's target, tools and whether this build's install carries its own Node.js. */
  target?: ContainerTarget;
  tools?: { tar: boolean; gzip: boolean; npm: boolean; git: boolean; cxxRuntime: boolean };
  bundled?: boolean;
  /** A live Hub there that a start bridges through (GH-619). */
  hub?: { version: string };
};

/** The `AGENT_DECK_CHECK` lines of a check script's output (other lines are shell start-up noise); undefined when the script did not get to its last line. */
export function parseCheck(out: string): Checked | undefined {
  const kv = new Map<string, string>();
  for (const line of out.split(/\r?\n/)) {
    const m = /^AGENT_DECK_CHECK ([a-zA-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) kv.set(m[1]!, m[2]!.trim());
  }
  const inst = kv.get("installed");
  if (inst !== "current" && inst !== "other" && inst !== "none") return undefined;
  const node = kv.get("node");
  const flag = (k: string) => kv.get(k) === "1";
  const hub = parseHub(out);
  const tmux = kv.get("tmux");
  const depsChecked = kv.has("tmux") || CLI_NAMES.some((c) => kv.has(`cli_${c}`));
  const clis: Partial<Record<CliName, string>> = {};
  for (const c of CLI_NAMES) {
    const v = kv.get(`cli_${c}`);
    if (v && v !== "none") clis[c] = v;
  }
  return {
    ...(node && node !== "none" && { node }),
    ...(kv.has("foundnode") && { foundNode: flag("foundnode") }),
    ...(tmux && tmux !== "none" && { tmux }),
    ...(depsChecked && { clis, depsChecked: true }),
    make: flag("make"),
    python3: flag("python3"),
    cxx: flag("cxx"),
    ...(kv.has("package") && { packageVisible: flag("package") }),
    ...(kv.has("writable") && { writable: kv.get("writable")!.split(",").filter(Boolean) }),
    installed: inst,
    ...(kv.get("installedKey") && { installedKey: kv.get("installedKey") }),
    ...(kv.has("arch") && { target: parseTarget(out), tools: { tar: flag("tar"), gzip: flag("gzip"), npm: flag("npm"), git: flag("git"), cxxRuntime: flag("cxxrt") } }),
    ...(kv.has("bundled") && { bundled: flag("bundled") }),
    ...(hub && { hub: { version: hub.version } }),
  };
}

/** The user's next step for a blocked check, in plain words (same source as `setupMessage`). `side`: the label; `detail`: a version, a name or a short reason. */
export function checkMessage(reason: SideCheckReason, side: string, o: { docker?: boolean; detail?: string; name?: string; noun?: string } = {}) {
  const d = o.detail ?? "";
  switch (reason) {
    case "gone":
      return `${side} no longer exists. Pick another container.`;
    case "not_running":
      return `${side} is not running. Start it${o.name ? ` (docker start ${o.name})` : ""}, then check again.`;
    case "unreachable":
      return `${side} could not be reached${d ? `: ${d}` : ""}. Make sure it is available, then check again.`;
    case "no_build":
      return "This version of Agent Deck has no complete build yet. Wait for a running build to finish, or run npm start, then check again.";
    case "package_unreadable":
      return `${side} cannot read the agent-deck files on Windows. Wait for a running build to finish, then check again.`;
    case "tmux_missing":
      return `${side} has no tmux. Install tmux there (Debian or Ubuntu: apt-get install -y tmux), then check again.`;
    case "cli_missing":
      return `${side} has no supported CLI (claude, codex or pi). Install one of them there, then check again.`;
    case "node_missing":
      return o.docker ? `Node.js is not installed in ${side}. Use an image with Node.js ${NODE_MIN} or newer (for example node:${NODE_MIN_MAJOR}), or install it in the container. Then check again.` : `Node.js is not installed in ${side}. Install version ${NODE_MIN} or newer there (for example nvm install ${NODE_MIN_MAJOR}). Then check again.`;
    case "node_old":
      return o.docker ? `Node.js ${d} in ${side} is too old. Version ${NODE_MIN} or newer is needed. Use an image with Node.js ${NODE_MIN} or newer (for example node:${NODE_MIN_MAJOR}). Then check again.` : `Node.js ${d} in ${side} is too old. Version ${NODE_MIN} or newer is needed. Update it there (for example nvm install ${NODE_MIN_MAJOR}). Then check again.`;
    case "build_tools_missing":
      return `${side} needs ${d || "make, python3 and g++"} to install the terminal support. Install ${d ? "it" : "them"} there (Debian or Ubuntu: apt-get install -y make python3 g++; Alpine: apk add make python3 g++). Then check again.`;
    case "unpack_tools_missing":
      return `${side} needs ${d || "tar and gzip"} to unpack agent-deck. Install ${d.includes(" and ") || !d ? "them" : "it"} in the ${o.noun ?? (o.docker ? "container" : "distro")} (Debian or Ubuntu: apt-get install -y tar gzip). Then check again.`;
    case "npm_missing":
      return `npm is not installed on ${side}. Install Node.js with npm there (for example nvm install ${NODE_MIN_MAJOR}). Then check again.`;
    case "windows_host":
      return `${side}: Windows SSH hosts are not supported yet.`;
    case "no_writable_path":
      if (o.noun === "host") return `${side} has no writable home folder: agent-deck is installed in $HOME/.local/share/agent-deck (a writable /tmp does not help). Make the home folder writable there, then check again.`;
      return `${side} has no folder agent-deck can be put in: /tmp, /dev/shm and the home folder are read-only. Start the container with a writable /tmp (docker run --tmpfs /tmp), then check again.`;
    case "check_failed":
      return `The check of ${side} did not finish${d ? `: ${d}` : ""}. Check again.`;
  }
}

/**
 * The verdict for a side that runs: first hard blocks (no build, Node.js, and only when an install is needed: no writable folder,
 * build tools, the package unreadable), then an installed side, then install or update. `cpUsable` (Docker): whether `docker cp` can write; with a writable folder one of the two copies the package in.
 */
export function verdictOf(o: { key: string; label: string; kind: "wsl" | "docker" | "ssh"; noun?: string; name?: string; build: boolean; checked: Checked; cpUsable?: boolean; install?: { method: "bundle" | "npm"; reason?: string }; network?: boolean }): SideCheck {
  const { checked: c, key, label } = o;
  const docker = o.kind === "docker";
  const bundleInstall = o.install?.method === "bundle";
  const nodeOk = c.node ? !!c.foundNode : undefined;
  const facts: SideCheckFacts = {
    reachable: true,
    ...(docker && { running: true }),
    ...(c.node && { node: c.node, nodeOk }),
    buildTools: { make: c.make, python3: c.python3, cxx: c.cxx },
    installed: c.installed,
    ...(c.installedKey && { installedKey: c.installedKey }),
    ...(c.writable && { writable: c.writable }),
    ...(c.target && { target: { arch: c.target.arch, libc: c.target.libc, ...(c.target.glibc && { glibc: c.target.glibc }), ...(c.target.os && { os: c.target.os }) } }),
    ...(o.install && { install: o.install }),
    ...(c.tools && { tools: c.tools }),
    ...(o.network !== undefined && { network: o.network }),
    ...(c.bundled !== undefined && { bundled: c.bundled }),
    ...(c.hub && { hub: c.hub }),
    ...(c.tmux && { tmux: c.tmux }),
    ...(c.clis && { clis: c.clis }),
  };
  // A Node.js or build-tools block on the npm path says why the bundle is not used.
  const why = o.install?.method === "npm" && o.install.reason ? ` (agent-deck installs with npm here: ${o.install.reason}.)` : "";
  // A Side runs TUI Sessions only with tmux and at least one supported CLI (ADR-0048).
  const blocked = (reason: SideCheckReason, detail?: string): SideCheck => ({ verdict: "blocked", reason, message: checkMessage(reason, label, { docker, detail, name: o.name, noun: o.noun }) + (reason === "node_missing" || reason === "node_old" || reason === "build_tools_missing" ? why : ""), key, facts });
  if (!c.tmux) return blocked("tmux_missing");
  if (!c.clis || Object.keys(c.clis).length === 0) return blocked("cli_missing");
  // A bridge through the Hub there needs no build, Node.js or build tools of ours.
  if (c.hub) return { verdict: "installed", key, facts };
  const needsInstall = c.installed !== "current";
  // The container's Node.js matters only when the side runs on it: not for a bundle install, nor for an installed build that carries its own.
  // An installed build on a bundle target is not blocked when its Node.js is gone: the start installs the pinned one.
  const ownNode = bundleInstall || (!needsInstall && !!c.bundled);
  if (!o.build) return blocked("no_build");
  if (!ownNode && !c.node) return blocked("node_missing");
  if (!ownNode && !nodeOk) return blocked("node_old", c.node);
  if (needsInstall) {
    if (((docker && o.cpUsable === false) && c.writable && c.writable.length === 0) || (o.kind === "ssh" && c.writable && !c.writable.includes("$HOME"))) return blocked("no_writable_path");
    if (bundleInstall) {
      const gone = [c.tools && !c.tools.tar && "tar", c.tools && !c.tools.gzip && "gzip"].filter(Boolean) as string[];
      if (gone.length) return blocked("unpack_tools_missing", gone.join(" and "));
    } else {
      if (o.kind === "ssh" && c.tools && !c.tools.npm) return blocked("npm_missing");
      const missing = [!c.make && "make", !c.python3 && "python3", !c.cxx && "g++"].filter(Boolean) as string[];
      if (missing.length) return blocked("build_tools_missing", missing.join(", "));
    }
    if (!docker && c.packageVisible === false) return blocked("package_unreadable");
  }
  if (c.installed === "current") return { verdict: "installed", key, facts };
  const verdict = c.installed === "other" ? "update" : "install";
  return { verdict, message: verdict === "update" ? `${label} has an older agent-deck. Update it to use it with this one.` : `agent-deck is not installed in ${label}. Install it to use it.`, key, facts };
}

/** A blocked verdict for a side that could not be asked (no answer, gone, not running). */
export const blockedCheck = (key: string, label: string, reason: SideCheckReason, o: { docker?: boolean; detail?: string; name?: string; noun?: string; reachable?: boolean; running?: boolean } = {}): SideCheck => ({
  verdict: "blocked",
  reason,
  message: checkMessage(reason, label, o),
  key,
  facts: { reachable: o.reachable ?? false, ...(o.running !== undefined && { running: o.running }), installed: "none" },
});

/** WSL: runs the check script in the distro (`wsl.exe` boots a stopped distro, nothing else changes). */
export async function checkWslSide(o: { distro: string; pkgDir: string; key: string; exec: Exec; timeoutMs?: number; bundle?: BundleSource }): Promise<SideCheck> {
  const label = wslSide(o.distro).label;
  const r = await o.exec("wsl.exe", wslArgs(o.distro, checkScript(o.key, "wsl", o.pkgDir)), o.timeoutMs ?? 30_000);
  const checked = parseCheck(r.stdout);
  if (!checked) {
    const err = r.stderr.replace(/\0/g, "").trim().split(/\r?\n/).slice(-2).join(" ").trim();
    return blockedCheck(o.key, label, r.code === null ? "unreachable" : "check_failed", { detail: r.code === null ? err || "no answer in time" : err || `exit code ${r.code}` });
  }
  // The install method follows the distro's target and whether this build has dist/side (the bundle's JS), like a container's.
  const m = installMethodOf(checked.target, !!sideBuild(o.pkgDir), "distro");
  return verdictOf({ key: o.key, label, kind: "wsl", build: hasBuild(o.pkgDir, false), checked, install: m.method === "bundle" ? { method: "bundle", ...(o.bundle && { parts: bundleParts(o.bundle, m) }) } : m });
}

/** Arguments for wsl.exe: the script travels base64-encoded (no quotes or newlines in the Windows command line) and is sourced. */
export const wslArgs = (distro: string, script: string) => ["-d", distro, "--exec", "bash", "-lic", `. <(echo ${Buffer.from(script).toString("base64")} | base64 -d)`];

/** Arguments for docker.exe: the script is one argv item for `sh -c` (no shell on the host; the image's environment, not a login shell). */
export const dockerExecArgs = (name: string, script: string) => ["exec", "-i", name, "sh", "-c", script];

/** `onPush` of the hub: a side's push goes to the user's browsers or desktop; a failure is logged, never an unhandled rejection. */
export const forwardSidePush = (push: Pick<Push, "send">) => (p: PushPayload) => void push.send(p).catch((e) => console.error("push from a side failed:", (e as Error).message));

/**
 * Calls `onLine` for each complete line of `stream`. A line longer than `max` characters is dropped (`onTooLong` once, with its
 * length so far when the cap was hit): it is never buffered beyond `max`, the next line is read normally.
 */
function lines(stream: Readable, onLine: (line: string) => void, max = Infinity, onTooLong?: () => void) {
  // A long line spanning many chunks is kept as pieces and joined once at its newline: `rest + tail` per chunk copied
  // the growing prefix quadratically (a side's 128 MiB base64 git output).
  let rest: string[] = [];
  let restLen = 0;
  let skipping = false;
  stream.setEncoding("utf8");
  stream.on("data", (d: string) => {
    let from = 0;
    let nl: number;
    while ((nl = d.indexOf("\n", from)) !== -1) {
      const part = d.slice(from, nl);
      from = nl + 1;
      if (skipping) {
        skipping = false;
        continue;
      }
      let line: string;
      if (rest.length) {
        rest.push(part);
        line = rest.join("");
        rest = [];
        restLen = 0;
      } else line = part;
      if (line.length > max) onTooLong?.();
      else onLine(line);
    }
    // No newline left: the tail is the start (or continuation) of the next line.
    if (skipping || from === d.length) return;
    const tail = from === 0 ? d : d.slice(from);
    rest.push(tail);
    restLen += tail.length;
    if (restLen > max) (skipping = true), (rest = []), (restLen = 0), onTooLong?.();
  });
}

/** The raw JSON text of a side `{c,m}` message line (undefined for another shape): lets identical broadcast lines share one Hub serialization. */
function rawMessageText(line: string): string | undefined {
  const m = /^\{"c":\d+,"m":/.exec(line);
  if (!m || !line.endsWith("}")) return undefined;
  return line.slice(m[0].length, -1);
}

/** Bounded shared-serialization LRU for Side broadcasts (`withSide` applied once per unique raw message across browser routers). */
const sideEventCache = new Map<string, string>();
let sideEventCacheChars = 0;
const SIDE_EVENT_CACHE_MAX_ENTRIES = 64;
const SIDE_EVENT_CACHE_MAX_CHARS = 4 * 1024 * 1024;
const SIDE_EVENT_CACHE_MAX_KEY = 512 * 1024;
function serializedSideEvent(id: string, rawM: string, msg: ServerMessage): string {
  if (rawM.length > SIDE_EVENT_CACHE_MAX_KEY) return JSON.stringify(msg);
  const key = `${id}\0${rawM}`;
  const hit = sideEventCache.get(key);
  if (hit !== undefined) {
    sideEventCache.delete(key);
    sideEventCache.set(key, hit);
    return hit;
  }
  const data = JSON.stringify(msg);
  sideEventCache.set(key, data);
  sideEventCacheChars += key.length + data.length;
  while (sideEventCache.size > SIDE_EVENT_CACHE_MAX_ENTRIES || sideEventCacheChars > SIDE_EVENT_CACHE_MAX_CHARS) {
    const first = sideEventCache.entries().next().value as [string, string] | undefined;
    if (!first) break;
    sideEventCache.delete(first[0]);
    sideEventCacheChars -= first[0].length + first[1].length;
  }
  return data;
}

/** Unflushed bytes allowed on a Side pipe direction before large data frames wait for drain (ADR 0053 / ticket 236). */
export const SIDE_PIPE_MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
/** Hard cap of small control frames queued while a Side pipe is backpressured. */
export const SIDE_CONTROL_QUEUE_MAX = 1000;
/** How long a Side pipe may stay blocked without draining before it is failed (triggers the existing reconnect). */
export const SIDE_PIPE_NO_DRAIN_MS = 30_000;
/** Longest raw git stdout a Side forwards in one frame; over it answers a small `too_large` error frame. */
export const SIDE_GIT_MAX_STDOUT_BYTES = 16 * 1024 * 1024;

type PipeFrameKind = "control" | "data";
type PipeWriter = {
  write(line: string, kind: PipeFrameKind): void;
  bufferedBytes(): number;
  blocked(): boolean;
  subscribe(cb: (blocked: boolean) => void): () => void;
  dispose(): void;
};

/** Hub -> Side frames that carry file chunks, uploads or git input: held behind drain during backpressure. */
const LARGE_CLIENT_FRAME_TYPES: ReadonlySet<string> = new Set(["fs.write", "fs.writeChunk", "fs.upload", "machine.write", "machine.writeChunk", "machine.copy", "fs.replace", "machine.replace", "tui.imagePaste"]);

function sideFrameKind(frame: object, line: string): PipeFrameKind {
  const f = frame as { g?: unknown; db?: { data?: unknown }; m?: { type?: unknown } };
  if (f.g !== undefined) return "data";
  if (f.db && typeof f.db === "object" && typeof f.db.data === "string") return "data";
  if (line.length > 128 * 1024) return "data";
  const t = f.m && typeof f.m === "object" ? f.m.type : undefined;
  if (typeof t === "string" && LARGE_CLIENT_FRAME_TYPES.has(t)) return "data";
  return "control";
}

/**
 * A bounded line writer for one direction of a Side pipe (ADR 0052/0053, ticket 236). It never lets the Node stream
 * buffer or its own pending queues grow without bound: data frames wait for `drain`/capacity, small control frames
 * keep priority with their own hard cap, and a pipe that stops draining for `noDrainMs` fails through `onFail`.
 */
function createPipeWriter(stream: Writable, o: { maxBufferedBytes: number; noDrainMs: number; controlQueueMax: number; onFail: (why: string) => void }): PipeWriter {
  const maxBytes = Math.max(1, Math.floor(o.maxBufferedBytes));
  const noDrainMs = Math.max(0, o.noDrainMs);
  const controlMax = Math.max(1, Math.floor(o.controlQueueMax));
  type Item = { line: string; bytes: number };
  const controls: Item[] = [];
  const data: Item[] = [];
  let queuedBytes = 0;
  let needDrain = false;
  let disposed = false;
  let failed = false;
  let stallSince = 0;
  let lastWl = -1;
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastBlocked = false;
  const subs = new Set<(b: boolean) => void>();
  const wl = () => stream.writableLength ?? 0;
  const total = () => wl() + queuedBytes;
  const isBlocked = () => failed || needDrain || total() >= maxBytes;
  const stalled = () => !disposed && !failed && (needDrain || controls.length > 0 || data.length > 0);
  const emit = () => {
    const b = isBlocked();
    if (b === lastBlocked) return;
    lastBlocked = b;
    for (const cb of [...subs]) {
      try {
        cb(b);
      } catch {
        // A listener must not break the pipe.
      }
    }
  };
  const clearTimer = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };
  const stop = () => {
    clearTimer();
    stream.off("drain", onDrain);
    stream.off("error", onError);
    stream.off("close", onClose);
  };
  function fail(why: string): void {
    if (failed || disposed) return;
    failed = true;
    controls.length = 0;
    data.length = 0;
    queuedBytes = 0;
    stop();
    o.onFail(why);
  }
  function ensureTimer(): void {
    if (timer !== undefined || disposed || failed) return;
    timer = setInterval(tick, 10);
    timer.unref?.();
  }
  function startStall(): void {
    if (stallSince !== 0) return;
    stallSince = Date.now();
    lastWl = wl();
    ensureTimer();
  }
  function progress(): void {
    const cur = wl();
    if (cur !== lastWl) {
      lastWl = cur;
      stallSince = Date.now();
      ensureTimer();
    }
  }
  function tick(): void {
    if (disposed || failed) return;
    progress();
    pump();
    if (!stalled()) return;
    if (noDrainMs === 0 || Date.now() - stallSince >= noDrainMs) fail(`did not drain within ${noDrainMs}ms`);
  }
  function pump(): void {
    while (!disposed && !failed) {
      const q = controls.length > 0 ? controls : data;
      if (q.length === 0) break;
      const item = q[0]!;
      const cur = wl();
      const isControl = q === controls;
      // Small control frames may pass queued data while the stream still has budget; data waits for drain/capacity.
      if (!isControl && needDrain) break;
      if (cur > 0 && cur + item.bytes > maxBytes) break;
      q.shift();
      queuedBytes -= item.bytes;
      startStall();
      let ok = true;
      try {
        ok = stream.write(item.line);
      } catch {
        fail("stream write failed");
        return;
      }
      if (!ok) needDrain = true;
      if (!isControl && !ok) break;
    }
    if (stalled()) startStall();
    else {
      clearTimer();
      stallSince = 0;
      lastWl = -1;
    }
    emit();
  }
  function onDrain(): void {
    if (disposed || failed) return;
    needDrain = false;
    stallSince = Date.now();
    lastWl = wl();
    pump();
  }
  function onError(): void {
    fail("stream error");
  }
  function onClose(): void {
    if (!disposed) fail("stream closed");
  }
  stream.on("drain", onDrain);
  stream.on("error", onError);
  stream.on("close", onClose);
  return {
    write(line, kind) {
      if (disposed || failed) return;
      const item: Item = { line, bytes: Buffer.byteLength(line) };
      if (kind === "control") {
        controls.push(item);
        queuedBytes += item.bytes;
        pump();
        if (controls.length > controlMax) fail("control queue overflow");
        return;
      }
      if (queuedBytes + item.bytes > maxBytes && !(data.length === 0 && controls.length === 0 && queuedBytes === 0)) {
        fail("data queue overflow");
        return;
      }
      data.push(item);
      queuedBytes += item.bytes;
      pump();
    },
    bufferedBytes: total,
    blocked: isBlocked,
    subscribe(cb) {
      subs.add(cb);
      try {
        cb(isBlocked());
      } catch {
        // Ignore listener failures.
      }
      return () => void subs.delete(cb);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      controls.length = 0;
      data.length = 0;
      queuedBytes = 0;
      subs.clear();
      stop();
    },
  };
}

type GitCall = { ok: (o: GitRunOutput) => void; fail: (e: Error) => void; timer: NodeJS.Timeout };
type DbRelayEntry = { frame: (f: SideDbFrame) => void; fail: (message: string) => void };
type SideRelayEntry = { closed: boolean; done: boolean; opened: boolean; socket?: Socket; pending: Buffer[]; pendingBytes: number; inputPaused?: boolean; outputPaused?: boolean };
type Side = SideInfo & { /** GH-523: the side has a session running or waiting for the user (its `running` frame). */ running?: boolean; proc?: SideProcess; starting?: Promise<void>; conns: Map<number, (m: ServerMessage, rawM?: string) => void>; gits: Map<number, GitCall>; killTree?: boolean; writer?: ReturnType<typeof createPipeWriter>; /** The pipe was failed (protocol error or no-drain timeout): ignore late writes until the next process. */ pipeFailed?: boolean; stdoutPaused?: number; /** `reconnecting`: when the pipe dropped, and the attach tries since. */ lost?: { at: number; tries: number }; /** `updateRemote` runs: a mismatch or an ended pipe is not final, the Hub there is replaced and this Hub attaches again. */ updatingRemote?: boolean; /** Counts the ready frames of this Side (an update waits for the next one). */ gen?: number; /** The Hub there was started by an attach (its `ready` frame): only such a Hub gets this Hub's settings and its Grace period. */ startedBy?: "attach"; beat?: ReturnType<typeof setInterval>; /** Removed from the Hub while a process was running: its late exit is ignored. */ removed?: boolean };

let nextGit = 0;


/** Longest wait for one side's list when the hub looks up an unlisted session ID (GH-328). */
export const LOOKUP_TIMEOUT_MS = 5_000;

/** A path a side may claim as a cwd: absolute, normalized, no trailing slash (GH-320: other spellings slip past prefix checks). */
const canonical = (p: string) => p.startsWith("/") && !p.includes("\0") && posix.normalize(p) === p && (p === "/" || !p.endsWith("/"));
/** `p` is `dir` or inside it (POSIX). */
const within = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith("/") ? dir : dir + "/");

/**
 * The WSL and Docker sides of a daemon. `spawn` starts a side process for a side ID; `saved`/`save`: the sides started before
 * (they start again with the daemon, so their projects are back after a restart). `onChange`: a side's state changed.
 */
export function createSides(opts: {
  /** Static sides (WSL distros). */
  targets: SideTarget[];
  /** `install`: a Docker start says how it installs: the bundle, or npm in the container and why (`fallback`). */
  spawn: (id: string, o: { setup: SideSetup; /** Attach to the Hub that runs there only; never install or start one. */ attach?: boolean; /** Run `agent-deck update` there instead of the bridge. */ run?: "update"; phase: (p: SidePhase) => void; /** The Node.js found there did not start agent-deck: use the pinned one. */ pinned?: boolean; /** Install from the bundle only: when it is not usable the side runs what is installed (setup never), no npm. */ bundleOnly?: boolean; install?: (i: { bundle: true } | { fallback: string }) => void }) => SideProcess | Promise<SideProcess>;
  /** Writes an SSH host to the ssh config from an `ssh ...` command (`ssh.add`): resolves with the alias; throws the reason. Absent: no ssh on this machine. */
  addSshHost?: (command: string, alias?: string) => string;
  /** Read-only look at a side that is not running (`side.check`); this agent-deck's build key is `key`. */
  check?: (id: string) => Promise<SideCheck>;
  /** Settings Side discovery (ADR-0048): raw candidates probed on demand by `side.discover`; never added to the normal side list. */
  candidates?: () => Promise<SideTarget[]>;
  /** Read-only handshake of a candidate id (ADR-0048); undefined when unreachable. Default: the built-in read-only probe. */
  handshake?: (id: string) => Promise<SideHandshakeResult | undefined>;
  /** This Hub's machine fingerprint for Self filtering; default: digest of the Hub's own platform, hostname and machine id. */
  selfFingerprint?: () => Promise<string | undefined>;
  key?: () => string;
  /** Longest a check may take (default 30 s: a stopped WSL distro boots). */
  checkMs?: number;
  /** Label of this daemon's own side (default "Windows"). */
  localLabel?: string;
  /** This Hub's own hostname, shown as a hint next to the local entry (`SideInfo.hostname`). */
  localHostname?: string;
  /** This daemon's own machine facts (platform, HOME, canonical roots) for the Filesystem tab / HOME Terminal (ADR 0015). */
  localMachine?: MachineInfo;
  /** Dynamic sides (Docker containers), called by refresh(); never rejects (returns [] on failure). */
  discover?: () => Promise<SideTarget[]>;
  /** A kind's own wording for a Side process that ended before or after ready (SSH: why the login or host failed); undefined: the generic message. */
  exitMessage?: (id: string, code: number | null, stderr: string) => string | undefined;
  /** The Docker engine state found by the last discover() (Settings discovery and saved Docker Side polling); undefined: unknown yet or no docker command. */
  dockerState?: () => DockerState | undefined;
  /** Minimum ms between two discover() runs (default 5000; tests 0). */
  discoverMs?: number;
  onPush?: (p: PushPayload) => void;
  saved?: SavedSide[];
  save?: (sides: SavedSide[]) => void;
  /** Wait before restart 1, 2, 3 after an exit of a ready side (default 2 s, 10 s, 60 s; a 4th exit within 10 min is an error). */
  restartMs?: number[];
  /** Wait before attach try 1, 2, 3 ... of a dropped pipe; the last repeats (default 2 s, 5 s, 15 s, 30 s). */
  reconnectMs?: number[];
  /** The Sides that were attached when this Hub last ran (`side-attached.json`): the only ones a Hub start attaches to unless "Start with Agent Deck" is on. */
  attached?: { read(): string[] | undefined; write(ids: string[]): void };
  /** This agent-deck's version: the local half of a version mismatch with the Hub of a Side. */
  version?: string;
  /** Wait before the one retry of a failed auto start (default 30 s). */
  retryMs?: number;
  /** Period of the discover while a saved Docker side is not running (default 30 s). */
  pollMs?: number;
  /** Local paths can be POSIX too (Linux, macOS): an unknown POSIX path then stays local. */
  posixLocal?: boolean;
  /** Folders that are this computer's whatever a side says (hub home and roots, POSIX hub); default: the home folder when posixLocal. */
  localDirs?: string[];
  /** Whether the hub has this path (default: the file system when posixLocal, else never). A side never claims an existing folder inside a local dir (GH-328). */
  localPathExists?: (p: string) => boolean;
  /** Period of the heartbeat of a pipe (default 15 s). */
  heartbeatMs?: number;
  /** Longest line a side may write (default MAX_SIDE_LINE_CHARS; tests lower it). */
  maxLineChars?: number;
  /** Unflushed bytes allowed on a Side's stdin before large data frames wait for drain (default 16 MiB). */
  pipeMaxBufferedBytes?: number;
  /** How long a Side's stdin may stay blocked without draining before the pipe is failed (default 30 s). */
  pipeNoDrainMs?: number;
  /** Hard cap of small control frames held while a Side's stdin is backpressured (default 1,000). */
  controlQueueMax?: number;
}) {
  const sides = new Map<string, Side>(opts.targets.map((t) => [t.id, { ...t, state: "off", conns: new Map(), gits: new Map() }]));
  const staticIds = new Set(opts.targets.map((t) => t.id));
  /** Candidates identified as Self (ADR-0048): never listed, started or managed as a Side. */
  const selfSides = new Set<string>();
  /** Ids handed out by Settings discovery / ssh.add: check / start may name them before they are configured. */
  const candidateIds = new Set<string>();
  /** Last blocked check result per side (shown in Settings while it stays off). */
  const blockedChecks = new Map<string, NonNullable<SideInfo["blocked"]>>();
  /** Ids that discovery has listed (targets are known from the start): dynamic Configured Sides (Docker, SSH) stay `missing` until then. */
  const discovered = new Set<string>(staticIds);
  const needsDiscover = (id: string) => (kindOf(id) === "docker" || kindOf(id) === "ssh") && !!opts.discover;
  const localDirs = (opts.localDirs ?? (opts.posixLocal ? [homedir()] : [])).map((p) => posix.normalize(p).replace(/(.)\/+$/, "$1")).filter(canonical);
  const routers = new Set<Router>();
  const changeListeners = new Set<() => void>();
  const changed = () => changeListeners.forEach((l) => l());
  const runningListeners = new Set<() => void>();
  let nextConn = 1;
  let nextDbRelay = 0;
  /** Hub Data endpoint relays in flight per Side id (ADR-0048), keyed by the Side pipe relay id. */
  const dbRelays = new Map<string, Map<number, DbRelayEntry>>();
  const relaysOf = (id: string) => dbRelays.get(id) ?? dbRelays.set(id, new Map()).get(id)!;
  const failDbRelays = (id: string, message: string) => {
    for (const entry of dbRelays.get(id)?.values() ?? []) entry.fail(message);
    dbRelays.delete(id);
  };
  /** Sides with "Start with Agent Deck" on: they start again with the next daemon start (a saved ID not seen yet stays saved). */
  const saved = new Map((opts.saved ?? []).map((e) => [e.id, e]));
  const persist = () => opts.save?.([...saved.values()]);
  let closing = false;
  /**
   * Sides attached at the last shutdown. Added on ready; removed when the Side ends on purpose (no Hub, mismatch, lost for good);
   * kept on Hub close, a dropped pipe and an unreachable host.
   */
  const attached = new Set(opts.attached?.read() ?? [...saved.keys()].filter((id) => saved.get(id)?.start !== false));
  /** Configured Sides: static targets, saved records (including legacy ones) and attached records. Only these are listed and routable. */
  const configured = new Set<string>([...staticIds, ...saved.keys(), ...attached]);
  /** Makes or finds the runtime entry of a known side ID; undefined for an unknown kind. */
  function ensure(id: string): Side | undefined {
    const existing = sides.get(id);
    if (existing) return existing;
    const k = kindOf(id);
    if (!k) return undefined;
    const s: Side = { ...sideTarget(k, nameOf(id)), state: "off", conns: new Map(), gits: new Map() };
    sides.set(id, s);
    return s;
  }
  const setAttached = (id: string, on: boolean) => {
    if (on) configured.add(id);
    if (closing || attached.has(id) === on) return;
    on ? attached.add(id) : attached.delete(id);
    opts.attached?.write([...attached]);
  };
  /** Started again once per daemon run. */
  const autoTried = new Set<string>();
  /** One pending timer per side: a restart after an exit, or the retry of a failed auto start. */
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const later = (id: string, ms: number, f: () => void) => {
    clearTimeout(timers.get(id));
    if (closing) return;
    const t = setTimeout(() => (timers.delete(id), f()), ms);
    t.unref();
    timers.set(id, t);
  };
  const restartMs = opts.restartMs ?? [2_000, 10_000, 60_000];
  const reconnectMs = opts.reconnectMs ?? [2_000, 5_000, 15_000, 30_000];
  /** Times of each side's exits within the last 10 minutes. */
  const exits = new Map<string, number[]>();
  /**
   * Starts a Configured Side the way the hub run left it: the build it last ran (or no automatic update): only what is installed;
   * another build: installed from the bundle only (no npm: the side then stays off and offers Update). A failure is retried once after `retryMs`, except a setup error the side reports (it waits for Retry).
   */
  const startSaved = (id: string, retried = false) => {
    const e = saved.get(id);
    if (closing) return;
    const on = !!e && e.start !== false;
    if (!on) {
      // "Start with Agent Deck" off: only a Side attached at the last shutdown is attached again; no Hub is started.
      if (attached.has(id)) start(id, "never", undefined, undefined, true).catch(() => {});
      return;
    }
    const same = (e.key !== undefined && e.key === opts.key?.()) || e.update === false;
    // "Start with Agent Deck" on is the owner's opt-in: the Side is connected and a Hub is started there when none runs (launch, not attach-only).
    start(id, same ? "never" : "needed", undefined, !same, undefined).catch((err) => {
      // Blocked (tmux / no CLI): stays off in Settings with its reason, waits for Retry.
      if ((err as { blocked?: boolean }).blocked) return;
      console.error(`starting ${id} failed:`, (err as Error).message);
      // A setup error is a fault the user fixes ("... then retry"): it waits for Retry. node_changed is transient: it keeps the one retry.
      const setup = (err as { setup?: string }).setup;
      if (!retried && !closing && sides.get(id)?.state === "error" && (!setup || setup === "node_changed")) later(id, opts.retryMs ?? 30_000, () => startSaved(id, true));
    });
  };
  const autoStart = (id: string) => {
    if (!(saved.has(id) || attached.has(id)) || autoTried.has(id)) return;
    if (!sides.has(id) || (needsDiscover(id) && !discovered.has(id))) return;
    autoTried.add(id);
    // A saved Side that needs tmux / a supported CLI stays off (blocked in Settings) until the dependency is fixed.
    if (opts.check) {
      void probe(id).then(
        (c) => {
          if (c.verdict === "blocked" && (c.reason === "tmux_missing" || c.reason === "cli_missing")) return;
          startSaved(id);
        },
        () => startSaved(id),
      );
      return;
    }
    startSaved(id);
  };
  /** After an exit of a ready side: restart (`starting`) after the next wait, or false when it exited too often. */
  function scheduleRestart(s: Side) {
    const now = Date.now();
    const n = [...(exits.get(s.id) ?? []).filter((t) => now - t < 600_000), now];
    exits.set(s.id, n);
    if (closing || !saved.has(s.id) || saved.get(s.id)?.start === false || n.length > restartMs.length) return false;
    Object.assign(s, { state: "starting", message: undefined });
    later(s.id, restartMs[n.length - 1]!, async () => {
      // A container that is gone is not restarted: it starts when it is listed again.
      if (isDocker(s.id) && opts.discover) {
        await refresh(true);
        if (!listed.has(s.id)) return (Object.assign(s, { state: "off", message: undefined }), autoTried.delete(s.id), exits.delete(s.id), changed());
      }
      startSaved(s.id);
    });
    return true;
  }
  /** Session ID -> side, terminal ID -> side, project/session cwd -> side (not local ones). */
  const sessionSide = new Map<string, string>();
  const terminalSide = new Map<string, string>();
  /** Drops the temporary ownership caches pointing at a Side that is gone: reconnect and lists re-learn lazily. */
  function dropSideOwnership(id: string) {
    for (const [key, owner] of [...sessionSide]) if (owner === id) sessionSide.delete(key);
    for (const [key, owner] of [...terminalSide]) if (owner === id) terminalSide.delete(key);
  }
  /** Drops only the cwds the gone Side claimed alone; shared claims stay in `cwdOwners` so `side_conflict` is preserved (ADR-0052). */
  function dropSideCwds(id: string) {
    for (const [p, owners] of [...cwdOwners]) {
      if (!owners.has(id) || owners.size > 1) continue;
      cwdOwners.delete(p);
      if (cwdSide.get(p) === id) cwdSide.delete(p);
    }
    for (const [p, owner] of [...cwdSide]) if (owner === id && !cwdOwners.has(p)) cwdSide.delete(p);
  }
  const cwdSide = new Map<string, string>();
  /** Every Side that has claimed one exact cwd: more than one owner makes path routing ambiguous (ADR 0048). */
  const cwdOwners = new Map<string, Set<string>>();
  /** Permission and question request ID -> the side that raised it; shared by every connection, so a reconnect still answers it. Bounded; a side's entries go when it exits. */
  const requestSide = new Map<string, string>();
  /** Each side's request IDs, oldest first: the cap is per side, so a side cannot push another side's request out. */
  const requestsOf = new Map<string, Set<string>>();
  const MAX_REQUESTS_PER_SIDE = 1000;
  /** Forgets a request; with `side`, only when that side owns it. */
  function forgetRequest(requestId: string, side?: string) {
    const owner = requestSide.get(requestId);
    if (!owner || (side && owner !== side)) return;
    requestSide.delete(requestId);
    requestsOf.get(owner)?.delete(requestId);
  }
  function noteRequest(id: string, p: { type?: unknown; requestId?: unknown; settled?: unknown } | undefined) {
    if (!p || (p.type !== "permission_request" && p.type !== "question") || typeof p.requestId !== "string") return;
    if (p.settled) return forgetRequest(p.requestId, id);
    // Another side's request ID stays with its first owner.
    if (requestSide.has(p.requestId)) return;
    requestSide.set(p.requestId, id);
    const mine = requestsOf.get(id) ?? requestsOf.set(id, new Set()).get(id)!;
    mine.add(p.requestId);
    // At the cap this side's oldest goes, never another side's.
    if (mine.size > MAX_REQUESTS_PER_SIDE) forgetRequest(mine.values().next().value!);
  }
  /** Per side, the clash causes it already showed a notice for in this run (GH-328: each cause shows once). */
  const clashed = new Map<string, Set<"local" | "other">>();
  /** Session IDs two or more sides named while no side owned them (GH-321): no side gets them for this hub run (GH-328: a contender exiting does not hand them to the others). */
  const contested = new Set<string>();
  const MAX_CONTESTED = 1000;
  function contest(sessionId: string, ids: string[]) {
    contested.delete(sessionId);
    contested.add(sessionId);
    if (contested.size > MAX_CONTESTED) contested.delete(contested.values().next().value!);
    for (const id of ids) clash(id, sessionId, true);
  }
  /** A side named a session ID the local daemon has or another side names: left out; says so once per cause (log) and in the side's message. */
  function clash(id: string, sessionId: string, other = false) {
    const s = sides.get(id);
    const cause = other ? "other" : "local";
    const seen = clashed.get(id) ?? new Set<"local" | "other">();
    if (!s || seen.has(cause)) return;
    clashed.set(id, seen.add(cause));
    console.error(`side ${id}: session ${sessionId} ${other ? "is named by another side too" : "exists on this computer too"}: left out (a shared ~/.claude?); other such sessions are left out silently`);
    if (s.state === "ready") {
      s.message =
        seen.size > 1
          ? `Some sessions of ${s.label} are left out: their IDs also exist on this computer or on another side (is ~/.claude shared?).`
          : `Some sessions of ${s.label} are left out: ${other ? "another side lists the same IDs" : "their IDs also exist on this computer"} (is ~/.claude shared${other ? "" : " with it"}?).`;
      changed();
    }
  }
  const write = (s: Side, frame: object, kind?: "control" | "data") => {
    if (!s.proc || s.pipeFailed) return;
    let line: string;
    try {
      line = JSON.stringify(frame) + "\n";
    } catch {
      return;
    }
    try {
      s.writer ??= createPipeWriter(s.proc.stdin, {
        maxBufferedBytes: opts.pipeMaxBufferedBytes ?? SIDE_PIPE_MAX_BUFFERED_BYTES,
        noDrainMs: opts.pipeNoDrainMs ?? SIDE_PIPE_NO_DRAIN_MS,
        controlQueueMax: opts.controlQueueMax ?? SIDE_CONTROL_QUEUE_MAX,
        onFail: (why) => failSidePipe(s, why),
      });
      s.writer.write(line, kind ?? sideFrameKind(frame, line));
    } catch {
      failSidePipe(s, "stdin write failed");
    }
  };

  /** The data/connection part of a Side disconnect (also settled immediately on protocol errors and pipe failures). */
  function dropSideConnection(s: Side, reason: string) {
    for (const [gid, c] of [...s.gits]) {
      clearTimeout(c.timer);
      c.fail(new SideGone(reason, true));
      s.gits.delete(gid);
    }
    for (const reqId of [...(requestsOf.get(s.id) ?? [])]) forgetRequest(reqId);
    s.conns.clear();
    s.running = false;
    failDbRelays(s.id, reason);
    for (const r of [...routers]) r.detach(s.id);
  }

  /** Stops reading Side stdout while a Data relay's browser socket is slow (its `drain` resumes it). */
  function pauseSideOutput(s: Side): void {
    s.stdoutPaused = (s.stdoutPaused ?? 0) + 1;
    if (s.stdoutPaused === 1) s.proc?.stdout.pause();
  }
  function resumeSideOutput(s: Side): void {
    if (!s.stdoutPaused) return;
    s.stdoutPaused--;
    if (s.stdoutPaused === 0) s.proc?.stdout.resume();
  }

  /** Fails a slow or protocol-broken pipe: settles every waiting request now and kills the Side process (its exit reconnects). */
  function failSidePipe(s: Side, why: string) {
    if (s.pipeFailed) return;
    s.pipeFailed = true;
    const proc = s.proc;
    s.writer?.dispose();
    s.writer = undefined;
    console.error(`side ${s.id}: ${why}; closing the pipe`);
    dropSideConnection(s, `${s.label} stopped`);
    try {
      proc?.kill();
    } catch {
      // Already gone.
    }
    try {
      (proc?.stdin as (Writable & { destroy?: () => void }) | undefined)?.destroy?.();
    } catch {
      // Already closed.
    }
  }

  // Performance monitor spans (GH-272) of a start in progress; the whole start, its install phase and the wait for the first frame.
  const spans = new WeakMap<Side, { top: PerfSpanHandle; install?: PerfSpanHandle; frame?: PerfSpanHandle }>();
  const endSpans = (s: Side, all = true) => {
    const o = spans.get(s);
    if (!o) return;
    o.install?.end();
    o.frame?.end();
    o.install = o.frame = undefined;
    if (all) (o.top.end(), spans.delete(s));
  };
  const setPhase = (s: Side, phase: SidePhase | undefined) => {
    if (s.phase === phase || (phase && s.state !== "starting")) return;
    const o = spans.get(s);
    if (o) {
      o.install?.end();
      o.install = phase === "installing" ? perf.span("side.install", o.top) : undefined;
    }
    if (phase) s.phase = phase;
    else delete s.phase;
    changed();
  };

  /** The Hub there speaks no frame schema of ours: the row shows both versions (`mismatch`) and the way out. Returns the row's message. */
  function setMismatch(s: Side, remoteVersion: string | undefined, remoteSchema: Schema | undefined) {
    const remoteOlder = !remoteSchema || remoteSchema[1] < SIDE_SCHEMA[0];
    s.mismatch = { local: opts.version ?? "unknown", remote: remoteVersion || "unknown", localSchema: [...SIDE_SCHEMA], ...(remoteSchema && { remoteSchema: [...remoteSchema] as [number, number] }), remoteOlder };
    return mismatchMessage(s.label, s.mismatch);
  }

  const updateText = (label: string) => `${label} updates when nothing runs there; it attaches by itself afterwards.`;
  /**
   * Replaces the Hub there: runs `agent-deck update` in the Side (our build is installed first). A Hub the user started updates itself from the release manifest and
   * restarts; a Hub an attach started retires (update.ts), and our `--start` bridge then starts this build. Resolves when that command succeeded; the
   * attach again (with backoff, up to the Grace period and a minute without a Hub) runs on in the background. Rejects with the command's last line.
   */
  async function updateRemote(id: string): Promise<void> {
    const s = sides.get(id);
    if (!s) throw new Error(`unknown side ${id}`);
    if (s.updatingRemote) return;
    if (!s.mismatch?.remoteOlder && !(s.state === "ready" && s.startedBy === "attach")) throw new Error("nothing to update");
    s.updatingRemote = true;
    const from = s.state === "ready" ? s.gen : undefined;
    Object.assign(s, { state: s.state === "ready" ? "ready" : "starting", message: updateText(s.label) });
    delete s.mismatch;
    if (s.state === "ready") s.updatePending = true;
    changed();
    const fail = (message: string) => (delete s.updatingRemote, delete s.updatePending, Object.assign(s, { state: "error", message: `${s.label}: ${message}` }), changed(), new Error(message));
    let out = "";
    let code: number | null;
    try {
      const proc = await opts.spawn(id, { setup: "needed", run: "update", phase: () => {} });
      proc.stdout.on("data", (d: Buffer) => (out = (out + d).slice(-2000)));
      proc.stderr.on("data", (d: Buffer) => (out = (out + d).slice(-2000)));
      code = await new Promise<number | null>((r) => proc.on("exit", r));
    } catch (e) {
      throw fail((e as Error).message);
    }
    const last = out.split("\n").map((l) => l.replace(/^agent-deck: /, "").trim()).filter((l) => l && !l.startsWith("AGENT_DECK_")).at(-1);
    if (code !== 0) throw fail(last ?? `the update ended with exit code ${code}`);
    // The Hub there installs and restarts (or retires) when idle: attach again when its pipe is gone; a Hub of this build replaces it.
    void (async () => {
      let downAt = Date.now();
      for (let i = 0; !closing; ) {
        // Removed while the update runs: never attach or start it again.
        if (s.removed || !configured.has(id)) return;
        if (s.state === "ready" && s.gen !== from) break;
        if (s.state === "ready") downAt = Date.now();
        else if (Date.now() - downAt > SIDE_GRACE_MINUTES * 60_000 + 60_000) return void fail("did not come back after the update");
        await new Promise((r) => setTimeout(r, s.state === "ready" ? 1000 : reconnectMs[Math.min(i++, reconnectMs.length - 1)]!).unref());
        if (s.state !== "ready" && !s.starting && !closing) await start(id, "never").catch(() => {});
      }
      delete s.updatingRemote;
      delete s.updatePending;
      changed();
    })();
  }

  /** `attach`: attach to the Hub that runs there only (a reconnect, a Hub start of a Side attached before); else a Hub is started there when none runs. */
  function start(id: string, setup: SideSetup = "needed", nodeNote?: string, bundleOnly?: boolean, attach?: boolean): Promise<void> {
    const s = selfSides.has(id) ? undefined : ensure(id);
    if (!s) return Promise.reject(new Error(`unknown side ${id}`));
    if (s.state === "ready") return Promise.resolve();
    if (s.starting) return s.starting;
    // Starting a side (Add, Retry, an Open project pick) configures it: it stays listed in Settings, even when it fails.
    configured.add(id);
    delete s.removed;
    clearTimeout(timers.get(id));
    timers.delete(id);
    delete s.update;
    delete s.updatePending;
    delete s.mismatch;
    delete s.phase;
    delete s.bundle;
    delete s.fallback;
    delete s.nodeNote;
    if (nodeNote) s.nodeNote = nodeNote;
    // A dropped pipe keeps showing `reconnecting` while the hub attaches again.
    Object.assign(s, { state: s.lost ? "reconnecting" : "starting", message: undefined });
    changed();
    spans.set(s, { top: perf.span("side.start") });
    s.starting = (async () => {
      // A Side known to be blocked (tmux / a supported CLI missing) is re-checked before installing or starting anything (ADR-0048).
      if (!attach && opts.check && blockedChecks.has(id)) {
        const c = await probe(id).catch(() => undefined);
        if (c?.verdict === "blocked" && (c.reason === "tmux_missing" || c.reason === "cli_missing")) {
          delete s.phase;
          Object.assign(s, { state: "off", message: undefined, proc: undefined });
          changed();
          throw Object.assign(new Error(c.message ?? `${s.label} cannot run sessions`), { blocked: true, check: c });
        }
      }
      let proc: SideProcess;
      const spawning = perf.span("side.spawn", spans.get(s)?.top);
      try {
        proc = await opts.spawn(s.id, {
          setup: attach ? "never" : setup,
          ...(attach && { attach }),
          ...(nodeNote && { pinned: true }),
          ...(bundleOnly && { bundleOnly: true }),
          phase: (p) => setPhase(s, p),
          install: (i) => {
            if (s.state !== "starting") return;
            if ("bundle" in i) s.bundle = true;
            else (delete s.bundle, (s.fallback = i.fallback));
            changed();
          },
        });
        spawning.end();
        const o = spans.get(s);
        if (o) o.frame = perf.span("side.firstFrame", o.top);
      } catch (e) {
        spawning.end();
        const raw = (e as Error).message;
        const message = (raw.startsWith(s.label) ? raw : `${s.label}: ${raw}`) + fallbackNote(s);
        delete s.phase;
        delete s.blocked;
        blockedChecks.delete(s.id);
        Object.assign(s, { state: "error", message, proc: undefined });
        changed();
        throw new Error(message);
      }
      await new Promise<void>((resolve, reject) => {
      s.writer?.dispose();
      s.writer = undefined;
      delete s.pipeFailed;
      delete s.stdoutPaused;
      s.proc = proc;
      // The Hub there checks our schema range first (ADR 0023).
      write(s, { hello: { schema: SIDE_SCHEMA } });
      let setupError: string | undefined;
      let setupCode: string | undefined;
      let setupDetail = "";
      /** The Hub there speaks no schema of ours (its `ready` frame, or no attach socket): no attach, no reconnect. */
      let mismatched = false;
      let mismatchText = "";
      let stderr = "";
      // The tail below keeps 2000 chars; a long stack would push the crash line out, so it is remembered as it arrives
      // (`partial` carries an unfinished line over to the next chunk).
      const CRASH = /agent-deck daemon: (?:uncaughtException|unhandledRejection): (.*)/;
      let crashLine: string | undefined;
      let partial = "";
      proc.stderr.on("data", (d: Buffer) => {
        stderr = (stderr + d).slice(-2000);
        const rows = (partial + d).split("\n");
        partial = rows.pop()!.slice(-2000);
        for (const row of rows) crashLine = CRASH.exec(row)?.[1] ?? crashLine;
      });
      proc.stdin.on("error", () => {});
      let dropped = 0;
      let seen = Date.now();
      let protocolBroken = false;
      lines(proc.stdout, (line) => {
        if (protocolBroken) return;
        const phase = /^AGENT_DECK_PHASE (installing|starting)$/.exec(line.trim());
        if (phase) return setPhase(s, phase[1] as SidePhase);
        const setup = /^AGENT_DECK_SETUP (\S+) ?(.*)$/.exec(line.trim());
        if (setup) return void ((setupCode = setup[1]), (setupDetail = setup[2]!.trim()), (setupError = setupMessage(setup[1]!, setup[2]!, s.label, kindOf(s.id) === "ssh" ? "host" : isDocker(s.id))));
        const parsed = parseSideFrame(line);
        if ("error" in parsed) {
          // Before the first frame this is shell start-up output (motd, .bashrc): not logged. Later lines are logged, at most 20 per run.
          if (s.state === "ready" && dropped++ < 20) console.error(`side ${s.id}: dropped a line (${parsed.error}, ${line.length} chars) ${logPrefix(line)}`);
          return;
        }
        const f = parsed.frame;
        seen = Date.now();
        if (f.kind === "hb") return;
        if (f.kind === "git") {
          const call = s.gits.get(f.g);
          if (!call) return;
          s.gits.delete(f.g);
          clearTimeout(call.timer);
          const stdout = Buffer.from(f.out, "base64");
          if (!f.error) call.ok({ stdout, stderr: f.err });
          else call.fail(Object.assign(new Error(f.error.message), { stderr: f.err, stdout, killed: !!f.error.killed, code: f.error.code, signal: f.error.signal ?? undefined }));
          return;
        }
        if (f.kind === "ready") {
          if (!f.schema || !schemaOverlap(f.schema, SIDE_SCHEMA)) return void ((mismatched = true), (mismatchText = setMismatch(s, f.version, f.schema)), proc.kill());
          endSpans(s, false);
          delete s.phase;
          delete s.bundle;
          delete s.fallback;
          delete s.blocked;
          blockedChecks.delete(s.id);
          configured.add(s.id);
          clashed.delete(s.id);
          Object.assign(s, { state: "ready", message: undefined, killTree: f.killTree, running: undefined, startedBy: f.startedBy, machine: f.machine, gen: (s.gen ?? 0) + 1 });
          // A Hub that an attach started and that runs another build is replaced by this build once nothing runs there; a Hub the user started is never touched.
          if (f.startedBy === "attach" && opts.key && saved.get(s.id)?.update !== false && isNewerBuild(safeKey(opts.key()), f.build)) queueMicrotask(() => void updateRemote(s.id).catch((e: Error) => console.error(`updating ${s.id} failed: ${e.message}`)));
          delete s.lost;
          setAttached(s.id, true);
          clearInterval(s.beat);
          if (f.hb) {
            // A heartbeat: a frame both ways every period; 3 missed ends the pipe (the exit handler reconnects).
            const ms = opts.heartbeatMs ?? 15_000;
            // The Grace period of a Hub the attach started; a Hub the user started ignores it.
            write(s, { grace: SIDE_GRACE_MINUTES * 60_000 });
            s.beat = setInterval(() => (Date.now() - seen >= 3 * ms && !s.stdoutPaused ? proc.kill() : write(s, { hb: 1 })), ms);
            s.beat.unref();
          }
          // An opt-in kind (SSH) is remembered only once "Start with Agent Deck" is on; a saved one keeps its key fresh.
          if (!startOptIn(s.id) || saved.has(s.id)) (saved.set(s.id, { ...saved.get(s.id), id: s.id, key: opts.key?.() }), persist());
          resolve();
          routers.forEach((r) => r.attach(s.id));
          changed();
        } else if (f.kind === "running") {
          if (s.running !== f.running) (s.running = f.running), runningListeners.forEach((l) => l());
        } else if (f.kind === "push") {
          // A side notifies for its own sessions only (GH-279): not for one another side owns. The Hub stamps the source Side
          // (ADR-0048) so notification clicks can switch to that Side and session.
          const owner = sessionSide.get(f.push.sessionId);
          if (!owner || owner === s.id) opts.onPush?.({ ...f.push, side: s.id });
        } else if (f.kind === "db") {
          dbRelays.get(s.id)?.get(f.r)?.frame(f);
        } else {
          const rawM = f.m.type === "terminal.output" ? undefined : rawMessageText(line);
          s.conns.get(f.c)?.(f.m, rawM);
        }
      }, opts.maxLineChars ?? MAX_SIDE_LINE_CHARS, () => {
        if (protocolBroken) return;
        protocolBroken = true;
        console.error(`side ${s.id}: dropped a line (too long, more than ${opts.maxLineChars ?? MAX_SIDE_LINE_CHARS} chars)`);
        failSidePipe(s, "protocol error");
      });
      proc.on("exit", (code) => {
        clearInterval(s.beat);
        s.writer?.dispose();
        s.writer = undefined;
        delete s.stdoutPaused;
        if (s.removed) {
          delete s.blocked;
          blockedChecks.delete(s.id);
          s.conns.clear();
          s.running = false;
          for (const [gid, c] of s.gits) {
            clearTimeout(c.timer);
            c.fail(new SideGone(`${s.label} was removed`, true));
            s.gits.delete(gid);
          }
          for (const reqId of [...(requestsOf.get(s.id) ?? [])]) forgetRequest(reqId);
          failDbRelays(s.id, `${s.label} was removed`);
          dropSideOwnership(s.id);
          dropSideCwds(s.id);
          if (s.state !== "ready") reject(Object.assign(new Error(`${s.label} was removed`), setupCode && { setup: setupCode }));
          routers.forEach((r) => r.detach(s.id));
          return;
        }
        delete s.blocked;
        blockedChecks.delete(s.id);
        const wasReady = s.state === "ready";
        // A crashed side logs `agent-deck daemon: uncaughtException: <error>` first; Node's own fatal print ends in frames and a `Node.js vX` trailer.
        const crash = CRASH.exec(partial)?.[1] ?? crashLine;
        const tail = (
          crash ??
          stderr
            .trim()
            .split("\n")
            .filter((l) => l.trim() && !/cannot set terminal process group|no job control|^Node\.js v\d/.test(l))
            .slice(-3)
            .join(" ")
        )
          .trim()
          .slice(0, 300);
        const message =
          (setupError ??
          opts.exitMessage?.(s.id, code, stderr) ??
          (wasReady
            ? `${s.label} stopped (exit code ${code})${code && tail ? `: ${tail}` : ""}. Retry to start it again.`
            : `${s.label} could not start (exit code ${code})${tail ? `: ${tail}` : ""}.`)) + (wasReady ? "" : fallbackNote(s));
        // Nothing installed and none asked for (setup `never`): the side is as it was before, not failed.
        const notInstalled = !wasReady && setupCode === "not_installed";
        // An attach found no Hub there (its Grace period ran out): off, with the way back.
        const noDaemon = !wasReady && setupCode === "no_daemon";
        if (notInstalled) s.update = true;
        delete s.phase;
        // A Hub there without an attach socket (a release before ADR 0023, or a Windows Hub): a version mismatch too.
        if (!wasReady && setupCode === "hub_no_attach") (mismatched = true), (mismatchText = setMismatch(s, setupDetail, undefined));
        // The Node.js found there did not start agent-deck: once, start again with the pinned one (never a dead end).
        if (!wasReady && setupCode === "node_unusable" && !nodeNote) {
          const why = `it did not start agent-deck${setupDetail ? ` (${setupDetail.slice(0, 200)})` : ""}`;
          console.error(`side ${s.id}: the Node.js found there ${why}; starting again with agent-deck's own Node.js`);
          Object.assign(s, { state: "off", message: undefined, proc: undefined, starting: undefined });
          s.conns.clear();
          start(id, setup, why, bundleOnly).then(resolve, reject);
          return;
        }
        // The Hub there outlives the pipe. Attach again with backoff (`reconnecting`) until the Grace period must have run out.
        const updating = !!s.updatingRemote;
        const lost = !closing && !noDaemon && !notInstalled && !mismatched && !updating ? (s.lost ?? (wasReady ? { at: Date.now(), tries: 0 } : undefined)) : undefined;
        if (lost && Date.now() - lost.at < SIDE_GRACE_MINUTES * 60_000 + 60_000) {
          s.lost = { ...lost, tries: lost.tries + 1 };
          Object.assign(s, { state: "reconnecting", message: undefined, proc: undefined, starting: undefined });
          later(s.id, reconnectMs[Math.min(s.lost.tries, reconnectMs.length) - 1]!, () => start(s.id, "never", undefined, undefined, true).catch(() => {}));
        } else {
          // The reconnect window ran out: the Hub there is gone for good.
          if (s.lost) setAttached(s.id, false);
          delete s.lost;
        }
        if ((noDaemon || notInstalled || mismatched) && !updating) setAttached(s.id, false);
        // An exit of a ready side, or no Hub left in a WSL distro or container (it restarted): it comes back by itself (Starting…) unless it exits again and again. An SSH host starts a Hub on "Start with Agent Deck" only.
        const restarting = !s.lost && !mismatched && !updating && (wasReady || (noDaemon && !startOptIn(s.id))) && scheduleRestart(s);
        if (mismatched && updating) delete s.mismatch;
        Object.assign(s, restarting || s.lost ? {} : updating ? { state: "starting", message: updateText(s.label) } : mismatched ? { state: "error", message: mismatchText } : notInstalled ? { state: "off", message: undefined } : noDaemon ? { state: "off", message } : { state: "error", message }, { proc: undefined, starting: undefined });
        s.conns.clear();
        s.running = false;
        for (const [gid, c] of s.gits) {
          clearTimeout(c.timer);
          c.fail(new SideGone(`${s.label} stopped`, true));
          s.gits.delete(gid);
        }
        for (const reqId of [...(requestsOf.get(s.id) ?? [])]) forgetRequest(reqId);
        failDbRelays(s.id, `${s.label} stopped`);
        // Its temporary session/terminal ownership cache goes with the pipe; reconnect/lists re-learn lazily. Unique cwd
        // claims go too, while shared claims stay in `cwdOwners` so ambiguous paths keep `side_conflict` (ADR-0052).
        dropSideOwnership(s.id);
        dropSideCwds(s.id);
        // A mismatch rejects with what the row says (both versions, the way out), not the setup code.
        if (!wasReady) reject(Object.assign(new Error(mismatched && !updating ? mismatchText : message), setupCode && { setup: setupCode }));
        routers.forEach((r) => r.detach(s.id));
        changed();
      });
      });
    })().finally(() => (endSpans(s), (s.starting = undefined)));
    return s.starting;
  }

  function open(id: string, onMessage: (m: ServerMessage, rawM?: string) => void, machineTrust = false): Conn | undefined {
    const s = sides.get(id);
    if (s?.state !== "ready") return undefined;
    const c = nextConn++;
    s.conns.set(c, onMessage);
    // The first `{c,o}` fixes this virtual connection's whole-machine trust; the Side never reads it from a browser message.
    write(s, { c, o: 1, ...(machineTrust && { t: true }) });
    return {
      send: (m) => write(s, { c, m }),
      close: () => {
        s.conns.delete(c);
        write(s, { c, x: 1 });
      },
    };
  }

  /**
   * Streams one Hub Data endpoint TCP connection to a source on a ready Side over its pipe (ADR-0048): the Side resolves the
   * source's actual target on every open and pipes the bytes; resolves once the Side connected, rejects otherwise.
   */
  function connectDatabaseRelay(id: string, sourceKey: string, client: Socket): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = sides.get(id);
      if (s?.state !== "ready" || !s.proc) return reject(new Error(`${id} is not running`));
      const r = ++nextDbRelay;
      const relays = relaysOf(id);
      let opened = false;
      let settled = false;
      let cleaned = false;
      let clientPaused = false;
      let pausedOutput = false;
      let unsubscribeWriter: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const resumeClient = () => {
        if (!clientPaused) return;
        clientPaused = false;
        if (!client.destroyed) client.resume();
      };
      const resumeOutput = () => {
        if (!pausedOutput) return;
        pausedOutput = false;
        resumeSideOutput(s);
      };
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearTimeout(timer);
        if (relays.get(r) === entry) relays.delete(r);
        client.off("close", onClientClose);
        client.off("error", onClientError);
        client.off("data", onClientData);
        client.off("drain", onClientDrain);
        unsubscribeWriter?.();
        unsubscribeWriter = undefined;
        resumeOutput();
        resumeClient();
      };
      const fail = (message: string) => {
        if (cleaned) return;
        if (!opened) write(s, { db: { r, close: 1 } });
        cleanup();
        if (!settled) {
          settled = true;
          reject(new Error(message));
        }
        if (!client.destroyed) client.destroy();
      };
      const onClientClose = () => {
        if (cleaned) return;
        write(s, { db: { r, close: 1 } });
        cleanup();
        if (!settled) {
          settled = true;
          reject(new Error("connection closed"));
        }
      };
      const onClientError = () => onClientClose();
      const onClientDrain = () => {
        if (cleaned) return;
        resumeOutput();
      };
      const onClientData = (chunk: Buffer | string) => {
        if (cleaned) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        for (let i = 0; i < buf.length; i += DB_RELAY_CHUNK_BYTES) {
          if (cleaned) return;
          write(s, { db: { r, data: buf.subarray(i, i + DB_RELAY_CHUNK_BYTES).toString("base64") } });
        }
        if (s.writer?.blocked() && !clientPaused && !client.destroyed) {
          clientPaused = true;
          client.pause();
        }
      };
      const entry: DbRelayEntry = {
        frame: (f) => {
          if (cleaned) return;
          if ("ok" in f) {
            opened = true;
            clearTimeout(timer);
            if (!settled) {
              settled = true;
              resolve();
            }
            return;
          }
          if ("error" in f) return fail(f.error || "database relay failed");
          if ("data" in f) {
            if (client.destroyed) return;
            const buf = Buffer.from(f.data, "base64");
            if (!buf.length) return;
            const ok = client.write(buf);
            if (!ok && !pausedOutput) {
              pausedOutput = true;
              pauseSideOutput(s);
            }
            return;
          }
          if ("close" in f) {
            cleanup();
            if (!client.destroyed) client.destroy();
          }
        },
        fail,
      };
      client.once("close", onClientClose);
      client.once("error", onClientError);
      client.on("data", onClientData);
      client.on("drain", onClientDrain);
      relays.set(r, entry);
      timer = setTimeout(() => fail("database relay open timed out"), 10_000);
      timer.unref?.();
      // Flow control: pause the browser TCP source while the Side pipe is backpressured; resume when it drains.
      const writer = s.writer;
      if (writer) {
        unsubscribeWriter = writer.subscribe((blocked) => {
          if (cleaned) return;
          if (blocked) {
            if (!clientPaused && !client.destroyed) {
              clientPaused = true;
              client.pause();
            }
          } else resumeClient();
        });
      }
      write(s, { db: { r, op: "open", sourceKey } });
    });
  }

  const exists = opts.localPathExists ?? ((p: string) => !!opts.posixLocal && existsSync(p));
  /** A local folder, whatever a side says (GH-320): a local dir or a parent of one; a folder inside a local dir that exists on the hub (GH-328); a local cwd, a parent or a sub-folder of one. */
  function localFolder(p: string): boolean {
    return localDirs.some((d) => within(d, p) || (p !== d && within(p, d) && exists(p))) || [...cwdSide].some(([c, s]) => s === LOCAL_SIDE && (within(c, p) || within(p, c)));
  }
  /** Records that side `id` has cwd `p`; refused (false) when `p` is not canonical or is a local folder. */
  function claimCwd(id: string, p: unknown): boolean {
    if (typeof p !== "string" || !canonical(p) || localFolder(p)) return false;
    const owners = cwdOwners.get(p) ?? new Set<string>();
    if (owners.has(LOCAL_SIDE)) return false;
    owners.add(id);
    cwdOwners.set(p, owners);
    cwdSide.set(p, id);
    return true;
  }
  /** `p` is local (POSIX hub): side entries that are its parents or sub-folders go back to local. */
  function markLocal(p: unknown) {
    if (!opts.posixLocal || typeof p !== "string" || !p.startsWith("/")) return;
    for (const [c, s] of [...cwdSide]) if (s !== LOCAL_SIDE && (within(c, p) || within(p, c))) (cwdSide.delete(c), cwdOwners.delete(c));
    cwdOwners.set(p, new Set([LOCAL_SIDE]));
    cwdSide.set(p, LOCAL_SIDE);
  }
  /** Drops one Side from every cwd claim (Remove Side, Self filtering): a path another Side also claimed stays with that Side. */
  function dropCwdOwner(id: string) {
    for (const [p, owners] of [...cwdOwners]) {
      if (!owners.delete(id)) continue;
      if (owners.size === 0) cwdOwners.delete(p);
      else if (owners.size === 1) cwdSide.set(p, [...owners][0]!);
    }
    for (const [c, owner] of [...cwdSide]) if (owner === id) {
      const owners = cwdOwners.get(c);
      if (owners?.size) cwdSide.set(c, [...owners][0]!);
      else cwdSide.delete(c);
    }
  }

  /**
   * Owner of each terminal and cwd a side's reply names. Only for a reply to a request the router forwarded to that side
   * (createRouter drops the rest). Sessions are not learned here: the router claims them (GH-279). A cwd counts only from a
   * reply to `project.open` or from the cwd of a session the side owns (GH-320), and never a local folder (claimCwd).
   */
  function learn(id: string, m: ServerMessage, kind: string) {
    if (m.type !== "reply" || !m.result || typeof m.result !== "object") return;
    const r = m.result as { cwd?: unknown; session?: { id?: unknown; cwd?: unknown }; terminal?: { id?: unknown }; terminals?: { id?: unknown }[] };
    if (typeof r.session?.id === "string" && sessionSide.get(r.session.id) === id) claimCwd(id, r.session.cwd);
    if (kind === "project.open" || kind === "project.create" || kind === "project.clone") claimCwd(id, r.cwd);
    if (typeof r.terminal?.id === "string") terminalSide.set(r.terminal.id, id);
    if (Array.isArray(r.terminals)) r.terminals.forEach((t) => typeof t?.id === "string" && terminalSide.set(t.id, id));
  }

  /**
   * Side of a path (legacy fallback when a request carries no explicit `side`): a Windows path is local; a POSIX path belongs
   * to the side of the longest known cwd containing it, else to the side of the known cwds inside it when they all belong to one
   * side (a repository root above a session cwd), else to the only ready side. A path claimed by more than one Side is ambiguous
   * (`conflict`) rather than going to whichever Side was learned last; new requests carry their side explicitly (ADR 0048).
   */
  function pathLookup(p: unknown): { side?: string; conflict: boolean } {
    if (typeof p !== "string" || !p.startsWith("/")) return { conflict: false };
    const ownersOf = (key: string, fallback: string) => cwdOwners.get(key) ?? new Set([fallback]);
    let best: string | undefined;
    let bestLen = -1;
    for (const cwd of cwdSide.keys()) if (within(p, cwd) && cwd.length > bestLen) (best = cwd), (bestLen = cwd.length);
    if (best !== undefined) {
      const owners = ownersOf(best, cwdSide.get(best)!);
      return owners.size > 1 ? { conflict: true } : { side: [...owners][0]!, conflict: false };
    }
    const inside = new Set<string>();
    for (const [cwd, id] of cwdSide) {
      if (!within(cwd, p)) continue;
      for (const owner of ownersOf(cwd, id)) inside.add(owner);
    }
    if (inside.size > 1) return { conflict: true };
    if (inside.size === 1) return { side: [...inside][0]!, conflict: false };
    if (opts.posixLocal) return { conflict: false };
    const ready = [...sides.values()].filter((s) => s.state === "ready");
    return { side: ready.length === 1 ? ready[0]!.id : undefined, conflict: false };
  }
  function pathSide(p: unknown): string | undefined {
    const r = pathLookup(p);
    return r.conflict ? undefined : r.side;
  }
  function pathConflict(p: unknown): boolean {
    return pathLookup(p).conflict;
  }

  /** One check per side at a time: a second request gets the running one's answer. */
  const checking = new Map<string, Promise<SideCheck>>();
  /** Keeps the blocked reason of the last check for Settings; clears it when the check passes. */
  function recordCheck(id: string, r: SideCheck) {
    const s = sides.get(id);
    const prev = blockedChecks.get(id);
    if (r.verdict === "blocked" && r.reason) {
      const label = s?.label ?? sideTarget(kindOf(id) ?? "wsl", nameOf(id)).label;
      const next = { reason: r.reason, message: r.message ?? checkMessage(r.reason, label) };
      if (prev?.reason !== next.reason || prev?.message !== next.message) {
        blockedChecks.set(id, next);
        if (s && s.state !== "ready") s.blocked = next;
        changed();
      }
      return;
    }
    let diff = blockedChecks.delete(id);
    if (s?.blocked) (delete s.blocked, (diff = true));
    if (diff) changed();
  }
  /** Runs the read-only check script for `id` (no ready/starting shortcut), one at a time. */
  function probe(id: string): Promise<SideCheck> {
    const running = checking.get(id);
    if (running) return running;
    const s = sides.get(id);
    const key = opts.key?.() ?? "";
    const docker = isDocker(id);
    const label = s?.label ?? sideTarget(kindOf(id) ?? "wsl", nameOf(id)).label;
    const ms = opts.checkMs ?? 30_000;
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<SideCheck>((resolve) => (timer = setTimeout(() => resolve(blockedCheck(key, label, "unreachable", { docker, detail: "no answer in time" })), ms)));
    const asked = (opts.check ? opts.check(id) : Promise.resolve(blockedCheck(key, label, "check_failed", { docker, detail: "this version of Agent Deck cannot check it" }))).catch((e) => blockedCheck(key, label, "check_failed", { docker, detail: (e as Error).message }));
    const p = Promise.race([asked, timeout]).then((r) => (recordCheck(id, r), r)).finally(() => (clearTimeout(timer), checking.delete(id)));
    checking.set(id, p);
    return p;
  }
  /**
   * `side.check`: read-only. A ready side answers `running` and a starting one `starting` without running anything; otherwise
   * `opts.check` looks at it (never rejects; no answer in `checkMs`: blocked `unreachable`).
   */
  function check(id: string): Promise<SideCheck> {
    const s = sides.get(id);
    const key = opts.key?.() ?? "";
    const facts = (running: boolean): SideCheck["facts"] => ({ reachable: true, running, installed: "current" });
    if (s?.state === "ready") return Promise.resolve({ verdict: "running", key, facts: facts(true) });
    if (s?.state === "starting") return Promise.resolve({ verdict: "starting", key, facts: facts(true), ...(s.phase && { phase: s.phase }) });
    return probe(id);
  }

  for (const id of new Set([...saved.keys(), ...attached])) autoStart(id);

  let lastDiscover = 0;
  /** IDs the last discover() listed. */
  let listed = new Set<string>();
  let discovering: Promise<void> | undefined;
  /** Discovered sides (Docker containers): they come and go with their containers. */
  const dynamic = new Set<string>();
  /** Lists the dynamic sides again (throttled, one at a time): new ones join as off, vanished ones leave unless started or failed. */
  function refresh(force = false): Promise<void> {
    if (!opts.discover) return Promise.resolve();
    if (discovering) return discovering;
    if (!force && Date.now() - lastDiscover < (opts.discoverMs ?? 5000)) return Promise.resolve();
    lastDiscover = Date.now();
    const before = opts.dockerState?.();
    return (discovering = opts
      .discover()
      .then(
        (found) => {
          // The Docker engine state (down, empty, ok) is part of the list: a change alone sends sessions.changed, so an open dialog updates its hint.
          let diff = opts.dockerState?.() !== before;
          const ids = new Set(found.map((t) => t.id));
          listed = ids;
          for (const t of found) {
            discovered.add(t.id);
            if (!sides.has(t.id)) {
              sides.set(t.id, { ...t, state: "off", conns: new Map(), gits: new Map() });
              diff = true;
            }
            if (!staticIds.has(t.id)) dynamic.add(t.id);
          }
          for (const id of dynamic)
            if (!ids.has(id) && sides.get(id)?.state === "off") {
              sides.delete(id);
              dynamic.delete(id);
              discovered.delete(id);
              autoTried.delete(id);
              diff = true;
            }
          if (diff) changed();
          found.forEach((t) => autoStart(t.id));
        },
        () => {},
      )
      .finally(() => (discovering = undefined)));
  }

  // A saved Docker side that is not running starts when its container runs again, without a browser asking for a list.
  const poll = opts.discover
    ? setInterval(() => {
        if ([...saved.keys()].some((id) => saved.get(id)?.start !== false && isDocker(id) && !["ready", "starting"].includes(sides.get(id)?.state ?? ""))) void refresh(true);
      }, opts.pollMs ?? 30_000)
    : undefined;
  poll?.unref();

  /** The side row of a saved ID the hub does not list. */
  const missingRow = (id: string): SideInfo => {
    const blocked = blockedChecks.get(id);
    return { id, label: sideTarget(kindOf(id) ?? "wsl", nameOf(id)).label, state: "off", missing: true, ...(saved.has(id) && saved.get(id)?.start !== false && { autoStart: true as const }), ...(blocked && { blocked }) };
  };
  /** A configured Docker / SSH side that the last discovery did not list yet: shown in Settings as missing, never in normal selectors. */
  const isMissingNow = (id: string, s: Side | undefined) => configured.has(id) && needsDiscover(id) && !discovered.has(id) && (s?.state ?? "off") === "off";

  return {
    /** Configured sides only, local first. Self candidates and unconfigured discovered candidates are never listed. */
    list: (): SideInfo[] => {
      const rows: SideInfo[] = [];
      for (const s of sides.values()) {
        if (!configured.has(s.id) || selfSides.has(s.id)) continue;
        if (isMissingNow(s.id, s)) {
          rows.push(missingRow(s.id));
          continue;
        }
        const { id, label, state, message, phase, bundle, fallback, nodeNote, update, updatePending, mismatch, machine } = s;
        const blocked = blockedChecks.get(id);
        rows.push({
          id,
          label,
          state,
          ...(machine && { machine }),
          ...(message && { message }),
          ...(mismatch && { mismatch }),
          ...(phase && state === "starting" && { phase }),
          ...(bundle && state === "starting" && { bundle }),
          ...(fallback && (state === "starting" || state === "error" || (state === "off" && update)) && { fallback }),
          ...(nodeNote && state === "starting" && { nodeNote }),
          ...(saved.has(id) && saved.get(id)?.start !== false && { autoStart: true as const }),
          ...(updatePending && state === "ready" && { updatePending: true as const }),
          ...(saved.get(id)?.update === false && { autoUpdate: false as const }),
          ...(update && state === "off" && { update: true as const }),
          ...(blocked && state !== "ready" && { blocked }),
        });
      }
      for (const id of configured) if (!sides.has(id) && !selfSides.has(id)) rows.push(missingRow(id));
      return [{ id: LOCAL_SIDE, label: opts.localLabel ?? "Windows", state: "ready", hostname: opts.localHostname ?? osHostname(), ...(opts.localMachine && { machine: opts.localMachine }) }, ...rows];
    },
    /** Settings-only discovery (ADR-0048): read-only handshake; drops failures/Self, merges equal fingerprints, clears saved Self records and their Hub Data endpoints (`onSelf`). */
    async discoverCandidates(onSelf?: (id: string) => Promise<void> | void): Promise<SideDiscoveryResult> {
      const { candidates, selfIds } = await discoverSideCandidates({
        sources: opts.candidates ?? (() => Promise.resolve([])),
        handshake: opts.handshake ?? ((id: string) => handshakeCandidate(id)),
        selfFingerprint: opts.selfFingerprint ?? (() => localFingerprint()),
      });
      for (const c of candidates) for (const a of c.aliases) candidateIds.add(a.id);
      // A machine that is already a Configured Side is not a candidate to add again.
      const visible = candidates.filter((c) => !c.aliases.some((a) => configured.has(a.id)));
      if (selfIds.length) {
        let dirty = false;
        for (const id of selfIds) {
          selfSides.add(id);
          configured.delete(id);
          blockedChecks.delete(id);
          if (saved.delete(id)) dirty = true;
          attached.delete(id);
          clearTimeout(timers.get(id));
          timers.delete(id);
          const s = sides.get(id);
          if (s) {
            clearInterval(s.beat);
            if (s.state === "ready" && s.proc) s.proc.kill();
            delete s.lost;
            delete s.updatingRemote;
            delete s.updatePending;
            s.conns.clear();
            Object.assign(s, { state: "off" as const, proc: undefined, starting: undefined });
            delete s.message;
          }
          dropCwdOwner(id);
          dropSideOwnership(id);
          failDbRelays(id, `${s?.label ?? id} was removed`);
          routers.forEach((r) => r.detach(id));
          try {
            await onSelf?.(id);
          } catch (e) {
            console.error(`side ${id}: clearing Data endpoints failed: ${(e as Error).message}`);
          }
        }
        opts.attached?.write([...attached]);
        if (dirty) persist();
        changed();
      }
      return { candidates: visible };
    },
    /** "Start with Agent Deck" / "Update automatically" (side.prefs). False: no such side. Turning start on starts nothing now. */
    prefs(id: string, p: { start?: boolean; update?: boolean }): boolean {
      if (selfSides.has(id) || id === LOCAL_SIDE) return false;
      if (!(configured.has(id) || sides.has(id) || saved.has(id) || attached.has(id) || candidateIds.has(id))) return false;
      if (p.start === false) {
        const e = saved.get(id);
        if (e) {
          e.start = false;
          // A restart waiting for its timer shows `starting`: with auto-start off the side is off until Retry.
          const s = sides.get(id);
          clearTimeout(timers.get(id));
          if (timers.delete(id) && s && s.state === "starting" && !s.starting) Object.assign(s, { state: "off", message: undefined });
        }
      } else if (p.start === true) {
        const e = saved.get(id);
        if (e) delete e.start;
        else saved.set(id, { id });
        ensure(id);
        configured.add(id);
        // Next hub start, not now (a listed container would start at once).
        autoTried.add(id);
      }
      const e = saved.get(id);
      if (e && p.update !== undefined) p.update ? delete e.update : (e.update = false);
      if (e) persist();
      changed();
      return true;
    },
    docker: () => opts.dockerState?.(),
    /** A known Side by ID (configured, including an offline saved one, or discovered; never Self). UI selectors use `list()` and ready state. */
    has: (id: string) => (sides.has(id) || configured.has(id)) && !selfSides.has(id),
    /** Whether Settings may check / start / save / remove this Side ID (a configured Side or a discovered candidate). */
    manageable: (id: string) => id !== LOCAL_SIDE && !selfSides.has(id) && (configured.has(id) || sides.has(id) || saved.has(id) || attached.has(id) || candidateIds.has(id)),
    /** Removes a Configured Side from this Hub only: saved, attached, runtime connection and cache; the Side's data stays. */
    remove(id: string): boolean {
      if (selfSides.has(id) || id === LOCAL_SIDE) return false;
      if (!(configured.has(id) || saved.has(id) || attached.has(id))) return false;
      saved.delete(id);
      attached.delete(id);
      configured.delete(id);
      persist();
      opts.attached?.write([...attached]);
      clearTimeout(timers.get(id));
      timers.delete(id);
      autoTried.delete(id);
      exits.delete(id);
      blockedChecks.delete(id);
      const s = sides.get(id);
      if (s) {
        s.removed = true;
        clearInterval(s.beat);
        try {
          s.proc?.kill();
        } catch {
          // Already gone.
        }
        delete s.lost;
        delete s.updatingRemote;
        delete s.updatePending;
        delete s.mismatch;
        delete s.phase;
        delete s.bundle;
        delete s.fallback;
        delete s.nodeNote;
        delete s.update;
        delete s.blocked;
        s.conns.clear();
        Object.assign(s, { state: "off", proc: undefined, starting: undefined, message: undefined, running: false });
      }
      for (const reqId of [...(requestsOf.get(id) ?? [])]) forgetRequest(reqId);
      failDbRelays(id, `${s?.label ?? id} was removed`);
      requestsOf.delete(id);
      clashed.delete(id);
      dropSideOwnership(id);
      dropCwdOwner(id);
      dynamic.delete(id);
      discovered.delete(id);
      if (!staticIds.has(id)) sides.delete(id);
      routers.forEach((r) => r.detach(id));
      changed();
      return true;
    },
    /** The Hub there was started by an attach (ADR 0023): only such a Hub gets this Hub's settings; a Hub the user started keeps its own. */
    attachStarted: (id: string) => sides.get(id)?.startedBy === "attach",
    check,
    ready: () => [...sides.values()].filter((s) => s.state === "ready").map((s) => s.id),
    /** The ready `wsl:<x>` side whose distro `<x>` equals `distro` (case-insensitive). */
    wslReady: (distro: string) => [...sides.values()].find((s) => s.state === "ready" && s.id.toLowerCase() === `wsl:${distro}`.toLowerCase())?.id,
    /** Runs git in a ready side; rejects `SideGone` when it is not ready or ends meanwhile. */
    git(id: string, o: GitRunOptions): Promise<GitRunOutput> {
      const s = sides.get(id);
      if (s?.state !== "ready" || !s.proc) return Promise.reject(new SideGone(`${id} is not running`));
      if (o.killTree && !s.killTree) {
        const m = `The WSL side of ${id.replace(/^wsl:/, "")} runs an older version and cannot end a timed-out git; restart it (Settings › Sides).`;
        return Promise.reject(Object.assign(new Error(m), { stderr: m, stdout: Buffer.alloc(0) }));
      }
      const gid = ++nextGit;
      return new Promise((ok, fail) => {
        const timer = setTimeout(() => {
          s.gits.delete(gid);
          fail(Object.assign(new Error("git timed out"), { killed: true, stderr: "", stdout: Buffer.alloc(0) }));
        }, (o.timeout ?? 30_000) + 10_000);
        timer.unref();
        s.gits.set(gid, { ok, fail, timer });
        write(s, { g: gid, git: { cwd: o.cwd, args: o.args, env: o.env, input: o.input, timeout: o.timeout, maxBuffer: o.maxBuffer, killTree: o.killTree } });
      });
    },
    /** A manual start (Retry, Update, Open project): the exit count starts again. */
    start: (id: string, setup?: SideSetup) => (exits.delete(id), start(id, setup)),
    updateRemote,
    refresh,
    /** `ssh.add`: the host is written, then listed at once (the list is read again, not waited for). Resolves with the Side id. */
    async addSshHost(command: string, alias?: string): Promise<string> {
      if (!opts.addSshHost) throw new Error("ssh is not available on this machine.");
      const a = opts.addSshHost(command, alias);
      await refresh(true);
      const id = sideTarget("ssh", a).id;
      candidateIds.add(id);
      return id;
    },
    /** The hub can add SSH hosts, so the web shows the SSH kind with no host yet. */
    sshAvailable: !!opts.addSshHost,
    posixLocal: !!opts.posixLocal,
    open,
    connectDatabaseRelay,
    learn,
    requestSide,
    noteRequest,
    forgetRequest,
    clash,
    contest,
    contested,
    sessionSide,
    terminalSide,
    cwdSide,
    claimCwd,
    markLocal,
    pathSide,
    pathConflict,
    onChange(l: () => void) {
      changeListeners.add(l);
      return () => void changeListeners.delete(l);
    },
    /** GH-523: a ready side reports a session running or waiting (keep computer awake). */
    anyRunning: () => [...sides.values()].some((s) => s.state === "ready" && !!s.running),
    onRunning(l: () => void) {
      runningListeners.add(l);
      return () => void runningListeners.delete(l);
    },
    addRouter: (r: Router) => void routers.add(r),
    removeRouter: (r: Router) => void routers.delete(r),
    close: () => {
      closing = true;
      clearInterval(poll);
      timers.forEach((t) => clearTimeout(t));
      timers.clear();
      for (const id of [...dbRelays.keys()]) failDbRelays(id, "closed");
      for (const id of sides.keys()) dropSideOwnership(id);
      sides.forEach((s) => s.proc?.kill());
    },
  };
}

export type Sides = ReturnType<typeof createSides>;
type Router = { attach(id: string): void; detach(id: string): void };

/** The local daemon's answer to one message: its reply or error. */
type LocalCall = (msg: ClientMessage) => Promise<ServerMessage>;

type ListLike = {
  sessions: { id: string; cwd: string; lastActivity: number }[];
  projects?: string[];
  recentProjects?: { cwd: string; lastActivity: number }[];
  worktrees?: Record<string, { path: string }[]>;
  origins?: Record<string, string>;
  ids?: string[];
  delta?: true;
  [k: string]: unknown;
};

/** The terminal stream frames of a Side: ownership is checked synchronously before the slow claim chain (ADR-0053). */
type TerminalFrameMessage = Extract<ServerMessage, { type: "terminal.output" | "terminal.exit" | "terminal.geometry" }>;
/** One entry of the per-(side, terminal) staging queue: an arrival-order frame, or a `tui.attach.result` barrier. */
type TerminalStageEntry = { kind: "frame"; frame: TerminalFrameMessage; bytes: number } | { kind: "barrier"; reqId: string; released?: "ok" | "fail" };
type TerminalStage = { entries: TerminalStageEntry[]; bytes: number; frameCount: number; recovering: boolean };
/** A browser-forwarded request: its kind and the fields needed to reconcile terminal ownership on its reply. */
type ForwardedEntry = { type: string; sessionId?: string; terminalId?: string; cwd?: string };
/** Per-session/terminal staging bound while a Side terminal frame waits for ownership or its attach result (ADR-0053). */
const STAGING_MAX_BYTES = 2 * 1024 * 1024;
const STAGING_MAX_FRAMES = 10_000;
/** A guard against a Side naming unbounded unknown terminals while none of them is claimed. */
const STAGING_MAX_TERMINALS = 256;
/** Bounded negative ownership cache (local sessions) per Side/router. */
const MAX_DENIED_SESSIONS = 1_000;
const isTerminalFrame = (m: ServerMessage): m is TerminalFrameMessage => m.type === "terminal.output" || m.type === "terminal.exit" || m.type === "terminal.geometry";

/**
 * Per browser connection: forwards each request to its Side. `session.list` pulls one target (the Hub's list by default or
 * `"local"`, a Side's list by its id, ADR 0048). `local` handles a message in this daemon and sends to the browser; `localCall`
 * returns the local answer instead. `isLocalSession`: this daemon has the session (live or as a transcript inside its roots).
 */
export function createRouter(opts: {
  sides: Sides;
  /** Fixed whole-machine trust of the browser connection this router serves (ADR 0015). */
  machineTrust?: boolean;
  send: (m: ServerMessage) => void;
  /** Sends an already serialized frame (shared side broadcast text); falls back to `send` when absent. */
  sendSerialized?: (data: string) => void;
  local: (msg: ClientMessage) => Promise<void>;
  localCall: LocalCall;
  isLocalSession: (id: string) => Promise<boolean>;
  /** The local IDs of the cached transcript scan: a Side `session.list`'s claims answer from it instead of one `isLocalSession` lookup per side ID. Absent: `isLocalSession`. */
  localSessionIds?: () => Promise<Set<string>>;
  /** fs.media of a side's path: the hub serves it (server.ts sideMedia); `call` asks that side. Absent: refused with side_unsupported. */
  /** Longest wait for one media piece from a side (default MEDIA_PIECE_TIMEOUT_MS). */
  mediaTimeoutMs?: number;
  /** Longest wait for a side's list in the lookup of an unlisted session ID (default LOOKUP_TIMEOUT_MS); no answer: the side lists nothing. */
  lookupTimeoutMs?: number;
  /** Per-terminal staging bound while a Side terminal frame awaits ownership/attach (default 2 MiB, ADR-0053). */
  stagingMaxBytes?: number;
  /** fs.media of a side's path and Hub re-signing/proxying of tui.image / tui.transcriptMedia (server.ts sideMedia); `call` asks that side. Absent: refused with side_unsupported. */
  media?: (id: string, msg: Extract<ClientMessage, { type: "fs.media" | "tui.image" | "tui.transcriptMedia" }>, call: (m: ClientMessage) => Promise<ServerMessage>) => Promise<ServerMessage>;
  /** artifact.preview of a side's session: the hub forwards it, issues its own URL for the side's page and streams the bytes (server.ts sidePage); `call` asks that side. Absent: refused with side_unsupported. */
  page?: (id: string, msg: ClientMessage, call: (m: ClientMessage) => Promise<ServerMessage>) => Promise<ServerMessage>;
  /** fs.openExternal / machine.openExternal of an SSH Side for a Host-local browser (ADR 0032): validates the path on the Side and opens it in the Hub machine's editor (Remote-SSH); `call` asks that Side. Absent: refused with side_unsupported. */
  remoteApp?: (id: string, msg: Extract<ClientMessage, { type: "fs.openExternal" | "machine.openExternal" }>, call: (m: ClientMessage) => Promise<ServerMessage>) => Promise<ServerMessage>;
  /** Hub-owned Data endpoint store/relays (ADR-0048): Side `databases.*` requests get their endpoints allocated on the Hub. */
  databaseEndpoints?: DatabasesEndpointManager;
}) {
  const { sides, send } = opts;
  const conns = new Map<string, Conn>();
  /** Answers of side requests the router asked itself (fan-outs, media pieces), by internal reqId. */
  const own = new Map<string, (m: ServerMessage) => void>();
  /** Calls waiting for a side's answer, by their hub reqId: detach settles them. */
  const pending = new Map<string, { id: string; settle: (m: ServerMessage) => void; type: string }>();
  let nextReq = 1;
  /** Requests forwarded to each side, by the browser's reqId: only a reply or error to one of these is accepted from that side (GH-279). */
  const forwarded = new Map<string, Map<string, ForwardedEntry>>();
  /** Arrival-ordered terminal frames staged per (side, terminalId) while ownership or an attach result is pending. */
  const stages = new Map<string, TerminalStage>();
  const stagingMaxBytes = opts.stagingMaxBytes ?? STAGING_MAX_BYTES;
  /** In-flight session claims shared by terminal fast paths, replies and attach results (one slow local check per session). */
  const claims = new Map<string, Promise<boolean>>();
  /** Per-terminal attach-result handling chains: serialized per terminal, never blocked by another session's slow claim. */
  const attachTails = new Map<string, Promise<void>>();
  /** Sessions this router proved are local (or otherwise not this Side's) while no owner entry exists: stops repeated disk checks. */
  const deniedSessions = new Map<string, Set<string>>();
  /** Terminal IDs a Side's create/list replies named under a cwd, to reconcile only an unambiguously absent terminal. */
  const terminalCwd = new Map<string, Map<string, string>>();
  /** Connection generation per Side: a claim that started before a reconnect must not write ownership into the new pipe. */
  const sideGenerations = new Map<string, number>();
  /** Deadlines of timed browser-forwarded requests and hub-originated sideCall requests (ADR-0054 D6). */
  const forwardedLedger = createSideRequestLedger();
  const callLedger = createSideRequestLedger();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const clearDeadlineTimer = () => {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    deadlineTimer = undefined;
  };
  const scheduleDeadline = () => {
    clearDeadlineTimer();
    const now = Date.now();
    const delays = [forwardedLedger.nextDelay(now), callLedger.nextDelay(now)].filter((d): d is number => d !== undefined);
    if (!delays.length) return;
    deadlineTimer = setTimeout(() => {
      deadlineTimer = undefined;
      fireDue();
    }, Math.min(...delays));
    deadlineTimer.unref?.();
  };
  const timeoutError = (reqId: string, type: string): ServerMessage => ({ type: "error", reqId, code: "internal_error", message: `side request timed out: ${type}` });
  function fireDue(): void {
    const now = Date.now();
    const dueForwarded = forwardedLedger.takeDue(now);
    const dueCalls = callLedger.takeDue(now);
    for (const due of dueForwarded) {
      const f = forwarded.get(due.side);
      const entry = f?.get(due.reqId);
      if (!f?.delete(due.reqId)) continue;
      if (entry?.type === "tui.attach") settleAttachBarrier(due.side, entry.sessionId, due.reqId, false);
      send(timeoutError(due.reqId, entry?.type ?? "request"));
    }
    for (const due of dueCalls) {
      const pend = pending.get(due.reqId);
      if (!pend) {
        own.delete(due.reqId);
        continue;
      }
      pend.settle(timeoutError(due.reqId, pend.type));
    }
    scheduleDeadline();
  }
  const { noteRequest, requestSide, forgetRequest } = sides;
  /**
   * A side owns a session ID only when it was told so by a reply to a request it was sent (or by its own /clear heir): never an
   * ID the local daemon has or another side owns. Returns whether `id` now belongs to `side`.
   */
  async function claimSession(side: string, sessionId: string, isLocal: (id: string) => Promise<boolean> = opts.isLocalSession): Promise<boolean> {
    const owner = sides.sessionSide.get(sessionId);
    if (owner) return owner === side;
    if (sides.contested.has(sessionId)) return false;
    const generation = sideGenerations.get(side);
    const stillConnected = () => conns.has(side) && sideGenerations.get(side) === generation;
    if (await isLocal(sessionId)) {
      if (stillConnected()) sides.clash(side, sessionId);
      return false;
    }
    // The side may have exited or reconnected while the local check ran: never leave a stale ownership for a gone pipe.
    if (!stillConnected()) return false;
    // Another claim may have won while the local check ran.
    const now = sides.sessionSide.get(sessionId);
    if (now) return now === side;
    if (sides.contested.has(sessionId)) return false;
    sides.sessionSide.set(sessionId, side);
    return true;
  }
  const stageKey = (side: string, terminalId: string) => `${side}\u0000${terminalId}`;
  const claimKey = (side: string, sessionId: string) => `${side}\u0000${sessionId}`;
  const frameBytes = (m: TerminalFrameMessage) => (m.type === "terminal.output" ? Buffer.byteLength(m.data, "utf8") : 0);
  const newStage = (): TerminalStage => ({ entries: [], bytes: 0, frameCount: 0, recovering: false });
  const pruneStage = (key: string) => {
    const s = stages.get(key);
    if (s && !s.recovering && s.entries.length === 0) stages.delete(key);
  };
  /** The optional `reset` field of `terminal.output` is the approved recovery frame (data: ""): older clients ignore it. */
  const sendTerminalReset = (side: string, terminalId: string) =>
    send({ type: "terminal.output", terminalId, data: "", reset: true, side } as unknown as ServerMessage);
  /** Delivers one terminal stream frame and ends shell terminal ownership on exit (TUI terminals resolve by session ownership). */
  function deliverTerminalFrame(side: string, frame: TerminalFrameMessage): void {
    if (frame.type === "terminal.exit") {
      const terminalId = frame.terminalId;
      if (tuiSessionOf(terminalId) === undefined) {
        if (sides.terminalSide.get(terminalId) === side) sides.terminalSide.delete(terminalId);
        terminalCwd.get(side)?.delete(terminalId);
      }
    }
    send(withSide(side, frame));
  }
  /**
   * Delivers staged frames in arrival order until an unreleased attach barrier blocks; failed barriers drop their
   * following segment (never a silent splice) and successful ones let the next segment flow after the reply.
   */
  function pumpStage(side: string, terminalId: string): void {
    const key = stageKey(side, terminalId);
    const stage = stages.get(key);
    if (!stage) return;
    const entries = stage.entries;
    let i = 0;
    let drop = false;
    while (i < entries.length) {
      const e = entries[i]!;
      if (e.kind === "frame") {
        stage.bytes -= e.bytes;
        stage.frameCount -= 1;
        if (!drop) {
          deliverTerminalFrame(side, e.frame);
          if (e.frame.type === "terminal.exit") {
            stages.delete(key);
            return;
          }
        }
        i++;
        continue;
      }
      if (e.released === undefined) break;
      drop = e.released === "fail";
      i++;
    }
    if (i > 0) entries.splice(0, i);
    pruneStage(key);
  }
  /** Stages a frame for a terminal whose ownership or attach result is pending; overflow resets to snapshot recovery. */
  function appendStagedFrame(side: string, terminalId: string, frame: TerminalFrameMessage): void {
    const key = stageKey(side, terminalId);
    let stage = stages.get(key);
    if (!stage) {
      if (stages.size >= STAGING_MAX_TERMINALS) {
        sendTerminalReset(side, terminalId);
        return;
      }
      stage = newStage();
      stages.set(key, stage);
    }
    const bytes = frameBytes(frame);
    if (stage.bytes + bytes > stagingMaxBytes || stage.frameCount + 1 > STAGING_MAX_FRAMES) {
      // Drop the staged prefix and ask the browser terminal to re-attach a fresh snapshot: never deliver a torn splice.
      stage.entries = stage.entries.filter((e): e is Extract<TerminalStageEntry, { kind: "barrier" }> => e.kind === "barrier");
      stage.bytes = 0;
      stage.frameCount = 0;
      stage.recovering = true;
      sendTerminalReset(side, terminalId);
      return;
    }
    stage.entries.push({ kind: "frame", frame, bytes });
    stage.bytes += bytes;
    stage.frameCount += 1;
  }
  function dropStageFrames(side: string, terminalId: string): void {
    const key = stageKey(side, terminalId);
    const stage = stages.get(key);
    if (!stage) return;
    stage.entries = stage.entries.filter((e): e is Extract<TerminalStageEntry, { kind: "barrier" }> => e.kind === "barrier");
    stage.bytes = 0;
    stage.frameCount = 0;
    pruneStage(key);
  }
  function clearSideState(side: string): void {
    const prefix = `${side}\u0000`;
    for (const key of [...stages.keys()]) if (key.startsWith(prefix)) stages.delete(key);
    for (const key of [...claims.keys()]) if (key.startsWith(prefix)) claims.delete(key);
    for (const key of [...attachTails.keys()]) if (key.startsWith(prefix)) attachTails.delete(key);
    deniedSessions.delete(side);
    terminalCwd.delete(side);
  }
  function denySession(side: string, sessionId: string): void {
    let set = deniedSessions.get(side);
    if (!set) deniedSessions.set(side, (set = new Set()));
    set.add(sessionId);
    if (set.size > MAX_DENIED_SESSIONS) set.delete(set.values().next().value!);
  }
  /** Claims once per (side, session), flushing its staged continuation or remembering a definite local/contested result. */
  function claimShared(side: string, sessionId: string): Promise<boolean> {
    const key = claimKey(side, sessionId);
    const existing = claims.get(key);
    if (existing) return existing;
    const generation = sideGenerations.get(side);
    const claim = claimSession(side, sessionId)
      .then((ok) => {
        if (!conns.has(side) || sideGenerations.get(side) !== generation) return ok;
        if (ok) pumpStage(side, tuiTerminalId(sessionId));
        else {
          if (!sides.sessionSide.has(sessionId) && !sides.contested.has(sessionId)) denySession(side, sessionId);
          dropStageFrames(side, tuiTerminalId(sessionId));
        }
        return ok;
      })
      .catch((e) => {
        console.error(`side ${side}: ownership check for ${sessionId} failed: ${(e as Error).message}`);
        return false;
      })
      .finally(() => {
        if (claims.get(key) === claim) claims.delete(key);
      });
    claims.set(key, claim);
    return claim;
  }
  function pushBarrier(side: string, sessionId: string, reqId: string): void {
    const key = stageKey(side, tuiTerminalId(sessionId));
    let stage = stages.get(key);
    if (!stage) {
      stage = newStage();
      stages.set(key, stage);
    }
    if (!stage.entries.some((e) => e.kind === "barrier" && e.reqId === reqId)) stage.entries.push({ kind: "barrier", reqId });
    // A fresh reply/attach result starts the live flush for this terminal even after an overflow recovery pause.
    stage.recovering = false;
  }
  function noteAttachResultArrival(side: string, m: Extract<ServerMessage, { type: "tui.attach.result" }>): void {
    const reqId = typeof m.reqId === "string" && m.reqId !== "" ? m.reqId : undefined;
    if (!reqId) return;
    const entry = forwarded.get(side)?.get(reqId);
    if (!entry || entry.type !== "tui.attach") return;
    const sessionId = typeof m.sessionId === "string" && m.sessionId !== "" ? m.sessionId : entry.sessionId;
    if (sessionId) pushBarrier(side, sessionId, reqId);
  }
  const replySessionId = (m: ServerMessage): string | undefined => {
    if (m.type !== "reply") return undefined;
    const r = m.result as { session?: { id?: unknown } } | null;
    return r && typeof r === "object" && typeof r.session?.id === "string" ? r.session.id : undefined;
  };
  function settleAttachBarrier(side: string, sessionId: string | undefined, reqId: string | undefined, success: boolean): void {
    if (!sessionId) return;
    const terminalId = tuiTerminalId(sessionId);
    const key = stageKey(side, terminalId);
    const stage = stages.get(key);
    if (!stage) return;
    const marker = stage.entries.find((e): e is Extract<TerminalStageEntry, { kind: "barrier" }> => e.kind === "barrier" && (reqId === undefined || e.reqId === reqId));
    if (!marker) return;
    marker.released = success ? "ok" : "fail";
    pumpStage(side, terminalId);
  }
  const hasPendingShellResolve = (side: string): boolean => {
    const f = forwarded.get(side);
    if (!f) return false;
    for (const e of f.values()) if (e.type === "terminal.create" || e.type === "terminal.list") return true;
    return false;
  };
  /** Shell terminals learn ownership from create/list replies: flush staged shell frames in order once that reply is sent. */
  function flushShellStages(side: string): void {
    const prefix = `${side}\u0000`;
    for (const [key] of [...stages]) {
      if (!key.startsWith(prefix)) continue;
      const terminalId = key.slice(prefix.length);
      if (tuiSessionOf(terminalId) !== undefined) continue;
      const owner = sides.terminalSide.get(terminalId);
      if (owner !== undefined && owner !== side) {
        stages.delete(key);
        continue;
      }
      if (owner === undefined && hasPendingShellResolve(side)) continue;
      const stage = stages.get(key);
      if (!stage) continue;
      if (stage.recovering) stage.recovering = false;
      pumpStage(side, terminalId);
    }
  }
  function rememberCreatedTerminalCwd(side: string, m: Extract<ServerMessage, { type: "reply" }>, cwd: string | undefined): void {
    if (!cwd) return;
    const r = m.result as { terminal?: { id?: unknown } } | null;
    const tid = r && typeof r === "object" ? r.terminal?.id : undefined;
    if (typeof tid !== "string") return;
    let map = terminalCwd.get(side);
    if (!map) terminalCwd.set(side, (map = new Map()));
    map.set(tid, cwd);
  }
  /** Reconciles only terminals known under the listed cwd: absence from one cwd's list never proves another cwd's terminal gone. */
  function reconcileTerminalList(side: string, m: Extract<ServerMessage, { type: "reply" }>, cwd: string | undefined): void {
    const r = m.result as { terminals?: unknown } | null;
    if (!cwd || !r || typeof r !== "object" || !Array.isArray(r.terminals)) return;
    let cwds = terminalCwd.get(side);
    if (!cwds) terminalCwd.set(side, (cwds = new Map()));
    const listed = new Set<string>();
    for (const t of r.terminals) {
      const tid = t && typeof t === "object" ? (t as { id?: unknown }).id : undefined;
      if (typeof tid === "string") (listed.add(tid), cwds.set(tid, cwd));
    }
    for (const [tid, owner] of [...sides.terminalSide]) {
      if (owner !== side || cwds.get(tid) !== cwd || listed.has(tid)) continue;
      sides.terminalSide.delete(tid);
      cwds.delete(tid);
      stages.delete(stageKey(side, tid));
    }
  }
  function clearClosedTerminal(side: string, terminalId: string | undefined): void {
    if (!terminalId) return;
    if (sides.terminalSide.get(terminalId) === side) sides.terminalSide.delete(terminalId);
    terminalCwd.get(side)?.delete(terminalId);
    stages.delete(stageKey(side, terminalId));
  }
  /** Synchronous O(1) terminal fast path, off the serial tail: cache hit delivers now; cache miss stages in arrival order. */
  function handleTerminalFrame(side: string, m: TerminalFrameMessage): void {
    const terminalId = m.terminalId;
    const key = stageKey(side, terminalId);
    const sessionId = tuiSessionOf(terminalId);
    let state: "owned" | "other" | "unknown";
    if (sessionId !== undefined) {
      if (sides.contested.has(sessionId)) state = "other";
      else {
        const owner = sides.sessionSide.get(sessionId);
        if (owner !== undefined) state = owner === side ? "owned" : "other";
        else if (deniedSessions.get(side)?.has(sessionId)) state = "other";
        else state = "unknown";
      }
    } else {
      const owner = sides.terminalSide.get(terminalId);
      if (owner !== undefined) state = owner === side ? "owned" : "other";
      else state = hasPendingShellResolve(side) ? "unknown" : "owned";
    }
    let stage = stages.get(key);
    if (state === "other") {
      if (stage) dropStageFrames(side, terminalId);
      return;
    }
    if (stage?.recovering) {
      if (m.type === "terminal.exit") {
        stages.delete(key);
        deliverTerminalFrame(side, m);
        return;
      }
      if (sessionId !== undefined) return; // paused until a fresh tui.attach.result restarts snapshot + live output
      if (state !== "owned") return;
      stage.recovering = false;
    }
    const hasBarrier = !!stage && stage.entries.some((e) => e.kind === "barrier");
    if (hasBarrier) {
      appendStagedFrame(side, terminalId, m);
      if (sessionId !== undefined && state === "unknown") void claimShared(side, sessionId);
      return;
    }
    if (state === "owned") {
      pumpStage(side, terminalId);
      deliverTerminalFrame(side, m);
      return;
    }
    appendStagedFrame(side, terminalId, m);
    if (sessionId !== undefined) void claimShared(side, sessionId);
  }
  const noteReply = async (id: string, m: Extract<ServerMessage, { type: "reply" }>, kind: string): Promise<boolean> => {
    const r = m.result as { session?: { id?: unknown }; snapshot?: { heads?: { part?: unknown }[]; page?: { parts?: unknown[] }; aux?: { part?: unknown }[] }; page?: { parts?: unknown[] } } | null;
    if (!r || typeof r !== "object") return true;
    if (typeof r.session?.id === "string" && !(await claimShared(id, r.session.id))) return false;
    sides.learn(id, m, kind);
    const parts = [...(r.snapshot?.heads?.map((h) => h.part) ?? []), ...(r.snapshot?.page?.parts ?? []), ...(r.snapshot?.aux?.map((a) => a.part) ?? []), ...(r.page?.parts ?? [])];
    // A snapshot answered to `known` holds {ref} entries (GH-771): not parts, nothing to note.
    for (const p of parts) if (!(p && typeof p === "object" && "ref" in p)) noteRequest(id, p as never);
    return true;
  };
  const sideConflict = (reqId: string): ServerMessage => ({ type: "error", reqId, code: "side_conflict", message: "more than one side has this session" });
  const conflict = (m: ServerMessage & { reqId?: string }): ServerMessage => ({ type: "error", reqId: m.reqId, code: "side_conflict", message: "the side named a session it does not own" });
  /** Stamps the source Side on the event frames a Side forwards to the browser (ADR 0048). */
  const withSide = (id: string, m: ServerMessage): ServerMessage => {
    switch (m.type) {
      case "reply":
      case "error":
      case "fs.changed":
      case "sessions.changed":
      case "sessions.search.result":
      case "project.clone.progress":
      case "terminal.output":
      case "terminal.exit":
      case "terminal.geometry":
      case "tui.attach.result":
      case "tui.state":
      case "permission":
      case "permission.resolved":
      case "transcript.changed":
      case "settings_changed":
        return { ...m, side: id };
      default:
        return m;
    }
  };
  /** The session a Side event belongs to (tui:<sessionId> for terminal frames), else undefined. */
  const eventSessionId = (m: ServerMessage): string | undefined => {
    switch (m.type) {
      case "tui.state":
      case "permission":
      case "permission.resolved":
      case "transcript.changed":
        return m.sessionId;
      case "terminal.output":
      case "terminal.exit":
      case "terminal.geometry":
        return tuiSessionOf(m.terminalId);
      default:
        return undefined;
    }
  };
  /**
   * `tui.attach.result` is the special reply of a forwarded `tui.attach` (ADR 0048): validate it, clear the pending
   * request, claim the session and stamp its Side. It runs on the per-terminal attach chain, so another session's slow
   * claim never delays it, and its reply is delivered as one atomic unit before the terminal's staged live frames.
   */
  async function handleAttachResult(id: string, m: Extract<ServerMessage, { type: "tui.attach.result" }>): Promise<void> {
    const reqId = typeof m.reqId === "string" && m.reqId !== "" ? m.reqId : undefined;
    const f = forwarded.get(id);
    const entry = reqId ? f?.get(reqId) : undefined;
    const barrierSession = typeof m.sessionId === "string" && m.sessionId !== "" ? m.sessionId : entry?.sessionId;
    if (!reqId || !f || !entry) {
      // A duplicate or stale result must not leave its barrier behind: release whatever its reqId still holds.
      if (reqId) settleAttachBarrier(id, barrierSession, reqId, true);
      return;
    }
    f.delete(reqId);
    forwardedLedger.remove(reqId);
    scheduleDeadline();
    const bad = (message: string) => {
      settleAttachBarrier(id, barrierSession, reqId, false);
      send({ type: "error", reqId, code: "bad_side_reply", message });
    };
    if (entry.type !== "tui.attach") return bad("the Side sent an attach result for another request");
    const okShape =
      typeof m.sessionId === "string" &&
      m.sessionId.length > 0 &&
      typeof m.terminalId === "string" &&
      m.terminalId === tuiTerminalId(m.sessionId) &&
      typeof m.scrollback === "string" &&
      Number.isInteger(m.cols) &&
      m.cols >= 1 &&
      m.cols <= 1000 &&
      Number.isInteger(m.rows) &&
      m.rows >= 1 &&
      m.rows <= 1000;
    if (!okShape || (entry.sessionId !== undefined && entry.sessionId !== m.sessionId)) return bad("the Side sent an unusable attach reply");
    if (!(await claimShared(id, m.sessionId))) {
      settleAttachBarrier(id, m.sessionId, reqId, false);
      if (!conns.has(id)) return send({ type: "error", reqId, code: "side_not_ready", message: `${id} is not running` });
      return send(conflict(m));
    }
    if (!conns.has(id)) {
      settleAttachBarrier(id, m.sessionId, reqId, false);
      return send({ type: "error", reqId, code: "side_not_ready", message: `${id} is not running` });
    }
    send({ ...m, side: id });
    settleAttachBarrier(id, m.sessionId, reqId, true);
  }
  /** Handles one attach result on its terminal's own chain: ordered per terminal, independent of other sessions' claims. */
  function scheduleAttachResult(id: string, m: Extract<ServerMessage, { type: "tui.attach.result" }>): void {
    const sessionId = typeof m.sessionId === "string" && m.sessionId !== "" ? m.sessionId : undefined;
    const key = stageKey(id, sessionId !== undefined ? tuiTerminalId(sessionId) : `${typeof m.terminalId === "string" ? m.terminalId : "attach"}`);
    const prev = attachTails.get(key) ?? Promise.resolve();
    const next = prev
      .then(() => handleAttachResult(id, m))
      .catch((e) => {
        const reqId = typeof m.reqId === "string" && m.reqId !== "" ? m.reqId : undefined;
        settleAttachBarrier(id, sessionId, reqId, false);
        console.error(`side ${id}: ${(e as Error).message}`);
      })
      .finally(() => {
        if (attachTails.get(key) === next) attachTails.delete(key);
      });
    attachTails.set(key, next);
  }
  /** A forwarded Side terminal reply names its Side on each TerminalInfo (ADR 0048). */
  const stampTerminalReply = (id: string, kind: string, m: Extract<ServerMessage, { type: "reply" }>): ServerMessage => {
    if (kind !== "terminal.create" && kind !== "terminal.list") return m;
    const r = m.result as { terminal?: unknown; terminals?: unknown } | null;
    if (!r || typeof r !== "object") return m;
    const withSide = (t: unknown) => (t && typeof t === "object" && !Array.isArray(t) ? { ...(t as object), side: id } : t);
    const terminal = Object.hasOwn(r, "terminal") ? withSide(r.terminal) : undefined;
    const terminals = Array.isArray(r.terminals) ? r.terminals.map(withSide) : undefined;
    if (terminal === undefined && terminals === undefined) return m;
    return { ...m, result: { ...r, ...(terminal !== undefined && { terminal }), ...(terminals !== undefined && { terminals }) } };
  };
  /** One message of side `id`, after the ones before it (a claim may wait for the local check). */
  const onSide = async (id: string, m: ServerMessage, rawM?: string) => {
    if (m.type === "tui.attach.result") return handleAttachResult(id, m);
    if (m.type === "reply" || m.type === "error" || isStreamed(m)) {
      const reqId = m.reqId;
      let kind = "";
      let entry: ForwardedEntry | undefined;
      if (reqId && own.has(reqId)) {
        // A hub request: only the side it was sent to answers it.
        if (pending.get(reqId)?.id !== id) return;
        if (m.type === "reply" && !(await noteReply(id, m, pending.get(reqId)!.type))) return own.get(reqId)!(conflict(m)), own.delete(reqId);
        own.get(reqId)?.(m);
        own.delete(reqId);
        return;
      }
      // An error may carry no reqId (a message the side could not parse); everything else answers a forwarded request.
      if (!(m.type === "error" && !reqId)) {
        const f = forwarded.get(id);
        if (!reqId || !f?.has(reqId)) return;
        entry = f.get(reqId);
        kind = entry!.type;
        // A search streams results before its reply.
        if (!isStreamed(m)) {
          f.delete(reqId);
          forwardedLedger.remove(reqId);
          scheduleDeadline();
        }
      }
      if (m.type === "reply") {
        // A reply naming a session holds its terminal frames (after this reply in the Side stream) until the reply is sent.
        const sid = replySessionId(m);
        if (sid && reqId) pushBarrier(id, sid, reqId);
        if (!(await noteReply(id, m, kind))) {
          if (sid && reqId) settleAttachBarrier(id, sid, reqId, false);
          return send(conflict(m));
        }
        send(withSide(id, stampTerminalReply(id, kind, m)));
        if (sid && reqId) settleAttachBarrier(id, sid, reqId, true);
        if (kind === "terminal.create") rememberCreatedTerminalCwd(id, m, entry?.cwd);
        if (kind === "terminal.list") reconcileTerminalList(id, m, entry?.cwd);
        if (kind === "terminal.close") clearClosedTerminal(id, entry?.terminalId);
        if (kind === "terminal.create" || kind === "terminal.list") flushShellStages(id);
        return;
      }
      return send(withSide(id, m));
    }
    // The browser's connection has the Hub's identity and epoch (GH-771); a side's hello would replace it.
    if (m.type === "daemon_hello") return;
    // Events of one Side never apply to a session another Side owns (or one no Side owns because it is contested).
    const sessionId = eventSessionId(m);
    if (sessionId && sides.contested.has(sessionId)) return;
    const owner = sessionId ? sides.sessionSide.get(sessionId) : undefined;
    if (owner && owner !== id) return;
    // A side deletes its own sessions from the list only.
    if (m.type === "sessions.changed" && m.deleted !== undefined && sides.sessionSide.get(m.deleted) !== id) return send({ type: "sessions.changed", side: id });
    // A shell terminal's exit ends its ownership entry (TUI `tui:` terminals resolve by session ownership instead).
    if (m.type === "terminal.exit" && tuiSessionOf(m.terminalId) === undefined && sides.terminalSide.get(m.terminalId) === id) sides.terminalSide.delete(m.terminalId);
    const out = withSide(id, m);
    if (opts.sendSerialized && rawM !== undefined && m.type !== "terminal.output") return opts.sendSerialized(serializedSideEvent(id, rawM, out));
    send(out);
  };
  const router: Router = {
    attach(id) {
      if (conns.has(id)) return;
      sideGenerations.set(id, (sideGenerations.get(id) ?? 0) + 1);
      // Messages of one side are handled in order on the tail; terminal frames take the synchronous fast path and
      // attach results their per-terminal chain so neither waits on another session's slow ownership claim.
      let tail: Promise<unknown> = Promise.resolve();
      const onMessage = (m: ServerMessage, rawM?: string) => {
        if (isTerminalFrame(m)) {
          try {
            handleTerminalFrame(id, m);
          } catch (e) {
            console.error(`side ${id}: ${(e as Error).message}`);
          }
          return;
        }
        if (m.type === "tui.attach.result") {
          try {
            noteAttachResultArrival(id, m);
            scheduleAttachResult(id, m);
          } catch (e) {
            console.error(`side ${id}: ${(e as Error).message}`);
          }
          return;
        }
        tail = tail.then(() => onSide(id, m, rawM)).catch((e) => console.error(`side ${id}: ${(e as Error).message}`));
      };
      const c = sides.open(id, onMessage, opts.machineTrust === true);
      if (!c) return;
      forwarded.set(id, new Map());
      forwardedLedger.takeSide(id);
      callLedger.takeSide(id);
      scheduleDeadline();
      conns.set(id, c);
      if (sides.attachStarted(id)) void syncSettings(id);
      // Its projects and sessions join the list.
      send({ type: "sessions.changed" });
    },
    detach(id) {
      if (!conns.delete(id)) return;
      sideGenerations.set(id, (sideGenerations.get(id) ?? 0) + 1);
      const f = forwarded.get(id);
      forwarded.delete(id);
      // Browser-forwarded requests waiting for this pipe end with side_not_ready (their browser pending settles).
      if (f) for (const reqId of f.keys()) send({ type: "error", reqId, code: "side_not_ready", message: `${id} stopped` });
      forwardedLedger.takeSide(id);
      // A call the side can no longer answer ends with side_not_ready (a GET /media waiting for a piece ends).
      for (const [reqId, pend] of pending) if (pend.id === id) pend.settle({ type: "error", reqId, code: "side_not_ready", message: `${id} stopped` });
      callLedger.takeSide(id);
      clearSideState(id);
      scheduleDeadline();
      send({ type: "sessions.changed" });
    },
  };

  /** A side's answer to `msg`; an error answer when the side is gone. Explicit `timeoutMs` always wins; `null`/0 keeps the long-path no-timeout behavior. */
  const sideCall = (id: string, msg: ClientMessage, timeoutMs?: number | null) =>
    new Promise<ServerMessage>((resolve) => {
      const c = conns.get(id);
      if (!c) return resolve({ type: "error", reqId: msg.reqId, code: "side_not_ready", message: `${id} is not running` });
      const reqId = `hub:${nextReq++}`;
      const settle = (m: ServerMessage) => {
        callLedger.remove(reqId);
        own.delete(reqId);
        pending.delete(reqId);
        scheduleDeadline();
        resolve({ ...m, reqId: msg.reqId } as ServerMessage);
      };
      own.set(reqId, settle);
      pending.set(reqId, { id, settle, type: msg.type });
      const policy = sideRequestPolicy(msg.type);
      const ms = timeoutMs === null ? undefined : timeoutMs !== undefined ? (timeoutMs > 0 ? timeoutMs : undefined) : policy.timeoutMs;
      if (ms !== undefined) {
        callLedger.add(reqId, { side: id, deadline: Date.now() + ms, kind: policy.kind });
        scheduleDeadline();
      }
      c.send({ ...msg, reqId } as ClientMessage);
    });
  const call = (id: string, msg: ClientMessage, timeoutMs?: number | null) => (id === LOCAL_SIDE ? opts.localCall(msg) : sideCall(id, msg, timeoutMs));

  /** `databases.*` on a Side (ADR-0048): the Side returns its raw sources/descriptor/Project scope; the Hub allocates/listens the Data endpoint and relays bytes through the Side pipe. */
  async function sideDatabases(id: string, msg: Msg): Promise<void> {
    const manager = opts.databaseEndpoints;
    if (!manager) return send({ type: "error", reqId: msg.reqId, code: "side_unsupported", message: "Databases are not available for Sides" });
    const { side: _side, ...rest } = msg;
    const reply = await sideCall(id, rest as ClientMessage);
    if (reply.type !== "reply") return send(reply.type === "error" ? { ...reply, reqId: msg.reqId } : reply);
    const bad = () => send({ type: "error", reqId: msg.reqId, code: "bad_side_reply", message: "the Side sent an unusable databases reply" });
    const fail = (error: unknown) => {
      if (error instanceof EndpointStoreError) return send({ type: "error", reqId: msg.reqId, code: error.code, message: error.message });
      send({ type: "error", reqId: msg.reqId, code: "endpoint_allocation_failed", message: error instanceof Error ? error.message : String(error) });
    };
    if (msg.type === "databases.list") {
      const parsed = parseSideDatabasesList(reply.result);
      if (!parsed) return bad();
      const sources = [...parsed.machine.sources, ...parsed.projects.sources];
      try {
        const result = await manager.listResult({ machine: parsed.machine, projects: parsed.projects }, sources, { side: id, projectCwds: parsed.projectCwds });
        return send({ type: "reply", reqId: msg.reqId, result });
      } catch (error) {
        return fail(error);
      }
    }
    if (msg.type === "databases.connection") {
      const sourceKey = typeof msg.sourceKey === "string" ? msg.sourceKey : "";
      const parsed = parseSideDatabasesConnection(reply.result);
      if (!parsed || (parsed.source && parsed.source.key !== sourceKey)) return bad();
      const descriptor = parsed.descriptor ?? { sourceKey, kind: "other" as const, host: "", port: 0 };
      try {
        const result = await manager.connection(sourceKey, parsed.source ?? undefined, descriptor, msg.includePassword === true, { side: id, projectCwds: parsed.projectCwds });
        return send({ type: "reply", reqId: msg.reqId, result });
      } catch (error) {
        return fail(error);
      }
    }
    if (msg.type === "databases.forget") {
      const sourceKey = typeof msg.sourceKey === "string" ? msg.sourceKey : "";
      const parsed = parseSideDatabasesForget(reply.result);
      if (!parsed) return bad();
      try {
        const result = await manager.forget(sourceKey, parsed.known, { side: id, projectCwds: parsed.projectCwds });
        return send({ type: "reply", reqId: msg.reqId, result });
      } catch (error) {
        return fail(error);
      }
    }
  }

  /** A cross-Side Filesystem copy (ADR 0015): the source is walked and streamed through the Hub; the destination is created
   *  only after every entry has been validated, and a failed copy removes what this call created, never an existing target. */
  async function copyAcrossSides(msg: Extract<ClientMessage, { type: "machine.copy" }>, fromId: string, toSide: unknown): Promise<ServerMessage> {
    const result = (code: string, message: string): ServerMessage => ({ type: "error", reqId: msg.reqId, code, message });
    const fromServer = (m: ServerMessage, fallback: string): ServerMessage =>
      m.type === "error" ? { ...m, reqId: msg.reqId } : m.type === "reply" ? result("bad_side_reply", fallback) : result("bad_side_reply", fallback);
    if (typeof toSide !== "string") return result("bad_request", "toSide must be a string");
    if (toSide !== LOCAL_SIDE && !sides.has(toSide)) return result("unknown_side", `no such side: ${toSide}`);
    if (toSide !== LOCAL_SIDE && !conns.has(toSide)) return result("side_not_ready", `${sides.list().find((s) => s.id === toSide)?.label ?? toSide} is not running.`);

    const walked = await call(fromId, { type: "machine.walk", side: fromId, path: msg.from, reqId: "" } as ClientMessage, null);
    if (walked.type !== "reply") return fromServer(walked, "the source Side sent an unusable walk reply");
    const raw = walked.result as Partial<FsWalkResult> | null;
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.entries) || !Number.isSafeInteger(raw.bytes) || (raw.bytes as number) < 0)
      return result("bad_side_reply", "the source Side sent an unusable walk reply");
    if (raw.entries.length > TRANSFER_MAX_ENTRIES) return result("too_many", `more than ${TRANSFER_MAX_ENTRIES} entries`);
    if ((raw.bytes as number) > TRANSFER_MAX_BYTES) return result("too_large", `more than ${TRANSFER_MAX_BYTES} bytes`);

    type Item = { rel: string; kind: "file" | "dir"; size: number; mode: number };
    const items: Item[] = [];
    const kinds = new Map<string, "file" | "dir">();
    for (let i = 0; i < raw.entries.length; i++) {
      const e = raw.entries[i] as Partial<FsWalkResult["entries"][number]> | undefined;
      if (!e || typeof e !== "object" || typeof e.rel !== "string" || typeof e.kind !== "string" || !Number.isSafeInteger(e.size) || (e.size as number) < 0 || !Number.isSafeInteger(e.mode) || (e.mode as number) < 0 || (e.mode as number) > 0o777)
        return result("bad_side_reply", "the source Side sent an unusable copy entry");
      if (e.kind === "link") return result("not_a_file", `symbolic links cannot be copied across Sides: ${e.rel || msg.from}`);
      if (e.kind !== "file" && e.kind !== "dir") return result("bad_side_reply", "the source Side sent an unusable copy entry");
      const rel = e.rel;
      if (rel === "") {
        if (i !== 0 || kinds.has("")) return result("bad_side_reply", "the source Side sent an unusable copy tree");
      } else {
        if (posix.isAbsolute(rel) || rel.includes("\\") || rel.includes("\0")) return result("bad_side_reply", "the source Side sent an unsafe copy path");
        const parts = rel.split("/");
        if (parts.some((p) => p === "" || p === "." || p === "..")) return result("bad_side_reply", "the source Side sent an unsafe copy path");
        const parent = posix.dirname(rel) === "." ? "" : posix.dirname(rel);
        if (kinds.get(parent) !== "dir") return result("bad_side_reply", "the source Side sent copy entries out of order");
      }
      if (kinds.has(rel)) return result("bad_side_reply", "the source Side sent duplicate copy entries");
      kinds.set(rel, e.kind);
      items.push({ rel, kind: e.kind, size: e.size as number, mode: e.mode as number });
    }
    if (kinds.get("") === undefined) return result("bad_side_reply", "the source Side sent no top-level copy entry");

    const created: { path: string; dir: boolean }[] = [];
    const cleanup = async () => {
      for (const c of [...created].reverse()) {
        try {
          await call(toSide, { type: "machine.delete", side: toSide, path: c.path, reqId: "" } as ClientMessage, null);
        } catch {
          // Best effort: the original failure is what the browser needs.
        }
      }
    };
    const failed = async (m: ServerMessage, fallback: string): Promise<ServerMessage> => {
      await cleanup();
      return fromServer(m, fallback);
    };
    const targetPath = (rel: string) => (rel === "" ? msg.to : posix.join(msg.to, rel));
    const sourcePath = (rel: string) => (rel === "" ? msg.from : posix.join(msg.from, rel));

    for (const e of items) {
      if (e.kind !== "dir") continue;
      const path = targetPath(e.rel);
      const r = await call(toSide, { type: "machine.create", side: toSide, path, dir: true, reqId: "" } as ClientMessage, null);
      if (r.type !== "reply") return failed(r, "the target Side sent an unusable create reply");
      created.push({ path, dir: true });
    }

    let copiedBytes = 0;
    for (const e of items) {
      if (e.kind !== "file") continue;
      const from = sourcePath(e.rel);
      const to = targetPath(e.rel);
      let offset = 0;
      let size = e.size;
      let first = true;
      let made = false;
      for (;;) {
        if (!first && offset >= size) break;
        const length = first ? CHUNK_BYTES : Math.max(1, Math.min(CHUNK_BYTES, size - offset));
        const read = await call(fromId, { type: "machine.readChunk", side: fromId, path: from, offset, length, reqId: "" } as ClientMessage, null);
        if (read.type !== "reply") return failed(read, "the source Side sent an unusable chunk reply");
        const chunk = read.result as Partial<FsChunkResult> | null;
        if (!chunk || typeof chunk !== "object" || typeof chunk.data !== "string" || !Number.isSafeInteger(chunk.size) || (chunk.size as number) < 0)
          return failed(read, "the source Side sent an unusable chunk reply");
        size = chunk.size as number;
        if (size > TRANSFER_MAX_BYTES || copiedBytes + Math.ceil(chunk.data.length * 3 / 4) > TRANSFER_MAX_BYTES + CHUNK_BYTES)
          return (await cleanup(), result("too_large", `more than ${TRANSFER_MAX_BYTES} bytes`));
        const data = Buffer.from(chunk.data, "base64");
        if (data.length > CHUNK_BYTES || (first ? offset + data.length > size : data.length === 0 || offset + data.length > size))
          return (await cleanup(), result("conflict", `the file changed while it was copied: ${from}`));
        copiedBytes += data.length;
        if (copiedBytes > TRANSFER_MAX_BYTES) return (await cleanup(), result("too_large", `more than ${TRANSFER_MAX_BYTES} bytes`));
        const write = await call(toSide, {
          type: "machine.writeChunk",
          side: toSide,
          path: to,
          offset,
          data: chunk.data,
          ...(first && { mode: e.mode }),
          reqId: "",
        } as ClientMessage, null);
        if (write.type !== "reply") return failed(write, "the target Side sent an unusable write reply");
        if (!made) {
          created.push({ path: to, dir: false });
          made = true;
        }
        offset += data.length;
        first = false;
      }
    }
    return { type: "reply", reqId: msg.reqId, result: { path: msg.to } };
  }

  const forward = (id: string, msg: ClientMessage) => {
    const c = conns.get(id);
    if (!c) return send({ type: "error", reqId: msg.reqId, code: "side_not_ready", message: `${sides.list().find((s) => s.id === id)?.label ?? id} is not running. Start it in Settings › Sides.` });
    const sessionId = typeof (msg as { sessionId?: unknown }).sessionId === "string" ? (msg as { sessionId: string }).sessionId : undefined;
    const terminalId = typeof (msg as { terminalId?: unknown }).terminalId === "string" ? (msg as { terminalId: string }).terminalId : undefined;
    const cwd = typeof (msg as { cwd?: unknown }).cwd === "string" ? (msg as { cwd: string }).cwd : undefined;
    forwarded.get(id)?.set(msg.reqId, { type: msg.type, ...(sessionId !== undefined && { sessionId }), ...(terminalId !== undefined && { terminalId }), ...(cwd !== undefined && { cwd }) });
    const policy = sideRequestPolicy(msg.type);
    if (policy.timeoutMs !== undefined && typeof msg.reqId === "string" && msg.reqId !== "") {
      forwardedLedger.add(msg.reqId, { side: id, deadline: Date.now() + policy.timeoutMs, kind: policy.kind });
      scheduleDeadline();
    }
    c.send(msg);
  };
  const all = () => [LOCAL_SIDE, ...conns.keys()];
  sides.addRouter(router);
  sides.ready().forEach((id) => router.attach(id));

  /** The hub's app settings (but its launcher options, its Claude account and other Sides' project overrides) on a Hub it started: a coordinator there gets the same orchestration settings. */
  async function syncSettings(id: string, settings?: Settings) {
    if (!settings) {
      const r = await opts.localCall({ type: "settings.get", reqId: "" } as ClientMessage);
      if (r.type !== "reply") return;
      settings = (r.result as SettingsResult).settings;
    }
    const patch = sideSettings(settings, id);
    const r = await sideCall(id, { type: "settings.set", patch, reqId: "" } as ClientMessage);
    // A Side of an older version refuses the whole patch for the unknown section: send the rest.
    if (r.type === "error" && /unknown setting projects/.test(r.message)) {
      const { projects: _projects, ...rest } = patch;
      await sideCall(id, { type: "settings.set", patch: rest, reqId: "" } as ClientMessage);
    }
  }

  /**
   * A Side's `session.list` reply: claims each listed Session ID into the ownership table (local IDs first, contested rules
   * kept), leaves out rows the Side does not own, and learns the Side's cwds for legacy path routing.
   */
  async function claimSideList(id: string, m: Extract<ServerMessage, { type: "reply" }>): Promise<Extract<ServerMessage, { type: "reply" }>> {
    const r = m.result as ListLike | null;
    if (!r || typeof r !== "object" || !Array.isArray(r.sessions)) return m;
    const rows = r.sessions;
    const hasValidRow = rows.some((s) => !!s && typeof s === "object" && typeof s.id === "string");
    // One local session-ID snapshot per list (ADR-0053 §5): O(1) local-first filtering, never one disk scan per row (GH-328, GH-767).
    const localIds = hasValidRow && opts.localSessionIds ? await opts.localSessionIds().catch(() => undefined) : undefined;
    const dropped = new Set<string>();
    const kept: (ListLike["sessions"][number] | undefined)[] = new Array(rows.length);
    const checkRow = async (s: ListLike["sessions"][number], index: number): Promise<void> => {
      if (!s || typeof s !== "object" || typeof s.id !== "string") {
        kept[index] = s;
        return;
      }
      const local = localIds ? localIds.has(s.id) : await opts.isLocalSession(s.id).catch(() => false);
      if (local) {
        sides.clash(id, s.id);
        dropped.add(s.id);
        return;
      }
      if (!(await claimSession(id, s.id, async () => false))) {
        dropped.add(s.id);
        return;
      }
      kept[index] = s;
    };
    // Bounded concurrency (8 in flight): no serial microtask/disk wait per row, row order kept by index.
    const CONCURRENCY = 8;
    for (let start = 0; start < rows.length; start += CONCURRENCY) {
      await Promise.all(rows.slice(start, start + CONCURRENCY).map((s, j) => checkRow(s, start + j)));
    }
    const sessions = kept.filter((s): s is ListLike["sessions"][number] => s !== undefined);
    for (const s of sessions) if (typeof s.cwd === "string") sides.claimCwd(id, s.cwd);
    for (const p of r.projects ?? []) sides.claimCwd(id, p);
    for (const p of (r.recentProjects ?? []).map((x) => x?.cwd)) sides.claimCwd(id, p);
    for (const list of Object.values(r.worktrees ?? {})) for (const w of list ?? []) sides.claimCwd(id, w?.path);
    const out: ListLike = { ...r, ...(dropped.size ? { sessions } : {}) };
    // A delta names every listed Session ID: keep only the ones this Side owns (a dropped / clashing / contested ID never enters the page's base).
    if (Array.isArray(r.ids)) out.ids = r.ids.filter((x) => typeof x !== "string" || (!dropped.has(x) && sides.sessionSide.get(x) === id));
    return { ...m, result: out };
  }
  /** Marks the Hub's own listed cwds local (GH-320): a Side never claims them or a parent / sub-folder. */
  function markLocalList(result: unknown): void {
    const l = result as ListLike | null;
    if (!l || typeof l !== "object") return;
    for (const p of [...(l.sessions ?? []).map((s) => s?.cwd), ...(l.projects ?? []), ...(l.recentProjects ?? []).map((x) => x?.cwd), ...Object.values(l.worktrees ?? {}).flatMap((w) => (w ?? []).map((x) => x?.path))]) sides.markLocal(p);
  }
  /** Session IDs side `id` has: `session.ids`; an older side without it: the IDs of its list (added projects only). None on error or timeout. */
  async function idsOf(id: string): Promise<Set<string>> {
    const t = opts.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS;
    const a = await sideCall(id, { type: "session.ids", reqId: "" } as ClientMessage, t);
    const r = a.type === "reply" ? (a.result as { ids?: unknown } | null) : undefined;
    if (Array.isArray(r?.ids)) return new Set(r.ids.filter((x): x is string => typeof x === "string"));
    if (a.type !== "error" || a.code !== "unknown_type") return new Set();
    const l = await sideCall(id, { type: "session.list", reqId: "" } as ClientMessage, t);
    const rows = l.type === "reply" ? (l.result as ListLike | null)?.sessions : undefined;
    return new Set(Array.isArray(rows) ? rows.flatMap((x) => (typeof x?.id === "string" ? [x.id] : [])) : []);
  }
  let round: Promise<Map<string, Set<string>>> | undefined;
  /** Every side's session IDs; one round at a time, shared by concurrent lookups. */
  const idsRound = () => (round ??= Promise.all([...conns.keys()].map(async (id) => [id, await idsOf(id)] as const)).then((e) => new Map(e)).finally(() => (round = undefined)));
  /** Finds the side of an unlisted session ID without sending it to any side (GH-328): one side having it gets it, two or more contest it. */
  async function lookUp(sessionId: string) {
    const by = await idsRound();
    if (sides.sessionSide.has(sessionId) || sides.contested.has(sessionId)) return;
    const having = [...by].filter(([, ids]) => ids.has(sessionId)).map(([id]) => id);
    if (having.length > 1) sides.contest(sessionId, having);
    else if (having.length === 1) await claimShared(having[0]!, sessionId);
  }

  /** The side a message goes to, by the one rule of its routing class (side-routes.ts). An explicit `side` wins in the forwardable classes. */
  async function target(msg: Msg, by: Exclude<Route["by"], "hub" | "request" | "fanOut">): Promise<string | null> {
    // `explicit` (every `machine.*`): a Side must be named and reachable; never fall back to the Hub or another class.
    if (by === "explicit") {
      if (typeof msg.side !== "string" || msg.side === "") return null;
      if (msg.side === LOCAL_SIDE) return LOCAL_SIDE;
      if (!sides.has(msg.side) || !conns.has(msg.side)) return null;
      return msg.side;
    }
    if (typeof msg.side === "string" && (msg.side === LOCAL_SIDE || sides.has(msg.side))) return msg.side;
    switch (by) {
      case "named":
        return LOCAL_SIDE;
      case "session":
        return typeof msg.sessionId === "string" ? sessionTarget(msg.sessionId) : LOCAL_SIDE;
      case "sessionOrPath":
        return typeof msg.sessionId === "string" ? sessionTarget(msg.sessionId) : (sides.pathSide(msg.cwd ?? msg.path) ?? LOCAL_SIDE);
      case "path":
        return sides.pathSide(msg.cwd ?? msg.path) ?? LOCAL_SIDE;
      case "terminal": {
        const terminalId = typeof msg.terminalId === "string" ? msg.terminalId : undefined;
        // A TUI Session's Attach PTY (`tui:<sessionId>`) belongs to the session's Side, not to a pre-registered terminal map (ADR 0048).
        const sessionId = tuiSessionOf(terminalId);
        if (sessionId !== undefined) return sessionTarget(sessionId);
        return (terminalId ? sides.terminalSide.get(terminalId) : undefined) ?? LOCAL_SIDE;
      }
    }
  }
  /** The owner of a session ID; null when contested. */
  async function sessionTarget(sessionId: string): Promise<string | null> {
    const known = sides.sessionSide.get(sessionId);
    if (known) return known;
    if (sides.contested.has(sessionId) && !(await opts.isLocalSession(sessionId))) return null;
    if (conns.size && !(await opts.isLocalSession(sessionId))) {
      // A link or notification to a side session this connection has not listed yet: ask every side for its session IDs, never send the ID to one (GH-328).
      await lookUp(sessionId);
      const owner = sides.sessionSide.get(sessionId);
      if (owner) return owner;
      if (sides.contested.has(sessionId)) return null;
    }
    return LOCAL_SIDE;
  }

  type Msg = ClientMessage & Record<string, unknown>;
  /** Hub-class types the router answers itself (the rest of the `hub` class goes to `opts.local`). */
  async function settingsChange(msg: Msg) {
    const r = await opts.localCall(msg);
    send(r);
    if (r.type === "reply") for (const id of conns.keys()) if (sides.attachStarted(id)) void syncSettings(id, (r.result as SettingsResult).settings);
  }
  const hubOwn: { [T in ClientMessage["type"]]?: (msg: Msg) => Promise<unknown> } = {
    "side.start": async (msg) => {
      if (typeof msg.side !== "string" || !sides.manageable(msg.side)) return send({ type: "error", reqId: msg.reqId, code: "unknown_side", message: `unknown side ${String(msg.side)}` });
      if (msg.setup !== undefined && msg.setup !== "never" && msg.setup !== "needed" && msg.setup !== "force") return send({ type: "error", reqId: msg.reqId, code: "bad_request", message: "setup must be never, needed or force" });
      // tmux + at least one supported CLI are required to add / start a Configured Side (ADR-0048).
      const c = await sides.check(msg.side);
      if (c.verdict === "blocked" && (c.reason === "tmux_missing" || c.reason === "cli_missing")) {
        return send({ type: "error", reqId: msg.reqId, code: "side_failed", message: c.message ?? (c.reason === "tmux_missing" ? "tmux is missing" : "no supported CLI is installed") });
      }
      try {
        await sides.start(msg.side, msg.setup);
        router.attach(msg.side);
        return send({ type: "reply", reqId: msg.reqId, result: {} });
      } catch (e) {
        return send({ type: "error", reqId: msg.reqId, code: "side_failed", message: (e as Error).message });
      }
    },
    "side.updateRemote": async (msg) => {
      if (typeof msg.side !== "string" || !sides.manageable(msg.side)) return send({ type: "error", reqId: msg.reqId, code: "unknown_side", message: `unknown side ${String(msg.side)}` });
      try {
        await sides.updateRemote(msg.side);
        return send({ type: "reply", reqId: msg.reqId, result: {} });
      } catch (e) {
        return send({ type: "error", reqId: msg.reqId, code: (e as Error).message === "nothing to update" ? "bad_request" : "side_failed", message: (e as Error).message });
      }
    },
    "side.prefs": async (msg) => {
      if (typeof msg.side !== "string" || !sides.manageable(msg.side)) return send({ type: "error", reqId: msg.reqId, code: "unknown_side", message: `unknown side ${String(msg.side)}` });
      const ok = (v: unknown) => v === undefined || typeof v === "boolean";
      // GH-1078: `graceMinutes` of an older browser is accepted and ignored (the Grace period is SIDE_GRACE_MINUTES).
      const graceOnly = msg.start === undefined && msg.update === undefined && (msg as { graceMinutes?: unknown }).graceMinutes !== undefined;
      if (graceOnly) return send({ type: "reply", reqId: msg.reqId, result: {} });
      if (!ok(msg.start) || !ok(msg.update) || (msg.start === undefined && msg.update === undefined)) return send({ type: "error", reqId: msg.reqId, code: "bad_request", message: "start and update must be booleans, at least one" });
      sides.prefs(msg.side, { start: msg.start as boolean | undefined, update: msg.update as boolean | undefined });
      return send({ type: "reply", reqId: msg.reqId, result: {} });
    },
    "ssh.add": async (msg) => {
      if (typeof msg.command !== "string" || (msg.alias !== undefined && typeof msg.alias !== "string")) return send({ type: "error", reqId: msg.reqId, code: "bad_request", message: "command must be a string and alias a string" });
      try {
        return send({ type: "reply", reqId: msg.reqId, result: { side: await sides.addSshHost(msg.command, msg.alias) } satisfies SshAddResult });
      } catch (e) {
        return send({ type: "error", reqId: msg.reqId, code: "bad_request", message: (e as Error).message });
      }
    },
    "side.check": async (msg) => {
      // Read-only and the hub's own: never forwarded to a side.
      if (typeof msg.side !== "string" || !sides.manageable(msg.side)) return send({ type: "error", reqId: msg.reqId, code: "unknown_side", message: `unknown side ${String(msg.side)}` });
      return send({ type: "reply", reqId: msg.reqId, result: await sides.check(msg.side) });
    },
    "side.list": async (msg) => {
      // Lightweight configured Side status for Settings and the normal UI (local first).
      return send({ type: "reply", reqId: msg.reqId, result: { sides: sides.list() } satisfies SideListResult });
    },
    "side.remove": async (msg) => {
      if (typeof msg.side !== "string" || !sides.remove(msg.side)) return send({ type: "error", reqId: msg.reqId, code: "unknown_side", message: `unknown side ${String(msg.side)}` });
      // Hub records of that Side include its Data endpoint mappings/relays (ADR-0048); ports stay retired, the Side's data is untouched.
      try {
        await opts.databaseEndpoints?.removeSide(msg.side);
      } catch (e) {
        // The Side is already removed from the Hub; a failed store write is logged, not returned as a failed removal.
        console.error(`side ${msg.side}: clearing Data endpoints failed: ${(e as Error).message}`);
      }
      return send({ type: "reply", reqId: msg.reqId, result: {} });
    },
    "side.discover": async (msg) => {
      // Settings-only (ADR-0048): never forwarded to a side and never fills the normal side list; the handshake is read-only,
      // Self records are cleared on the Hub, including the Side's Hub Data endpoint mappings/relays (ADR-0048).
      try {
        return send({ type: "reply", reqId: msg.reqId, result: await sides.discoverCandidates((id) => opts.databaseEndpoints?.removeSide(id)) });
      } catch (e) {
        return send({ type: "error", reqId: msg.reqId, code: "side_discover_failed", message: (e as Error).message });
      }
    },
    // A change of one Project (`settings.project`) syncs like a whole patch: each Side gets its own entries from the Hub's merged settings.
    "settings.set": settingsChange,
    "settings.project": settingsChange,
  };

  /** The `unknown_side` (and, with `ready`, `side_not_ready`) error of a request that names a side explicitly, or undefined when it can be served. */
  const explicitError = (msg: Msg, side: string, ready = false): ServerMessage | undefined => {
    if (side === LOCAL_SIDE) return undefined;
    if (!sides.has(side)) return { type: "error", reqId: msg.reqId, code: "unknown_side", message: `no such side: ${side}` };
    if (ready && !conns.has(side)) return { type: "error", reqId: msg.reqId, code: "side_not_ready", message: `${sides.list().find((s) => s.id === side)?.label ?? side} is not running.` };
    return undefined;
  };

  /** `fanOut` class: the router splits `push.focus` and `fs.watch` over the Hub and every ready Side. An explicit `side` on `fs.watch` sends its paths to that Side only. */
  async function fanOut(msg: Msg) {
    switch (msg.type) {
      case "push.focus":
        // Each side suppresses pushes for the sessions shown here that it owns, and learns no other ID.
        for (const id of conns.keys()) {
          const mine = (x: unknown) => typeof x === "string" && sides.sessionSide.get(x) === id;
          const { sessionId, covered, ...rest } = msg as { sessionId?: unknown; covered?: unknown };
          void sideCall(id, { ...rest, ...(mine(sessionId) && { sessionId }), ...(Array.isArray(covered) && { covered: covered.filter(mine) }) } as ClientMessage);
        }
        return opts.local(msg);
      case "fs.watch": {
        if (!Array.isArray(msg.paths)) return opts.local(msg);
        const explicit = typeof msg.side === "string" && msg.side !== "" ? msg.side : undefined;
        if (explicit !== undefined) {
          const bad = explicitError(msg, explicit);
          if (bad) return send(bad);
          if (explicit === LOCAL_SIDE) return opts.local(msg);
          const { side: _side, ...rest } = msg;
          return forward(explicit, rest as ClientMessage);
        }
        for (const p of msg.paths as unknown[]) if (sides.pathConflict(p)) return send({ type: "error", reqId: msg.reqId, code: "side_conflict", message: "more than one side has this path" });
        const by = new Map<string, string[]>(all().map((id) => [id, []]));
        for (const p of msg.paths as unknown[]) by.get(sides.pathSide(p) ?? LOCAL_SIDE)?.push(p as string);
        const watchingOf = (a: ServerMessage): string[] => (a.type === "reply" ? ((a.result as { watching?: string[] }).watching ?? []) : []);
        // Each branch has its own 12s timeout and failures stay isolated: one slow/erroring Side never blocks the others.
        const branchTimeoutMs = defaultTimeoutMs("fs.watch") ?? READ_TIMEOUT_MS;
        const ask = async (id: string, paths: string[]): Promise<string[]> => {
          if (id === LOCAL_SIDE) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              const timeout = new Promise<ServerMessage>((_, reject) => {
                timer = setTimeout(() => reject(new Error("timed out")), branchTimeoutMs);
                timer.unref?.();
              });
              const answer = await Promise.race([opts.localCall({ ...msg, paths } as ClientMessage), timeout]);
              return watchingOf(answer);
            } catch {
              return [];
            } finally {
              if (timer !== undefined) clearTimeout(timer);
            }
          }
          try {
            return watchingOf(await sideCall(id, { ...msg, paths } as ClientMessage, branchTimeoutMs));
          } catch {
            return [];
          }
        };
        const watching = (await Promise.all([...by].map(([id, paths]) => ask(id, paths)))).flat();
        return send({ type: "reply", reqId: msg.reqId, result: { watching } });
      }
    }
  }

  async function handle(msg: Msg) {
    const route = routeOf(msg.type);
    switch (route.by) {
      case "hub": {
        const own = typeof msg.type === "string" && Object.hasOwn(hubOwn, msg.type) ? hubOwn[msg.type as ClientMessage["type"]] : undefined;
        return own ? own(msg) : opts.local(msg);
      }
      case "fanOut":
        return fanOut(msg);
      case "request": {
        // Only the side that raised the request gets the answer; a request no side raised is the local daemon's.
        const owner = typeof msg.requestId === "string" ? requestSide.get(msg.requestId) : undefined;
        const answer = await call(owner && conns.has(owner) ? owner : LOCAL_SIDE, msg);
        if (answer.type === "reply" && typeof msg.requestId === "string") forgetRequest(msg.requestId);
        return send(answer);
      }
      default: {
        const explicitSide = typeof msg.side === "string" && msg.side !== "" ? msg.side : undefined;
        if (route.by === "explicit") {
          if (explicitSide === undefined) return send({ type: "error", reqId: msg.reqId, code: "bad_request", message: "this request must name a Side explicitly" });
          const bad = explicitError(msg, explicitSide, true);
          if (bad) return send(bad);
        } else if (explicitSide !== undefined) {
          // A named side is authoritative in every forwardable class: an unknown side never falls back to path or the Hub. A known but
          // offline side reaches its route so hub-side checks can still refuse it, then forward/call answers `side_not_ready`.
          const bad = explicitError(msg, explicitSide);
          if (bad) return send(bad);
        }
        if (explicitSide === undefined && (route.by === "path" || (route.by === "sessionOrPath" && typeof msg.sessionId !== "string")) && sides.pathConflict(msg.cwd ?? msg.path))
          return send({ type: "error", reqId: msg.reqId, code: "side_conflict", message: "more than one side has this path" });
        let id: string | null;
        if (route.by === "explicit") id = explicitSide!;
        else {
          id = await target(msg, route.by);
          if (id === null) return send(sideConflict(msg.reqId));
        }
        // Opening an app on a Side (WSL interop or the Hub's Remote-SSH editor) is a daemon-machine action: only a Host-local
        // browser may ask for it (ADR 0032). Remote browsers open their own URI-capable editor on their device.
        if ((msg.type === "fs.openExternal" || msg.type === "machine.openExternal") && opts.machineTrust !== true)
          return send({ type: "error", reqId: msg.reqId, code: "not_local", message: "Open in app is only available from a browser on the daemon machine" });
        if (msg.type === "machine.copy" && msg.toSide !== undefined && msg.toSide !== id)
          return send(await copyAcrossSides(msg as Extract<ClientMessage, { type: "machine.copy" }>, id, msg.toSide));
        if (id === LOCAL_SIDE) {
          // The Hub's own list marks its cwds local at once, before a Side can claim them (GH-320); its version/delta stays the daemon's.
          if (msg.type === "session.list") {
            const r = await opts.localCall(msg);
            if (r.type === "reply") markLocalList(r.result);
            return send(r);
          }
          // The folder the local daemon opened is local at once, before the next list (GH-320).
          if ((msg.type === "project.open" || msg.type === "project.create" || msg.type === "project.clone") && sides.posixLocal) {
            const r = await opts.localCall(msg);
            if (r.type === "reply") sides.markLocal((r.result as { cwd?: unknown } | null)?.cwd);
            return send(r);
          }
          return opts.local(msg);
        }
        if (msg.type === "databases.list" || msg.type === "databases.connection" || msg.type === "databases.forget") return sideDatabases(id as string, msg);
        const { side: _side, ...rest } = msg;
        // `machine.*` handlers need the target Side: an explicit route injects the validated Side instead of stripping it.
        const body = route.by === "explicit" ? ({ ...rest, side: id } as ClientMessage) : (rest as ClientMessage);
        // Per-target list (ADR 0048): ask only that Side, claim its Session IDs and return only its data.
        if (msg.type === "session.list") {
          const r = await sideCall(id, body);
          if (r.type !== "reply") return send(r);
          const answer = await claimSideList(id, r as Extract<ServerMessage, { type: "reply" }>);
          send(answer);
          // Ownership learned from the list releases this session's staged terminal frames after the list reply.
          const listed = answer.result as ListLike | null;
          for (const s of listed?.sessions ?? []) if (s && typeof s === "object" && typeof s.id === "string") pumpStage(id, tuiTerminalId(s.id));
          return;
        }
        if (msg.type === "machine.openExternal") {
          if (kindOf(id) === "ssh") {
            if (!opts.remoteApp) return send({ type: "error", reqId: msg.reqId, code: "side_unsupported", message: `Opening in an app is not available for files in ${kindName(id)}` });
            return send(await opts.remoteApp(id, body as Extract<ClientMessage, { type: "machine.openExternal" }>, (m) => sideCall(id, m, opts.mediaTimeoutMs ?? MEDIA_PIECE_TIMEOUT_MS)));
          }
          if (kindOf(id) !== "wsl") return send({ type: "error", reqId: msg.reqId, code: "side_unsupported", message: `Opening in an app is not available for files in ${kindName(id)}` });
        }
        const onSide = "onSide" in route ? route.onSide : undefined;
        switch (onSide ?? "forward") {
          case "unsupported":
            return send({ type: "error", reqId: msg.reqId, code: "side_unsupported", message: `Preview is not available for sessions in ${kindName(id)}` });
          case "media":
            if (!opts.media) return send({ type: "error", reqId: msg.reqId, code: "side_unsupported", message: `Preview is not available for files in ${kindName(id)}` });
            return send(await opts.media(id, body as Extract<ClientMessage, { type: "fs.media" | "tui.image" | "tui.transcriptMedia" }>, (m) => sideCall(id, m, opts.mediaTimeoutMs ?? MEDIA_PIECE_TIMEOUT_MS)));
          case "page":
            if (!opts.page) return send({ type: "error", reqId: msg.reqId, code: "side_unsupported", message: `Preview is not available for sessions in ${kindName(id)}` });
            return send(await opts.page(id, body as ClientMessage, (m) => sideCall(id, m, opts.mediaTimeoutMs ?? MEDIA_PIECE_TIMEOUT_MS)));
          case "openApp":
            // The custom editor command is the Hub's own setting; a Side has none.
            if (kindOf(id) === "wsl" && msg.with !== "custom") {
              return forward(id, body as ClientMessage);
            }
            if (kindOf(id) === "ssh") {
              if (!opts.remoteApp) return send({ type: "error", reqId: msg.reqId, code: "side_unsupported", message: `Opening in an app is not available for files in ${kindName(id)}` });
              return send(await opts.remoteApp(id, body as Extract<ClientMessage, { type: "fs.openExternal" }>, (m) => sideCall(id, m, opts.mediaTimeoutMs ?? MEDIA_PIECE_TIMEOUT_MS)));
            }
            return send({ type: "error", reqId: msg.reqId, code: "side_unsupported", message: `Opening in an app is not available for files in ${kindName(id)}` });
          case "forward":
            return forward(id, body as ClientMessage);
        }
      }
    }
  }

  return {
    handle,
    close() {
      sides.removeRouter(router);
      for (const f of forwarded.values()) for (const reqId of f.keys()) send({ type: "error", reqId, code: "side_not_ready", message: "connection closed" });
      forwarded.clear();
      forwardedLedger.clear();
      // Calls waiting for a side end now (not after their timeout).
      for (const [reqId, pend] of pending) pend.settle({ type: "error", reqId, code: "side_not_ready", message: "connection closed" });
      callLedger.clear();
      conns.forEach((c) => c.close());
      conns.clear();
      own.clear();
      stages.clear();
      claims.clear();
      attachTails.clear();
      deniedSessions.clear();
      terminalCwd.clear();
      sideGenerations.clear();
      scheduleDeadline();
    },
  };
}

/** A WebSocket stand-in for one virtual connection of a side: what the daemon's connection handler uses. */
export class SideSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  constructor(private out: (data: string) => void, private backlog: () => number) {
    super();
  }
  get bufferedAmount() {
    return this.backlog();
  }
  send(data: string) {
    if (this.readyState === this.OPEN) this.out(data);
  }
  close() {
    if (this.readyState !== this.OPEN) return;
    this.readyState = 3;
    this.emit("close");
  }
  /** The daemon's keep-alive ping: the pipe to the hub is the liveness signal (the side ends when it goes away), so answer at once. */
  ping() {
    queueMicrotask(() => {
      if (this.readyState === this.OPEN) this.emit("pong");
    });
  }
  terminate() {
    this.close();
  }
}

/**
 * The pipe of one attaching Hub (ADR 0023): serves virtual connections from `input` through `accept` (the daemon's connection handler) and
 * writes their messages to `output`. `ready` goes into the first frame (schema range, version, build, who started this Hub).
 * `heartbeatMs`: a `{"hb":1}` frame both ways every period; no frame from the other end for 3 periods ends the pipe.
 */
export function runSide(opts: {
  ready?: { schema: Schema; version: string; build?: string; startedBy?: "attach" };
  input: Readable;
  output: Writable;
  accept: (ws: SideSocket, machineTrust?: boolean) => void;
  onEnd?: () => void;
  git?: GitRunner;
  heartbeatMs?: number;
  /** The attaching Hub's Grace period (`{"grace":ms}`, sent on attach). */
  onGrace?: (ms: number) => void;
  /** Resolves the actual target of a Data source on this Side (ADR-0048) for each relay connection; absent: the relay is unavailable. */
  databaseTarget?: (sourceKey: string) => Promise<{ host: string; port: number } | undefined>;
  /** Unflushed bytes allowed on the Side's stdout before large data frames wait for drain (default 16 MiB). */
  pipeMaxBufferedBytes?: number;
  /** How long the Side's stdout may stay blocked without draining before the pipe ends (default 30 s). */
  pipeNoDrainMs?: number;
  /** Hard cap of small control frames held while the Side's stdout is backpressured (default 1,000). */
  controlQueueMax?: number;
  /** Longest git stdout raw bytes forwarded in one reply frame (default 16 MiB); over it is a small too_large error frame. */
  maxGitStdoutBytes?: number;
  /** Longest input line from the Hub before the pipe ends as a protocol error (default MAX_SIDE_LINE_CHARS; tests lower it). */
  maxLineChars?: number;
}) {
  const sockets = new Map<number, SideSocket>();
  const sideDbRelays = new Map<number, SideRelayEntry>();
  let ended = false;
  let beat: ReturnType<typeof setInterval> | undefined;
  let seen = Date.now();
  let outputWriter: PipeWriter | undefined;
  let inputPaused = 0;
  const pauseInput = () => {
    if (inputPaused++ === 0) opts.input.pause();
  };
  const resumeInput = () => {
    if (inputPaused > 0 && --inputPaused === 0) opts.input.resume();
  };
  const outputMessageKind = (data: string): PipeFrameKind => (data.length > 64 * 1024 || data.startsWith('{"type":"terminal.output"') ? "data" : "control");
  const write = (s: string, kind: PipeFrameKind = "control") => {
    if (ended || !outputWriter) return;
    outputWriter.write(s + "\n", kind);
  };
  const writeDb = (frame: object) => write(JSON.stringify({ db: frame }), typeof (frame as { data?: unknown }).data === "string" ? "data" : "control");
  const handleHubDb = (db: HubDbFrame) => {
    if (db.kind === "open") {
      if (sideDbRelays.has(db.r)) return void writeDb({ r: db.r, error: "duplicate relay" });
      const entry: SideRelayEntry = { closed: false, done: false, opened: false, pending: [], pendingBytes: 0 };
      sideDbRelays.set(db.r, entry);
      const releaseInput = () => {
        if (!entry.inputPaused) return;
        entry.inputPaused = false;
        resumeInput();
      };
      const fail = (message: string) => {
        if (entry.done) return;
        entry.done = true;
        sideDbRelays.delete(db.r);
        releaseInput();
        entry.socket?.destroy();
        writeDb({ r: db.r, error: message });
      };
      if (!opts.databaseTarget) return fail("databases relay is not available");
      void opts.databaseTarget(db.sourceKey).then(
        (target) => {
          if (entry.done || entry.closed) return;
          if (!target) return fail("source unavailable");
          const sock = connect(target.port, target.host);
          entry.socket = sock;
          sock.on("drain", () => {
            if (entry.inputPaused) {
              entry.inputPaused = false;
              resumeInput();
            }
          });
          sock.once("connect", () => {
            if (entry.done || entry.closed) return sock.destroy();
            entry.opened = true;
            writeDb({ r: db.r, ok: true });
            if (outputWriter?.blocked()) {
              entry.outputPaused = true;
              sock.pause();
            }
            for (const chunk of entry.pending) sock.write(chunk);
            entry.pending = [];
            entry.pendingBytes = 0;
          });
          sock.on("data", (chunk: Buffer | string) => {
            if (entry.done || entry.closed || !entry.opened) return;
            const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
            for (let i = 0; i < buf.length; i += DB_RELAY_CHUNK_BYTES) writeDb({ r: db.r, data: buf.subarray(i, i + DB_RELAY_CHUNK_BYTES).toString("base64") });
            if (outputWriter?.blocked() && !entry.outputPaused) {
              entry.outputPaused = true;
              sock.pause();
            }
          });
          const finish = () => {
            releaseInput();
            if (entry.done || entry.closed) return;
            entry.done = true;
            sideDbRelays.delete(db.r);
            writeDb({ r: db.r, ...(entry.opened ? { close: true } : { error: "connection failed" }) });
          };
          sock.once("error", finish);
          sock.once("close", finish);
        },
        () => fail("source unavailable"),
      );
      return;
    }
    const entry = sideDbRelays.get(db.r);
    if (!entry || entry.done || entry.closed) return;
    if (db.kind === "close") {
      entry.closed = true;
      entry.done = true;
      sideDbRelays.delete(db.r);
      if (entry.inputPaused) {
        entry.inputPaused = false;
        resumeInput();
      }
      entry.socket?.destroy();
      return;
    }
    const buf = Buffer.from(db.data, "base64");
    if (!buf.length) return;
    if (entry.socket && !entry.socket.destroyed && entry.opened) {
      if (!entry.socket.write(buf) && !entry.inputPaused) {
        entry.inputPaused = true;
        pauseInput();
      }
      return;
    }
    entry.pending.push(buf);
    entry.pendingBytes += buf.length;
    if (entry.pendingBytes > 1_000_000) {
      entry.closed = true;
      entry.done = true;
      sideDbRelays.delete(db.r);
      if (entry.inputPaused) {
        entry.inputPaused = false;
        resumeInput();
      }
      entry.socket?.destroy();
      writeDb({ r: db.r, error: "relay buffer exceeded" });
    }
  };
  /** The pipe is over (EOF, error, protocol error, no-drain timeout or missed heartbeats): its virtual connections close like a closed browser tab; sessions and terminals live on. */
  const end = () => {
    if (ended) return;
    ended = true;
    clearInterval(beat);
    outputWriter?.dispose();
    outputWriter = undefined;
    sockets.forEach((s) => s.close());
    for (const entry of sideDbRelays.values()) {
      entry.closed = true;
      entry.done = true;
      entry.socket?.destroy();
    }
    sideDbRelays.clear();
    inputPaused = 0;
    opts.input.destroy();
    opts.output.end();
    opts.onEnd?.();
  };
  outputWriter = createPipeWriter(opts.output, {
    maxBufferedBytes: opts.pipeMaxBufferedBytes ?? SIDE_PIPE_MAX_BUFFERED_BYTES,
    noDrainMs: opts.pipeNoDrainMs ?? SIDE_PIPE_NO_DRAIN_MS,
    controlQueueMax: opts.controlQueueMax ?? SIDE_CONTROL_QUEUE_MAX,
    onFail: (why) => {
      console.error(`side output: ${why}; closing the pipe`);
      end();
    },
  });
  // Flow control: pause the database target sockets while the Side output is backpressured; resume when it drains.
  outputWriter.subscribe((blocked) => {
    for (const entry of sideDbRelays.values()) {
      const sock = entry.socket;
      if (!sock || sock.destroyed) continue;
      if (blocked) {
        if (!entry.outputPaused) {
          entry.outputPaused = true;
          sock.pause();
        }
      } else if (entry.outputPaused) {
        entry.outputPaused = false;
        sock.resume();
      }
    }
  });
  lines(opts.input, (line) => {
    if (ended) return;
    let f: { c?: number; o?: unknown; t?: unknown; m?: unknown; x?: unknown; g?: number; git?: GitRunOptions; hb?: unknown; grace?: unknown; hello?: unknown; db?: unknown };
    try {
      f = JSON.parse(line);
    } catch {
      return;
    }
    if (!f) return;
    seen = Date.now();
    if (f.hb) return;
    // The attach server consumed the `hello` line.
    if (f.hello) return;
    if (typeof f.grace === "number" && f.grace > 0) return opts.onGrace?.(f.grace);
    if (typeof f.g === "number" && f.git) {
      const g = f.g;
      const answer = (a: { out?: string; [k: string]: unknown }, kind: PipeFrameKind = a.out ? "data" : "control") => write(JSON.stringify({ g, ...a }), kind);
      if (!opts.git) return answer({ out: "", err: "", error: { message: "no git" } }, "control");
      const maxGit = opts.maxGitStdoutBytes ?? SIDE_GIT_MAX_STDOUT_BYTES;
      const tooLarge = (bytes: number, stderr: string) => answer({ out: "", err: stderr, error: { message: `git output too large (${bytes} bytes, limit ${maxGit})`, code: "too_large" } }, "control");
      // The side's own GIT_* (a login profile may set GIT_DIR, GIT_WORK_TREE ...) is dropped, whatever it is: git gets the hub's env only,
      // like the wsl.exe path (fixed list, `wslExeEnv`). The hub sends every GIT_* variable it wants (the repository pin included).
      opts.git({ ...f.git, env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), ...f.git.env, ...(f.git.env.WSLENV && { WSLENV: [f.git.env.WSLENV, process.env.WSLENV].filter(Boolean).join(":") }) } }).then(
        (r) => (r.stdout.length > maxGit ? tooLarge(r.stdout.length, r.stderr) : answer({ out: r.stdout.toString("base64"), err: r.stderr })),
        (e: Error & { stdout?: Buffer; stderr?: string; code?: string | number; killed?: boolean; signal?: string }) => {
          const stdout = e.stdout ?? Buffer.alloc(0);
          if (stdout.length > maxGit) return tooLarge(stdout.length, e.stderr ?? "");
          answer({ out: stdout.toString("base64"), err: e.stderr ?? "", error: { message: e.message, code: e.code, killed: !!e.killed, signal: e.signal } });
        },
      );
      return;
    }
    if (f.db !== undefined) {
      const db = parseHubDbFrame(f.db);
      if (db) handleHubDb(db);
      return;
    }
    if (typeof f.c !== "number") return;
    const c = f.c;
    if (f.o) {
      // A repeated `{c,o}` for a live connection is ignored: it neither replaces the socket nor changes its trust.
      if (sockets.has(c)) return;
      const ws = new SideSocket(
        (data) => write(`{"c":${c},"m":${data}}`, outputMessageKind(data)),
        () => outputWriter?.bufferedBytes() ?? 0,
      );
      sockets.set(c, ws);
      // Whole-machine trust is fixed by this first `{c,o}` only (ADR 0015); a browser message can never set it.
      opts.accept(ws, f.t === true);
    } else if (f.x) {
      sockets.get(c)?.close();
      sockets.delete(c);
    } else if (f.m !== undefined) {
      // The frame is already parsed: hand the message object to the daemon's connection handler as is (it accepts an
      // already-parsed message), so a hub -> side message is neither re-serialized here nor parsed again there.
      const m = f.m;
      sockets.get(c)?.emit("message", typeof m === "object" && m !== null && !Array.isArray(m) ? m : JSON.stringify(m));
    }
  }, opts.maxLineChars ?? MAX_SIDE_LINE_CHARS, () => end());
  opts.input.on("end", end);
  if (opts.heartbeatMs) {
    const ms = opts.heartbeatMs;
    beat = setInterval(() => (Date.now() - seen >= 3 * ms ? end() : write('{"hb":1}')), ms);
    beat.unref();
  }
  // killTree: this side ends a timed-out git's process group; an older side that did not restart sends none (the hub refuses remote git to it).
  write(JSON.stringify({ ready: true, killTree: true, ...(opts.heartbeatMs && { hb: true }), ...opts.ready }), "control");
  return {
    push: (p: PushPayload) => write(JSON.stringify({ push: p }), "control"),
    running: (on: boolean) => write(JSON.stringify({ running: on }), "control"),
    end,
  };
}
