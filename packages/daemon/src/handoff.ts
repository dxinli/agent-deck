// Session-level Handoff service (ADR-0055). In-memory only, non-idempotent, no target locks and no Transcript parsing:
// sends the `handoff` skill prompt to the idle source Session, waits for the pinned `.scratch/handoff/*.md` file to
// settle on disk, then delivers to a new or an existing receiving TUI Session (compacting the latter first).
import { mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, join } from "node:path";
import {
  HANDOFF_COMPACT_PROMPT,
  HANDOFF_DIR_NAME,
  isCliName,
  isValidTuiPrompt,
  skillInvocationPrefix,
  handoffSourcePrompt,
  handoffCompactPrompt,
  handoffTargetPrompt,
  type CliCapabilities,
  type CliName,
  type HandoffCandidate,
  type HandoffListResult,
  type HandoffStartResult,
  type HandoffSummary,
  type HandoffTarget,
  type SessionListItem,
} from "@agent-deck/protocol";

export type HandoffTui = {
  list(): SessionListItem[];
  create(o: { cwd: string; name: string; cli?: CliName; prompt?: string }): Promise<{ session: SessionListItem } | { code: string; message: string }>;
  sendPrompt(sessionId: string, prompt: string): { code: string; message: string } | undefined;
};

export type HandoffDeps = {
  tui: HandoffTui;
  allowed(path: unknown): string | undefined;
  cliCapabilities(cli: CliName): CliCapabilities | undefined;
  now?: () => number;
  intervalMs?: number;
  setInterval?(fn: () => void, ms: number): unknown;
  clearInterval?(handle: unknown): void;
};

export type HandoffFailure = { code: string; message: string };
export type HandoffStartOutcome = { ok: true; result: HandoffStartResult } | { ok: false; failure: HandoffFailure };

type Track = HandoffSummary & {
  targetCwd: string;
  sourceCli: CliName;
  sentAt: number;
  lastSize: number;
  lastMtime: number;
  stableSince: number;
  fileReadyAt?: number;
  compactSentAt?: number;
  sawBusy?: boolean;
  lastBusyAt?: number;
  compactDone?: boolean;
  inFlight?: boolean;
};

export type HandoffService = {
  start(input: { sourceSessionId: string; focus?: string; target: HandoffTarget; filePath?: string }): Promise<HandoffStartOutcome>;
  list(sourceSessionId: string): HandoffListResult;
  deliver(input: { sourceSessionId: string; handoffId: string }): Promise<HandoffStartOutcome>;
  dismiss(input: { sourceSessionId: string; handoffId: string }): void;
  retry(input: { sourceSessionId: string; handoffId: string }): Promise<HandoffStartOutcome>;
  /** Test seam: run one monitor pass now. */
  tick(): Promise<void>;
  stop(): void;
};

const TARGET_IDLE_TIMEOUT_MS = 10 * 60_000;
/** Max time the source is given to produce the document before `writing` asks for user attention. */
const SOURCE_WRITE_TIMEOUT_MS = 5 * 60_000;
const TERMINAL_KEEP_MS = 30 * 60_000;
const TERMINAL = new Set(["done", "failed"]);

