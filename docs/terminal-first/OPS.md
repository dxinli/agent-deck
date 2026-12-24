# Operations — terminal-first fork (M5)

Scope: WSL2/Linux hosts running the daemon (Hub), Node 22+, `tmux` on `PATH`, Claude Code CLI installed
and logged in (subscription auth). `claude` is resolved from `PATH` or `AGENT_DECK_CLAUDE_BIN`; the daemon no
longer bundles the CLI through the Agent SDK (ADR-0011). Windows native has no tmux and is out of scope
(CONSTRAINTS C12).

## Isolation and trust boundary (read first)

- The daemon is a **remote shell** for the allowlisted roots, reached with the pairing token. Anyone who
  has that token can type into a real Claude Code TUI and run what you can run. Treat the token like an
  SSH key.
- Keep it on loopback or Tailscale. `--lan` is plain HTTP; the token is readable on that network while
  paired. Never port-forward it to the internet (ADRs 0003/0004).
- One operator, one Hub, one machine (ADR 0003). Multiple daemons must use separate
  `XDG_CONFIG_HOME`/state dirs; the tmux socket lives at `<stateDir>/tmux.sock` and is private to that
  instance.
- TUI sessions are real `claude` processes in `tmux`: they keep running after the daemon stops (by
  design, C3/ADR-0002). Closing a browser tab or the daemon does **not** kill them. Use **Close** in
  the UI's TUI row to kill the tmux session and remove its metadata; the Claude transcript is kept
  (C5).
- Hook endpoints are loopback-only, per-session-token protected (`POST /api/hooks/<id>/<token>`), and
  never block the TUI (ADR-0008).
- Automated tests must not start the real `claude` (C11). Point `AGENT_DECK_CLAUDE_BIN` at a fake TUI
  (see `packages/e2e/perf/fake-tui.mjs`) and use throwaway config dirs.

## Files and permissions

`<configDir>` is `$XDG_CONFIG_HOME/agent-deck` (default `~/.config/agent-deck`).

| Path | Mode | Contents |
|---|---|---|
| `<configDir>/token` | 0600 | Pairing token (printed only in the pairing URL at start) |
| `<configDir>/daemon-id` | 0600 | Persistent daemon identity for the browser view cache |
| `<configDir>/settings.json` | 0600 | App settings (no secrets) |
| `<configDir>/tmux.conf` | 0600 | Private tmux server config |
| `<configDir>/tmux.sock` | 0700 dir / socket | Private tmux server for this instance |
| `<configDir>/tui-sessions.json` | 0600 | TUI Session metadata, including each per-session hook token |
| `<configDir>/settings/` | 0700 dir | Per-session `--settings` files, 0600 |
| `<configDir>/tui/*.fifo` | 0600 | `pipe-pane` output FIFO per session (state dir) |

`transcript-kinds.json` and `sessions.json` belong to the removed SDK/kind era: they are no longer read and
are deleted on startup (old `settings.json` fields for removed features are ignored and dropped on the next
save). Transcripts under `~/.claude/projects` are never modified.

The daemon creates these owner-only; a file copied from elsewhere is `chmod 600` on first read
(`token`, `tui-sessions.json`, settings). Verify with:

```sh
stat -c '%a %U %n' ~/.config/agent-deck/{token,daemon-id,settings.json,tmux.conf,tui-sessions.json}
find ~/.config/agent-deck/settings ~/.config/agent-deck/tui -maxdepth 1 -printf '%m %u %p\n'
```

Run as the same unprivileged user who owns the code and tmux sessions. Do not run the daemon as root;
do not share the config dir between users.

## systemd user unit + linger

