// GH-619: find the live Hub of a machine (its daemon.json) so an attaching Hub bridges through that Hub's own cli: no install of this build.
import { schemaOverlap, SIDE_SCHEMA } from "./side-frame.ts";

/**
 * POSIX sh: prints `AGENT_DECK_CHECK hub=<base64 of daemon.json>` when that file exists, its pid is alive and its attach socket exists (a stale file of a crashed Hub whose pid was reused has no socket). The pid is digits only (sed), so it is safe to pass on.
 * The path is `configDir()` on Linux and macOS (`XDG_CONFIG_HOME` or `~/.config`). daemon.json holds no token.
 */
export const HUB_PROBE = `f="\${XDG_CONFIG_HOME:-$HOME/.config}/agent-deck/daemon.json"
p=$(sed -n 's/.*"pid":\\([0-9][0-9]*\\).*/\\1/p' "$f" 2>/dev/null)
a=$(sed -n 's/.*"attach":"\\([^"]*\\)".*/\\1/p' "$f" 2>/dev/null)
[ -n "$p" ] && [ -S "$a" ] && kill -0 "$p" 2>/dev/null && printf 'AGENT_DECK_CHECK hub=%s\\n' "$(base64 < "$f" | tr -d '\\n')"`;

export type Hub = { exec: string[]; version: string };
export type HubProbe = { version: string; schema?: [number, number]; compatible: boolean };

/** The daemon.json a HUB_PROBE line carries, validated as an object with an attach socket, version and optional schema; undefined otherwise. */
function readHubJson(stdout: string): Record<string, unknown> | undefined {
  const line = stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith("AGENT_DECK_CHECK hub="));
  if (!line) return undefined;
  try {
    const v = JSON.parse(Buffer.from(line.slice("AGENT_DECK_CHECK hub=".length), "base64").toString("utf8"));
    if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
    const { attach, schema, version } = v as Record<string, unknown>;
    const validSchema = Array.isArray(schema) && schema.length === 2 && schema.every(Number.isInteger);
    if (typeof attach !== "string" || attach === "" || typeof version !== "string" || version === "") return undefined;
    if (schema !== undefined && !validSchema) return undefined;
    return v as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** What the read-only Side handshake reports about a running agent-deck there (ADR-0048): it need not be schema-compatible with this Hub. */
export function parseHubProbe(stdout: string): HubProbe | undefined {
  const v = readHubJson(stdout);
  if (!v) return undefined;
  const rawSchema = v.schema;
  const schema = Array.isArray(rawSchema) ? (rawSchema as [number, number]) : undefined;
  return {
    version: String(v.version).slice(0, 100),
    ...(schema && { schema: [schema[0], schema[1]] }),
    compatible: !!schema && schemaOverlap(schema, SIDE_SCHEMA),
  };
}

/** A live Hub of this machine that this build can bridge through; undefined otherwise. The output comes from another machine: validated, never trusted. */
export function parseHub(stdout: string): Hub | undefined {
  const probe = parseHubProbe(stdout);
  const v = readHubJson(stdout);
  if (!probe || !probe.compatible || !v) return undefined;
  const { exec } = v;
  const ok = Array.isArray(exec) && exec.length >= 1 && exec.length <= 32 && exec.every((e) => typeof e === "string" && e !== "") && exec[0].startsWith("/");
  return ok ? { exec: exec as string[], version: probe.version } : undefined;
}
