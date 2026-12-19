// The one shell quoting helper for every tmux/shell argument (DESIGN §7, C9): every value the daemon interpolates into a
// command goes through it; commands are built as argv arrays, so this only quotes values that end up inside a shell string
// (the tmux start command, `exec cat > <fifo>`). Single quotes: nothing inside them is special, so `$`, backticks, newlines
// and backslashes stay literal; an apostrophe is closed, escaped and reopened (`'` → `'\''`).
export function quote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** The tmux `new-session` launch shape (DESIGN §7): `unset PATH`, the per-launch env adjustments (already quoted), then
 *  the login shell running `script` in `cwd`. `envParts` entries are `unset KEY` / `export KEY=<quoted>`; every value in
 *  `script` must already be quoted with quote(). */
export function loginShellCommand(script: string, envParts: readonly string[] = []): string {
  const env = envParts.length ? `${envParts.join("; ")}; ` : "";
  return `unset PATH; ${env}exec "$SHELL" -lic ${quote(script)}`;
}
