// Area: TUI Sessions (`tui.*`, DESIGN section 4, ADR-0006; the only Session kind, ADR-0011). Per connection: the attached sessions; `close`
// detaches them (the tmux session keeps running, C3). tui.create is the allowlisted-cwd gate + the manager; tui.attach
// registers the listener, captures the pane screen and its geometry and answers tui.attach.result with the request's
// reqId directly (the reply is its own message shape, not `{type:"reply"}`), then the live frames stream on the same socket.
import { statSync } from "node:fs";
import { basename } from "node:path";
import type { TuiTypes } from "./areas.ts";
import type { DaemonContext, MediaRead } from "./daemon-context.ts";
import type { Area, Connection, Handlers, Msg, Respond } from "./dispatch.ts";
import { CLI_NAMES, TUI_PROMPT_RULE, isCliName, isPromptImage, isValidTuiPrompt, tuiTerminalId } from "@agent-deck/protocol";
import { defaultMediaDecodeCache, mediaLocatorKey, mediaType, type MediaLocator } from "./media.ts";

export type TuiAreaContext = Pick<DaemonContext, "allowed" | "isRemoving" | "tui" | "addProject" | "media" | "mediaDecodeCache" | "handoff">;

export function createTuiArea(ctx: TuiAreaContext, conn: Connection): Area<TuiTypes> {
  const { allowed, isRemoving, tui, addProject, media, mediaDecodeCache } = ctx;

  const create = async (msg: Msg<"tui.create">, r: Respond) => {
    const cwd = allowed(msg.cwd);
    if (!cwd) return r.fail("cwd_not_allowed", `not a directory inside the allowlisted roots: ${msg.cwd}`);
    let exists = false;
    try {
      exists = statSync(cwd).isDirectory();
    } catch {
      exists = false;
    }
    if (!exists) return r.fail("cwd_not_allowed", `not a directory inside the allowlisted roots: ${msg.cwd}`);
    if (isRemoving(cwd)) return r.fail("worktree_removing", "This worktree is being removed");
    if (msg.resumeSessionId !== undefined && typeof msg.resumeSessionId !== "string") return r.fail("bad_request", "resumeSessionId must be a string");
    if (msg.cli !== undefined && !isCliName(msg.cli)) return r.fail("bad_request", `cli must be one of ${CLI_NAMES.join(", ")}`);
    if (msg.prompt !== undefined && !isValidTuiPrompt(msg.prompt)) return r.fail("bad_request", TUI_PROMPT_RULE);
    const created = await tui.create({ cwd, name: msg.name, ...(msg.cli !== undefined && { cli: msg.cli }), resume: msg.resume, ...(msg.resumeSessionId !== undefined && { resumeSessionId: msg.resumeSessionId }), ...(msg.prompt !== undefined && { prompt: msg.prompt }) });
    if (created && "code" in created) return r.fail(created.code, created.message);
    // A created session's cwd is a project, so its row shows in session.list.
    addProject(cwd);
    return r.reply(created);
  };

  const attach = async (msg: Msg<"tui.attach">, r: Respond) => {
    const terminalId = tuiTerminalId(msg.sessionId);
    const attached = await tui.attach(msg.sessionId, conn.ws, {
      onOutput: (data) => conn.send({ type: "terminal.output", terminalId, data }),
      onReset: () => conn.send({ type: "terminal.output", terminalId, data: "", reset: true }),
      onResize: (cols, rows) => conn.send({ type: "terminal.geometry", terminalId, cols, rows }),
      backlog: () => conn.ws.bufferedAmount,
    });
    if (!attached || "code" in attached) return r.fail(attached.code, attached.message);
    // The reply of tui.attach is its own message shape: sent directly with the request's reqId, then the live
    // terminal.output frames stream on this socket (the snapshot precedes them on the wire). `cols`/`rows` tell the
    // client which grid the snapshot and live frames are laid out for.
    conn.send({ type: "tui.attach.result", reqId: msg.reqId, sessionId: msg.sessionId, terminalId, scrollback: attached.scrollback, cols: attached.cols, rows: attached.rows });
    attached.flush();
  };

  /** A restarted session's cwd is a project too; a worktree being removed is refused exactly like tui.create, and the
   *  manager gates the path again (cwd_not_allowed when gone). A Missing-cwd Session requires an explicit target
   *  directory D inside the allowlisted roots; a normal cwd ignores `cwd` (existing behavior). */
  const restart = async (msg: Msg<"tui.restart">, r: Respond) => {
    const cwd = tui.sessionCwd(msg.sessionId);
    if (cwd && isRemoving(cwd)) return r.fail("worktree_removing", "This worktree is being removed");
    // Only a Missing-cwd Session takes the explicit target directory; a normal session ignores `cwd`.
    let recordedMissing = false;
    if (cwd) {
      try {
        recordedMissing = !statSync(cwd).isDirectory();
      } catch {
        recordedMissing = true;
      }
    }
    let target: string | undefined;
    if (recordedMissing && msg.cwd !== undefined) {
      if (typeof msg.cwd !== "string") return r.fail("bad_request", "cwd must be a string");
      target = allowed(msg.cwd);
      let exists = false;
      if (target) {
        try {
          exists = statSync(target).isDirectory();
        } catch {
          exists = false;
        }
      }
      if (!target || !exists) return r.fail("cwd_not_allowed", `not a directory inside the allowlisted roots: ${msg.cwd}`);
      if (isRemoving(target)) return r.fail("worktree_removing", "This worktree is being removed");
    }
    const restarted = await tui.restart(msg.sessionId, { fresh: msg.fresh, ...(target !== undefined && { cwd: target }) });
    if (restarted && "code" in restarted) return r.fail(restarted.code, restarted.message);
    // A deferred relocation (Pi's Continue/Fork prompt) keeps the recorded old missing cwd until the user chooses; the
    // chosen target directory is the restarted session's directory for the project list either way.
    let restartedCwd = restarted.session.cwd;
    try {
      if (!statSync(restartedCwd).isDirectory()) restartedCwd = target ?? restartedCwd;
    } catch {
      restartedCwd = target ?? restartedCwd;
    }
    addProject(restartedCwd);
    return r.reply(restarted);
  };

  const strSession = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 512;
  const handoffUnavailable = (r: Respond) => r.fail("unknown_type", "handoff is not available");

  const handlers: Handlers<TuiTypes> = {
    "tui.handoff": async (msg, r) => {
      if (!ctx.handoff) return handoffUnavailable(r);
      if (!strSession(msg.sessionId)) return r.fail("bad_request", "sessionId is required");
      if (msg.focus !== undefined && (typeof msg.focus !== "string" || msg.focus.length > 1000 || msg.focus.includes("\0"))) return r.fail("bad_request", "focus must be at most 1000 characters");
      if (msg.filePath !== undefined && (typeof msg.filePath !== "string" || msg.filePath.length > 1024 || msg.filePath.includes("\0"))) return r.fail("bad_request", "filePath is invalid");
      const out = await ctx.handoff.start({ sourceSessionId: msg.sessionId, ...(msg.focus !== undefined && { focus: msg.focus }), target: msg.target, ...(msg.filePath !== undefined && { filePath: msg.filePath }) });
      return out.ok ? r.reply(out.result) : r.fail(out.failure.code, out.failure.message);
    },
    "tui.handoffs": async (msg, r) => {
      if (!ctx.handoff) return handoffUnavailable(r);
      return r.reply(ctx.handoff.list(msg.sessionId));
    },
    "tui.handoffDeliver": async (msg, r) => {
      if (!ctx.handoff) return handoffUnavailable(r);
      const out = await ctx.handoff.deliver({ sourceSessionId: msg.sessionId, handoffId: msg.handoffId });
      return out.ok ? r.reply(out.result) : r.fail(out.failure.code, out.failure.message);
    },
    "tui.handoffRetry": async (msg, r) => {
      if (!ctx.handoff) return handoffUnavailable(r);
      const out = await ctx.handoff.retry({ sourceSessionId: msg.sessionId, handoffId: msg.handoffId });
      return out.ok ? r.reply(out.result) : r.fail(out.failure.code, out.failure.message);
    },
    "tui.handoffDismiss": async (msg, r) => {
      if (!ctx.handoff) return handoffUnavailable(r);
      ctx.handoff.dismiss({ sourceSessionId: msg.sessionId, handoffId: msg.handoffId });
      return r.reply({});
    },
    "tui.create": create,
    "tui.attach": attach,
    "tui.restart": restart,
    /** A1: close a running session but keep its row/record as exited (restartable; the Transcript stays, C5). */
    "tui.close": async (msg, r) => {
      const closed = await tui.closeSession(msg.sessionId);
      if ("code" in closed) return r.fail(closed.code, closed.message);
      return r.reply(closed);
    },
    "tui.transcript": async (msg, r) => {
      const result = await tui.transcript(msg.sessionId, {
        ...(msg.before !== undefined && { before: msg.before }),
        ...(msg.anchor !== undefined && { anchor: msg.anchor }),
        ...(msg.after !== undefined && { after: msg.after }),
        ...(msg.limit !== undefined && { limit: msg.limit }),
      }, msg.cwd);
      if ("code" in result) return r.fail(result.code, result.message);
      return r.reply(result);
    },
    "tui.transcriptPrompts": async (msg, r) => {
      const result = await tui.prompts(msg.sessionId, msg.known, msg.cwd);
      if ("code" in result) return r.fail(result.code, result.message);
      return r.reply(result);
    },
    /** The newest context window usage of the Session, from the adapter reader's cache (no transcript parts). */
    "tui.context": async (msg, r) => {
      const result = await tui.context(msg.sessionId, msg.cwd);
      if ("code" in result) return r.fail(result.code, result.message);
      return r.reply(result);
    },
    /** The pasted image of a `[Image #N]` placeholder: the manager resolves the CLI's file of this session and N; the
     *  media nonce serves it like fs.media. A missing file is `not_found`; the client treats any failure as no preview. */
    "tui.image": async (msg, r) => {
      const found = tui.image(msg.sessionId, msg.n, msg.occurrence);
      if ("code" in found) return r.fail(found.code, found.message);
      try {
        const st = statSync(found.path);
        const mime = mediaType(found.path);
        if (!mime?.startsWith("image/")) return r.fail("not_found", `no image ${msg.n} for TUI session ${msg.sessionId}`);
        const nonce = conn.nonceFor(found.path);
        media.set(nonce, { src: { kind: "file", path: found.path, root: found.root }, ws: conn.ws, createdAt: Date.now() });
        return r.reply({ url: `/media/${nonce}/${encodeURIComponent(basename(found.path))}?v=${st.mtimeMs}`, mime, size: st.size, mtime: st.mtimeMs });
      } catch {
        return r.fail("not_found", `no image ${msg.n} for TUI session ${msg.sessionId}`);
      }
    },
    /** Attach an uploaded image to the running CLI prompt: the adapter validates/formats the path and the manager
     *  writes it; a failure leaves the prompt text untouched. */
    "tui.imagePaste": async (msg, r) => {
      const failed = tui.attachImage(msg.sessionId, msg.path);
      return failed ? r.fail(failed.code, failed.message) : r.reply({});
    },
    /** A transcript image a page omitted: the full payload from the transcript file, served through `/media` like fs.media. */
    "tui.transcriptMedia": async (msg, r) => {
      const found = await tui.transcriptMedia(msg.sessionId, msg.partId, msg.index, msg.cwd);
      if ("code" in found) return r.fail(found.code, found.message);
      const mime = found.mime;
      if (!isPromptImage(mime)) return r.fail("not_found", `image ${msg.partId}#${msg.index} is not a prompt image`);
      const sessionId = msg.sessionId;
      const partId = msg.partId;
      const index = msg.index;
      const cwd = msg.cwd;
      const size = Buffer.byteLength(found.base64, "base64");
      const ext = mime.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "img";
      const name = `${index}.${ext}`;
      const nonce = conn.nonceFor(`transcript\0${sessionId}\0${partId}\0${index}`);
      // Nonce metadata holds only the read-only source locator and creation time: no decoded image bytes or the
      // transcriptMedia result (which carries the full base64 payload) live in the nonce table or its read closure.
      // GET /media reads the exact payload on demand through the shared decoded LRU (which only caches decoded bytes
      // and never owns a nonce).
      const sourceLocator = found.locator;
      const locator: MediaLocator = sourceLocator
        ? { file: sourceLocator.file, cli: sourceLocator.cli, transcriptId: sourceLocator.transcriptId, cwd: sourceLocator.cwd, partId: sourceLocator.partId, index: sourceLocator.index }
        : { file: "", cli: "", transcriptId: sessionId, cwd: cwd ?? "", partId, index };
      const useLocatorRead = !!sourceLocator && typeof tui.transcriptMediaAt === "function";
      const cache = mediaDecodeCache ?? defaultMediaDecodeCache;
      const key = mediaLocatorKey(locator);
      const read: MediaRead = async (offset, length) => {
        try {
          const buf = await cache.load(key, async () => {
            const got = useLocatorRead ? await tui.transcriptMediaAt!(locator) : await tui.transcriptMedia(sessionId, partId, index, cwd);
            if (!got || "code" in got) throw new Error("not_found");
            return Buffer.from(got.base64, "base64");
          });
          return { data: buf.subarray(offset, offset + length).toString("base64"), size: buf.length, mtime: 0, mime };
        } catch {
          return undefined;
        }
      };
      media.set(nonce, {
        src: { kind: "bytes", read, mime, name, locator },
        ws: conn.ws,
        createdAt: Date.now(),
      });
      return r.reply({ url: `/media/${nonce}/${encodeURIComponent(name)}?v=0`, mime, size, mtime: 0 });
    },
    "tui.detach": async (msg, r) => {
      tui.detach(msg.sessionId, conn.ws);
      return r.reply({});
    },
    /** M3: a user title that wins over the Transcript's; the manager persists it with the record. */
    "tui.rename": async (msg, r) => {
      const failed = tui.rename(msg.sessionId, msg.name);
      return failed ? r.fail(failed.code, failed.message) : r.reply({});
    },
    /** M3: kill tmux + remove the record, settings and FIFO; never the Transcript (C5). The list refresh follows the
     *  broadcast (`sessions.changed` with `deleted`), which closes every tab of the session. */
    "tui.delete": async (msg, r) => {
      const failed = await tui.delete(msg.sessionId);
      return failed ? r.fail(failed.code, failed.message) : r.reply({});
    },
  };
  return {
    handlers,
    close() {
      tui.detachAll(conn.ws);
    },
  };
}
