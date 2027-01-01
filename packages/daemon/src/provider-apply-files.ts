// Provider apply safe writes (ADR-0049): same-directory timestamped backups, temp files and atomic replace (0600), with
// rollback and cleanup on failure.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { fail, ProviderApplyError, type ProviderWrite } from "./provider-apply-core.ts";
/** The compact UTC timestamp used in backup names (`settings.json.2027-01-01T00-00-00-000Z.bak`). */
const providerBackupStamp = (date: Date): string => date.toISOString().replace(/[:.]/g, "-");

/** Creates a same-directory timestamped backup (`0600`, never overwriting an existing backup); returns its basename. */
function createProviderBackup(file: string, content: string, now: () => Date = () => new Date()): string {
  const dir = dirname(file);
  const base = `${basename(file)}.${providerBackupStamp(now())}`;
  for (let n = 0; n < 1000; n++) {
    const backup = join(dir, `${base}${n ? `-${n}` : ""}.bak`);
    try {
      writeFileSync(backup, content, { flag: "wx", mode: 0o600 });
      chmodSync(backup, 0o600);
      return basename(backup);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      return fail("write_failed", "Could not back up the Hub config file");
    }
  }
  return fail("write_failed", "Could not back up the Hub config file");
}

/**
 * Writes changed files safely: prepare same-directory `0600` temp files first, back up existing targets (`0600` timestamped,
 * same directory) before replacing, then rename atomically. On any failure the original targets stay unchanged and temp files
 * (plus backups from the failed attempt) are cleaned up. Returns the backup basenames created.
 */
export function writeProviderFiles(targets: ProviderWrite[], now: () => Date = () => new Date()): string[] {
  const pending: { file: string; text: string; tmp: string; existed: boolean; oldText?: string; backup?: string }[] = [];
  const renamed: typeof pending = [];
  try {
    for (const t of targets) {
      let current: string | undefined;
      try {
        current = readFileSync(t.file, "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") return fail("write_failed", "Could not read the Hub config file");
      }
      if (current === t.text) continue;
      mkdirSync(dirname(t.file), { recursive: true, mode: 0o700 });
      const tmp = `${t.file}.${randomBytes(6).toString("hex")}.tmp`;
      writeFileSync(tmp, t.text, { flag: "wx", mode: 0o600 });
      pending.push({ file: t.file, text: t.text, tmp, existed: current !== undefined, ...(current !== undefined && { oldText: current }) });
      chmodSync(tmp, 0o600);
    }
    if (!pending.length) return [];
    for (const p of pending) {
      if (p.existed && p.oldText !== undefined) p.backup = createProviderBackup(p.file, p.oldText, now);
    }
    for (const p of pending) {
      renameSync(p.tmp, p.file);
      renamed.push(p);
      chmodSync(p.file, 0o600);
    }
    return pending.flatMap((p) => (p.backup ? [p.backup] : []));
  } catch (e) {
    for (const p of pending) {
      try {
        rmSync(p.tmp, { force: true });
      } catch {}
    }
    for (const p of renamed.reverse()) {
      try {
        if (p.existed && p.oldText !== undefined) {
          const restore = `${p.file}.${randomBytes(6).toString("hex")}.tmp`;
          writeFileSync(restore, p.oldText, { flag: "wx", mode: 0o600 });
          renameSync(restore, p.file);
        } else rmSync(p.file, { force: true });
      } catch {}
    }
    for (const p of pending) {
      if (p.backup) {
        try {
          rmSync(join(dirname(p.file), p.backup), { force: true });
        } catch {}
      }
    }
    if (e instanceof ProviderApplyError) throw e;
    return fail("write_failed", "Could not write the Hub config file");
  }
}