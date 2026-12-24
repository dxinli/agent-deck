// `<config>/daemon.json`: where a running daemon listens. No token. Written when it listens, removed when it exits.
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * `origins`: base URLs this daemon accepts in pairing order (HTTPS hostname, LAN IPs, loopback), without token; `start` prints the QR from them.
 * `attach`: this Hub's attach socket (POSIX); `schema`: the side frame schema range it speaks; `startedBy: "attach"`: another Hub's attach started it (ADR 0023);
 * `exec`: how to run this Hub's own cli (`[node, ...execArgv, cli.js]`); an attaching Hub bridges through it (GH-619);
 * `launcher`: started by the agent-deck launcher (restart exits 75 for it); `managedBy: "systemd"`: runs as a systemd unit (use systemctl).
 */
export type DaemonInfo = { port: number; pid: number; version: string; startedAt: string; origins?: string[]; attach?: string; schema?: [number, number]; startedBy?: "attach"; exec?: string[]; launcher?: boolean; managedBy?: "systemd" };

export const daemonFile = (dir: string) => join(dir, "daemon.json");

/** Temp file + rename: a reader never sees half a file. */
export function writeDaemonFile(dir: string, info: DaemonInfo, fs: { writeFileSync: typeof writeFileSync; renameSync: typeof renameSync } = { writeFileSync, renameSync }) {
  const tmp = `${daemonFile(dir)}.${info.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(info) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, daemonFile(dir));
}

/** The file's content; undefined when it is absent or not a daemon.json. */
export function readDaemonFile(dir: string): DaemonInfo | undefined {
  try {
    const v = JSON.parse(readFileSync(daemonFile(dir), "utf8"));
    return Number.isInteger(v?.port) && Number.isInteger(v?.pid) && typeof v.version === "string" && typeof v.startedAt === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Removes the file when it is this `pid`'s (a daemon that lost the port race must not delete the running one's). */
export function removeDaemonFile(dir: string, pid: number) {
  if (readDaemonFile(dir)?.pid === pid) rmSync(daemonFile(dir), { force: true });
}

/** Writes this daemon's file (last writer wins) and returns the release for its exit: it removes the file only while it is still this pid's. */
export function claimDaemonFile(dir: string, info: DaemonInfo): () => void {
  writeDaemonFile(dir, info);
  return () => removeDaemonFile(dir, info.pid);
}