Install the CLI globally (or use the absolute path of a source checkout's launcher), then:

```ini
# ~/.config/systemd/user/agent-deck.service
[Unit]
Description=Agent Deck daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
# --no-open: no browser on the host; the pairing URL is printed to the journal. Use the absolute path from `which agent-deck`.
ExecStart=%h/.local/bin/agent-deck --no-open --port 4280 --roots %h/code
Restart=on-failure
RestartSec=2
# Only the daemon is signalled: the tmux server is detached and must outlive a stop/restart (C3). The daemon closes its
# own Attach PTYs on exit; `control-group` would kill tmux and the sessions with it.
KillMode=process
TimeoutStopSec=10

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now agent-deck.service
# Start at boot without an interactive login (WSL: keep systemd enabled in /etc/wsl.conf).
loginctl enable-linger "$USER"
journalctl --user -u agent-deck -f
# Later: systemctl --user restart agent-deck.service
```

If the service exits on start with a port message, see **Troubleshooting** below. `Restart=on-failure`
keeps a crash loop visible in the journal instead of hiding it.

## Upgrading

1. **Release install:** `agent-deck update` (installs the newest registry version; the launcher runs it on
   the next start) or `npm install -g agent-deck@latest`. Then `systemctl --user restart agent-deck`.
   The launcher keeps the previous version for one rollback (`agent-deck --version` shows what runs).
2. **Source checkout:** `git -C <repo> pull --ff-only && npm ci && npm run build`, then restart the
   daemon. Never `npm install` in a checkout: it can move pinned dependencies; use `npm ci`.
   The Agent SDK packages are no longer dependencies; provide `claude` via `PATH` or `AGENT_DECK_CLAUDE_BIN`.
3. TUI sessions survive the restart: tmux keeps them, and the next attach replays `capture-pane` +
   the in-memory ring (ADR-0002/0007). Running panes keep the **old** hook settings until restarted
   (`--settings` is read once at CLI start); restart a TUI session if hook activity stays degraded.
4. After the upgrade, run the release checks: `npm run typecheck`, `npm test`, and the perf harness
   (`packages/e2e/perf/tui-budgets.ts`). Compare its session-area p95 with the recorded baseline; a
   regression >10% blocks the merge (ADR-0009).

## Claude Code version: display and update

TUI sessions run the user's `claude` binary: `AGENT_DECK_CLAUDE_BIN` if set, otherwise `claude` on
`PATH` (the daemon no longer bundles a CLI through the Agent SDK). When neither resolves, create/start
reports `claude_missing`.

```sh
# What a TUI session will run (the override wins):
which claude
"${AGENT_DECK_CLAUDE_BIN:-claude}" --version
```

Update Claude Code with its own installer/`claude update`, or point `AGENT_DECK_CLAUDE_BIN` at a newer
binary and restart the daemon. Existing TUI panes keep the binary they started with; restart the session
to switch. `/status` inside the TUI shows the CLI's own version.

## Structured logs

Every TUI event is one parseable line; the fields are explicit and never include a token, hook body,
transcript text, or typed input (A5's log scan verifies this):

```text
tui event=session.created session=<uuid> state=running
tui event=state session=<uuid> state=needs_input previous=running
tui event=state session=<uuid> state=exited code=0
tui event=attach session=<uuid> state=running listeners=1
tui event=detach session=<uuid> state=running listeners=0
tui event=reconnect session=<uuid> state=running
tui event=pty.respawn session=<uuid>
tui event=pty.exit session=<uuid> code=143
tui event=fifo.reconnect session=<uuid> reason=eof
tui event=fifo.lost session=<uuid> reason=eof fatal=true
tui event=hook.rejected reason="body too large"
tui event=tombstone.cleaned session=<uuid> code=0
```

Useful aggregations:

```sh
journalctl --user -u agent-deck | grep '^tui event=' | sort | uniq -c
journalctl --user -u agent-deck | grep 'event=state' | awk '{print $3, $4}' | sort | uniq -c
```

Hook rejections are rate-limited to one line per reason per minute (a scanner cannot flood the log).

## Troubleshooting

### `port is already in use`

The daemon prints the platform's check command and exits 1 (no stack trace). Linux/WSL:

```sh
ss -ltnp 'sport = :4280'
lsof -nP -iTCP:4280 -sTCP:LISTEN
```

WSL with mirrored networking shares the port space with Windows: the holder may be a Windows process
or another distro. Run `netstat -ano | findstr :4280` in PowerShell (then `tasklist /FI "PID eq <pid>"`),
or set `networkingMode=nat` in `%UserProfile%\.wslconfig` and `wsl --shutdown`. Start on another port
with `--port <n>` (or `PORT=<n>`).

### `tmux_missing`

Creating a TUI Session fails with an install hint instead of degrading: Debian/Ubuntu
`sudo apt install tmux`, Fedora/RHEL `sudo dnf install tmux`, Arch `sudo pacman -S tmux`, macOS
`brew install tmux`. Re-run the create. Without tmux there is no persistence and no TUI session (C12).

### `claude_missing`

Creating or starting a TUI Session fails when no `claude` binary is found on `PATH` and
`AGENT_DECK_CLAUDE_BIN` is unset or missing. Install Claude Code CLI, log in, or point
`AGENT_DECK_CLAUDE_BIN` at the binary and restart the daemon. The daemon no longer ships the CLI through
the Agent SDK.

### FIFO loss / Attach PTY death

Both recover once automatically. A FIFO whose writer closes is re-opened after `pipe-pane` is
re-established; an Attach PTY that dies while tmux still has the session is respawned. A second
failure marks the session `exited` (metadata and transcript kept) and the pane polls `pane_dead`; use
**Restart** in the UI. A dead pane tombstone is recorded with its exit code and cleaned at the next
reconcile/start.

### Hook activity says “degraded”

The sidebars degrade, never the terminal. Check `event=hook.rejected` lines: a forwarding proxy
(headers), a non-loopback Host, a bad/missing per-session token, or an oversized body (>512 KiB) are
refused by design. Existing panes keep the settings from their start; restart the session after a
daemon port change.

## Performance results

`docs/terminal-first/ACCEPTANCE-RESULTS.md` records the M5 Q1/Q2 numbers, the hardware, network
emulation, browser build, and the raw-data location. Re-run:

```sh
npm run build
npx tsx packages/e2e/perf/tui-budgets.ts --duration-min 1 --runs 3 --latency-ms 15   # quick
npx tsx packages/e2e/perf/tui-budgets.ts --duration-min 10 --runs 3 --latency-ms 15  # release
```

Raw JSON/traces stay outside the repository (throwaway `--report-dir`); only the small summary is
committed.