const pad = (n: number) => String(n).padStart(2, "0");
function existingHandoffInSourceDir(cwd: string, p: string): string | undefined {
  try {
    const dir = realpathSync(join(cwd, ".scratch", "handoff"));
    const real = realpathSync(p);
    if (!real.startsWith(dir + "/") || !real.endsWith(".md")) return undefined;
    const st = statSync(real);
    return st.isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

function listExistingHandoffs(cwd: string): { path: string; mtimeMs: number }[] {
  try {
    const dir = join(cwd, ".scratch", "handoff");
    return readdirSync(dir)
      .filter((n) => n.endsWith(".md"))
      .map((n) => {
        const fp = join(dir, n);
        try {
          const st = statSync(fp);
          return st.isFile() && st.size > 0 ? { path: fp, mtimeMs: st.mtimeMs } : undefined;
        } catch {
          return undefined;
        }
      })
      .filter((x): x is { path: string; mtimeMs: number } => x !== undefined)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 20);
  } catch {
    return [];
  }
}

function stampOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function publicSummary(t: Track): HandoffSummary {
  const { targetCwd: _tc, sourceCli: _sc, sentAt: _sa, lastSize: _ls, lastMtime: _lm, stableSince: _st, fileReadyAt: _fr, compactSentAt: _cs, sawBusy: _sb, lastBusyAt: _lb, compactDone: _cd, inFlight: _if, ...rest } = t;
  return rest;
}

export function createHandoffService(deps: HandoffDeps): HandoffService {
  const now = deps.now ?? Date.now;
  const intervalMs = deps.intervalMs ?? 1000;
  const setTimer = deps.setInterval ?? ((fn: () => void, ms: number) => {
    const h = setInterval(fn, ms);
    h.unref?.();
    return h;
  });
  const clearTimer = deps.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));

  const tracks = new Map<string, Track>();
  let timer: unknown;
  let stopped = false;

  const activeExists = () => [...tracks.values()].some((t) => !TERMINAL.has(t.status) && t.status !== "needs_manual");
  const syncTimer = () => {
    if (activeExists() && timer === undefined) timer = setTimer(() => void tick(), intervalMs);
    else if (!activeExists() && timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
  };

  const rowsById = () => new Map(deps.tui.list().map((r) => [r.id, r]));

  /** Creates `<cwd>/.scratch/handoff` and its self-contained `.gitignore` (`*`) so handoff files never enter git. */
  const prepareHandoffFile = (sourceCwd: string, sourceSessionId: string): string | HandoffFailure => {
    try {
      const dir = join(sourceCwd, ".scratch", "handoff");
      mkdirSync(dir, { recursive: true });
      const realDir = realpathSync(dir);
      if (!deps.allowed(realDir)) return { code: "path_not_allowed", message: `not inside the allowlisted roots: ${realDir}` };
      const gi = join(realDir, ".gitignore");
      let current = "";
      try {
        current = readFileSync(gi, "utf8");
      } catch {}
      if (current !== "*\n") writeFileSync(gi, "*\n", "utf8");
      const shortId = sourceSessionId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "session";
      return join(realDir, `handoff-${stampOf(now())}-${shortId}-${randomBytes(2).toString("hex")}.md`);
    } catch (e) {
      return { code: "fs_error", message: String((e as { message?: string })?.message ?? e) };
    }
  };

  /** Core delivery once the handoff document is ready. `manual` skips waiting/compacting and sends right away. */
  const deliverToTarget = async (t: Track, manual: boolean): Promise<HandoffFailure | undefined> => {
    const rows = rowsById();
    const prompt = handoffTargetPrompt(t.filePath, t.focus);

    if (t.target.mode === "new") {
      const cli = t.target.cli ?? t.sourceCli;
      // Only adapters declaring startup prompt delivery may carry `prompt` in `tui.create` (Codex does not).
      const canAuto = deps.cliCapabilities(cli)?.promptDelivery?.supported === true;
      const created = await deps.tui.create({
        cwd: t.targetCwd,
        name: `Handoff: ${basename(t.targetCwd) || t.filePath}`,
        cli,
        ...(canAuto ? { prompt } : {}),
      });
      if (!("session" in created)) {
        if (manual) return { code: created.code, message: created.message };
        t.status = "failed";
        t.error = created.message;
        return { code: created.code, message: created.message };
      }
      t.receivingSessionId = created.session.id;
      t.status = "done";
      if (!canAuto) t.manualPrompt = prompt;
      return undefined;
    }

    const targetId = t.target.sessionId;
    const row = rows.get(targetId);
    if (!row || row.state === "exited") {
      const f = { code: "not_running", message: "the receiving Session is not running" };
      if (manual) return f;
      t.status = "failed";
      t.error = f.message;
      return f;
    }

    const compactRunning = t.compactSentAt !== undefined && !t.compactDone && !manual;
    if (row.state !== "idle" && !compactRunning) {
      // Neither idle to start compaction nor idle to receive the document; never interrupt an active turn.
      if (manual) return { code: "session_not_idle", message: `the receiving Session is ${row.state}; wait until it is idle` };
      if (now() - (t.fileReadyAt ?? t.createdAt) >= TARGET_IDLE_TIMEOUT_MS) {
        t.status = "needs_manual";
        t.manualPrompt = prompt;
      }
      return { code: "session_not_idle", message: `the receiving Session is ${row.state}` };
    }

    // `manual` for an existing target sends the document directly (no extra compaction on user-forced retry).
    const skipCompact = manual || t.compactDone;
    if (!skipCompact) {
      if (t.compactSentAt === undefined) {
        const err = deps.tui.sendPrompt(targetId, handoffCompactPrompt(t.focus));
        if (err) {
          if (err.code === "session_not_idle") return { code: err.code, message: err.message };
          t.status = "failed";
          t.error = err.message;
          return { code: err.code, message: err.message };
        }
        t.compactSentAt = now();
        t.sawBusy = false;
        t.lastBusyAt = now();
        t.status = "compacting";
        return undefined;
      }
      // Compaction in flight: watch its non-idle -> idle transition without treating `running` as an error.
      const elapsed = now() - t.compactSentAt;
      if (row.state !== "idle") {
        t.sawBusy = true;
        t.lastBusyAt = now();
        if (elapsed >= 15 * 60_000) {
          t.status = "needs_manual";
          t.manualPrompt = prompt;
        }
        return undefined;
      }
      if (elapsed < 3000) return undefined;
      const settled = t.sawBusy ? now() - (t.lastBusyAt ?? now()) >= 2000 : elapsed >= 10_000;
      if (!settled) {
        if (elapsed >= 15 * 60_000) {
          t.status = "needs_manual";
          t.manualPrompt = prompt;
        }
        return undefined;
      }
      t.compactDone = true;
    }

    const err = deps.tui.sendPrompt(targetId, prompt);
    if (err) {
      if (err.code === "session_not_idle") return { code: err.code, message: err.message };
      if (manual) return { code: err.code, message: err.message };
      t.status = "failed";
      t.error = err.message;
      return { code: err.code, message: err.message };
    }
    t.status = "done";
    t.receivingSessionId = targetId;
    delete t.manualPrompt;
    return undefined;
  };

  const stepTrack = async (t: Track): Promise<void> => {
    if (t.inFlight || TERMINAL.has(t.status)) return;
    t.inFlight = true;
    try {
      if (t.status === "needs_manual") {
        // Only moves out of needs_manual when the user explicitly asks via `deliver`.
        return;
      }
      if (t.status === "writing") {
        const st = statSyncSafe(t.filePath);
        if (!st || st.size === 0 || st.mtimeMs < t.sentAt - 5000) {
          if (now() - t.sentAt >= SOURCE_WRITE_TIMEOUT_MS) {
            t.status = "needs_manual";
            t.error = "source did not write the handoff file within 5 minutes; retry the source prompt or send a document manually";
          }
        }
        if (t.status !== "writing") return;
        if (!st || st.size <= 0 || st.mtimeMs < t.sentAt - 5000) {
          t.stableSince = now();
          t.lastSize = -1;
          t.lastMtime = -1;
          return;
        }
        if (st.size === t.lastSize && st.mtimeMs === t.lastMtime) {
          if (now() - t.stableSince >= 2000) {
            t.fileReadyAt = now();
            t.status = "delivering";
            await deliverToTarget(t, false);
          }
        } else {
          t.lastSize = st.size;
          t.lastMtime = st.mtimeMs;
          t.stableSince = now();
        }
        return;
      }
      await deliverToTarget(t, false);
    } catch (e) {
      t.status = "failed";
      t.error = String((e as { message?: string })?.message ?? e);
    } finally {
      t.inFlight = false;
      syncTimer();
    }
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    const cutoff = now() - TERMINAL_KEEP_MS;
    for (const [id, t] of tracks) if (TERMINAL.has(t.status) && (t.createdAt < cutoff)) tracks.delete(id);
    const active = [...tracks.values()].filter((t) => !TERMINAL.has(t.status));
    await Promise.allSettled(active.map((t) => stepTrack(t)));
    syncTimer();
  };

  const start: HandoffService["start"] = async ({ sourceSessionId, focus, target, filePath: existingPath }) => {
    stopped = false;
    const rows = rowsById();
    const source = rows.get(sourceSessionId);
    if (!source || source.external) return { ok: false, failure: { code: "not_found", message: `no such TUI session: ${sourceSessionId}` } };
    if (source.state === "exited") return { ok: false, failure: { code: "not_running", message: "the source Session has exited" } };
    if (source.state !== "idle") return { ok: false, failure: { code: "session_not_idle", message: `the source Session is ${source.state}; wait until it is idle` } };

    const cleanFocus = typeof focus === "string" ? focus.trim().slice(0, 1000) : undefined;
    let targetCwd = source.cwd;
    if (target.mode === "new") {
      if (target.cli !== undefined && !isCliName(target.cli)) return { ok: false, failure: { code: "bad_request", message: "invalid target cli" } };
      if (target.cwd !== undefined) {
        const allowed = deps.allowed(target.cwd);
        if (!allowed) return { ok: false, failure: { code: "path_not_allowed", message: `not a directory inside the allowlisted roots: ${target.cwd}` } };
        try {
          if (!statSync(allowed).isDirectory()) return { ok: false, failure: { code: "path_not_allowed", message: "target cwd is not a directory" } };
        } catch {
          return { ok: false, failure: { code: "path_not_allowed", message: "target cwd is not a directory" } };
        }
        targetCwd = allowed;
      }
    } else if (target.mode === "existing") {
      if (!target.sessionId || target.sessionId === sourceSessionId) {
        return { ok: false, failure: { code: "bad_request", message: "the receiving Session must differ from the source Session" } };
      }
      const targetRow = rows.get(target.sessionId);
      if (!targetRow || targetRow.external || targetRow.state === "exited") {
        return { ok: false, failure: { code: "not_running", message: "the receiving Session is not an active TUI Session" } };
      }
    } else {
      return { ok: false, failure: { code: "bad_request", message: "target must be mode new or existing" } };
    }

    const prefix = skillInvocationPrefix(deps.cliCapabilities(source.cli));
    if (prefix === undefined) return { ok: false, failure: { code: "prompt_delivery_unsupported", message: `CLI ${source.cli} has no skill invocation syntax` } };

    const sendSourcePrompt = (fp: string): HandoffFailure | undefined => {
      const prompt = handoffSourcePrompt({ skillPrefix: prefix, filePath: fp, focus: cleanFocus });
      if (!isValidTuiPrompt(prompt)) return { code: "bad_request", message: "prompt too long" };
      const err = deps.tui.sendPrompt(sourceSessionId, prompt);
      return err ? { code: err.code, message: err.message } : undefined;
    };

    if (existingPath !== undefined) {
      const resolved = existingHandoffInSourceDir(source.cwd, existingPath);
      if (!resolved) return { ok: false, failure: { code: "path_not_allowed", message: "file must be an existing .md file inside .scratch/handoff of the source directory" } };
      const st = statSyncSafe(resolved);
      if (!st || st.size === 0) return { ok: false, failure: { code: "not_found", message: "handoff file is empty or missing" } };
      const ts = now();
      const t: Track = {
        id: randomBytes(8).toString("hex"),
        sourceSessionId,
        filePath: resolved,
        ...(cleanFocus ? { focus: cleanFocus } : {}),
        target,
        status: "delivering",
        createdAt: ts,
        targetCwd,
        sourceCli: source.cli,
        sentAt: ts,
        fileReadyAt: ts,
        lastSize: st.size,
        lastMtime: st.mtimeMs,
        stableSince: ts,
      };
      tracks.set(t.id, t);
      const failure = await deliverToTarget(t, false);
      if (failure?.code === "session_not_idle") t.status = "needs_manual", t.manualPrompt = handoffTargetPrompt(t.filePath, t.focus);
      syncTimer();
      return { ok: true, result: { handoff: publicSummary(t) } };
    }


    const filePath = prepareHandoffFile(source.cwd, sourceSessionId);
    if (typeof filePath !== "string") return { ok: false, failure: filePath };
    const sendErr = sendSourcePrompt(filePath);
    if (sendErr) return { ok: false, failure: sendErr };

    const ts = now();
    const t: Track = {
      id: randomBytes(8).toString("hex"),
      sourceSessionId,
      filePath,
      ...(cleanFocus ? { focus: cleanFocus } : {}),
      target,
      status: "writing",
      createdAt: ts,
      targetCwd,
      sourceCli: source.cli,
      sentAt: ts,
      lastSize: -1,
      lastMtime: -1,
      stableSince: ts,
    };
    tracks.set(t.id, t);
    syncTimer();
    return { ok: true, result: { handoff: publicSummary(t) } };
  };


  const list = (sourceSessionId: string): HandoffListResult => {
    const sourceRow = rowsById().get(sourceSessionId);
    const candidates: HandoffCandidate[] = deps.tui
      .list()
      .filter((r) => !r.external && r.id !== sourceSessionId && r.state !== "exited")
      .map((r) => ({ id: r.id, title: r.title, cwd: r.cwd, cli: r.cli, state: r.state }));
    return {
      handoffs: [...tracks.values()]
        .filter((t) => t.sourceSessionId === sourceSessionId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((t) => publicSummary(t)),
      candidates,
      existingFiles: listExistingHandoffs(sourceRow?.cwd ?? ""),
    };
  };

  const deliver: HandoffService["deliver"] = async ({ sourceSessionId, handoffId }) => {
    const t = tracks.get(handoffId);
    if (!t || t.sourceSessionId !== sourceSessionId) return { ok: false, failure: { code: "not_found", message: "no such handoff" } };
    const st = statSyncSafe(t.filePath);
    if (!st || st.size === 0) return { ok: false, failure: { code: "not_found", message: "the handoff document is not written yet; use Retry to send the source prompt again" } };
    if (t.status !== "needs_manual" && t.status !== "failed") t.fileReadyAt = t.fileReadyAt ?? now();
    t.status = "delivering";
    delete t.error;
    const failure = await deliverToTarget(t, true);
    if (failure && (t as HandoffSummary).status !== "done") {
      if (failure.code !== "session_not_idle") { t.status = "needs_manual"; t.manualPrompt = handoffTargetPrompt(t.filePath, t.focus); }
      else { t.status = "needs_manual"; t.manualPrompt = handoffTargetPrompt(t.filePath, t.focus); }
      syncTimer();
      return { ok: false, failure };
    }
    syncTimer();
    return { ok: true, result: { handoff: publicSummary(t) } };
  };

  const dismiss: HandoffService["dismiss"] = ({ sourceSessionId, handoffId }) => {
    const t = tracks.get(handoffId);
    if (t && t.sourceSessionId === sourceSessionId && !t.inFlight) {
      tracks.delete(handoffId);
      syncTimer();
    }
  };

  const retry: HandoffService["retry"] = async ({ sourceSessionId, handoffId }) => {
    const t = tracks.get(handoffId);
    if (!t || t.sourceSessionId !== sourceSessionId) return { ok: false, failure: { code: "not_found", message: "no such handoff" } };
    const row = rowsById().get(sourceSessionId);
    if (!row || row.state === "exited") return { ok: false, failure: { code: "not_running", message: "source session exited" } };
    if (row.state !== "idle") return { ok: false, failure: { code: "session_not_idle", message: `the source Session is ${row.state}; wait until it is idle` } };
    const prefix = skillInvocationPrefix(deps.cliCapabilities(t.sourceCli));
    if (prefix === undefined) return { ok: false, failure: { code: "prompt_delivery_unsupported", message: `CLI ${t.sourceCli} has no skill invocation syntax` } };
    const prompt = handoffSourcePrompt({ skillPrefix: prefix, filePath: t.filePath, focus: t.focus });
    const err = deps.tui.sendPrompt(sourceSessionId, prompt);
    if (err) return { ok: false, failure: { code: err.code, message: err.message } };
    delete t.error;
    delete t.manualPrompt;
    delete t.receivingSessionId;
    delete t.fileReadyAt;
    delete t.compactSentAt;
    delete t.sawBusy;
    delete t.lastBusyAt;
    delete t.compactDone;
    t.status = "writing";
    t.sentAt = now();
    t.lastSize = -1;
    t.lastMtime = -1;
    t.stableSince = now();
    t.createdAt = now();
    tracks.set(t.id, t);
    syncTimer();
    return { ok: true, result: { handoff: publicSummary(t) } };
  };

  return {
    start,
    list,
    deliver,
    retry,
    dismiss,
    tick,
    stop: () => {
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
      stopped = true;
    },
  };
}

function statSyncSafe(p: string): { size: number; mtimeMs: number } | undefined {
  try {
    const st = statSync(p);
    return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : undefined;
  } catch {
    return undefined;
  }
}

export { HANDOFF_DIR_NAME };
