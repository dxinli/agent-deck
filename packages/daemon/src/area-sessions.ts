// Area: the single session list, session IDs, transcript search, project open/remove, file uploads and the hub's
// preview.read (FS uploads, HTML previews). TUI-only (ADR-0011): no SDK session requests exist.
// Per-connection state: the running transcript search; `close` stops it.
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { MAX_SEARCH_CHARS, MAX_UPLOAD_BYTES, MIN_SEARCH_CHARS, type SessionIdsResult } from "@agent-deck/protocol";
import type { SessionsTypes } from "./areas.ts";
import type { DaemonContext } from "./daemon-context.ts";
import type { Area, Connection, Handlers, Msg, Respond } from "./dispatch.ts";
import { searchTranscripts } from "./content-search.ts";
import { MEDIA_CHUNK, MEDIA_TTL_MS } from "./media.ts";
import { redact } from "./plugins.ts";
import { trim } from "./projects.ts";
import { SESSION_DIR, decodedBase64Bytes } from "./uploads.ts";

export type SessionsAreaContext = Pick<
  DaemonContext,
  "list" | "listVersions" | "sessionIds" | "projects" | "allowed" | "uploads" | "media" | "readArtifactPiece" | "transcripts" | "sessionCwd" | "cliFor" | "broadcast" | "tui"
>;

export function createSessionsArea(ctx: SessionsAreaContext, conn: Connection): Area<SessionsTypes> {
  const { list, listVersions, sessionIds, projects, allowed, uploads, media, readArtifactPiece, transcripts, sessionCwd, cliFor, broadcast, tui } = ctx;
  let searching: AbortController | undefined;

  const listSessions = async (msg: Msg<"session.list">, r: Respond) => {
    // `since` (even empty) = the page understands versions; the hub's own calls send none and get the plain list.
    return r.reply(typeof msg.since === "string" ? listVersions.encode(await list(), msg.since) : await list());
  };
  const idsOf = async (_msg: Msg<"session.ids">, r: Respond) => {
    return r.reply({ ids: await sessionIds() } satisfies SessionIdsResult);
  };
  const projectOpen = async (msg: Msg<"project.open">, r: Respond) => {
    const cwd = allowed(msg.cwd);
    if (!cwd || !statSync(cwd).isDirectory()) return r.fail("cwd_not_allowed", `not a directory inside the allowlisted roots: ${msg.cwd}`);
    const known = projects.has(cwd);
    try {
      projects.open(cwd);
    } catch (err) {
      return r.fail("fs_error", String(err));
    }
    // Other connected clients refresh their project list; only a Project that was not listed changes the repositories.
    broadcast({ type: "sessions.changed" }, { reposChanged: !known });
    return r.reply({ cwd });
  };
  const projectRemove = async (msg: Msg<"project.remove">, r: Respond) => {
    if (typeof msg.cwd !== "string" || !isAbsolute(msg.cwd)) return r.fail("bad_cwd", "cwd must be an absolute path");
    try {
      projects.remove(msg.cwd);
    } catch (err) {
      return r.fail("fs_error", String(err));
    }
    broadcast({ type: "sessions.changed" }, { reposChanged: true });
    return r.reply({});
  };
  const upload = async (msg: Msg<"fs.upload">, r: Respond) => {
    if (typeof msg.data !== "string" || typeof msg.name !== "string") return r.fail("bad_upload", "name and data (base64) required");
    let owner: string | undefined;
    if (msg.sessionId !== undefined) {
      if (typeof msg.sessionId !== "string" || !SESSION_DIR.test(msg.sessionId)) return r.fail("unknown_session", "no such session");
      if (!tui.sessionCwd(msg.sessionId)) return r.fail("unknown_session", "no such session");
      owner = msg.sessionId;
    } else if (msg.draft !== undefined) {
      owner = uploads.ownerOfDraft(msg.draft);
      if (!owner) return typeof msg.draft === "string" && uploads.draftClaimed(msg.draft) ? r.fail("draft_claimed", "draft already used; use a new draft or the sessionId") : r.fail("bad_upload", "draft must be 64 hex characters");
    } else return r.fail("bad_upload", "sessionId or draft required; reload the page");
    // Estimate the decoded size from the base64 length before allocating/decoding: an oversized upload fails fast.
    if (decodedBase64Bytes(msg.data) > MAX_UPLOAD_BYTES) return r.fail("too_large", `larger than ${MAX_UPLOAD_BYTES} bytes: ${msg.name}`);
    const buf = Buffer.from(msg.data, "base64");
    if (buf.length > MAX_UPLOAD_BYTES) return r.fail("too_large", `larger than ${MAX_UPLOAD_BYTES} bytes: ${msg.name}`);
    try {
      const path = await uploads.storeAsync(owner, msg.name, buf);
      return r.reply({ path });
    } catch (err) {
      return r.fail("fs_error", String(err));
    }
  };
  const search = async (msg: Msg<"sessions.search">, res: Respond) => {
    // One search per connection: a newer query (or an empty one, the palette closing) stops the running scan.
    searching?.abort();
    searching = undefined;
    if (typeof msg.query !== "string" || (msg.cwd !== undefined && typeof msg.cwd !== "string")) return res.fail("bad_query", "query must be a string");
    const query = msg.query.trim();
    if (query.length < MIN_SEARCH_CHARS) return res.reply({ scannedFiles: 0, scannedBytes: 0, ms: 0 });
    if (query.length > MAX_SEARCH_CHARS) return res.fail("bad_query", `query longer than ${MAX_SEARCH_CHARS} characters`);
    const cwd = msg.cwd === undefined ? undefined : allowed(msg.cwd);
    if (msg.cwd !== undefined && !cwd) return res.fail("cwd_not_allowed", `outside the allowlisted roots: ${msg.cwd}`);
    const ctl = (searching = new AbortController());
    // Only transcripts whose cwd is inside the roots (as session.list); newest first. Many transcripts share a cwd: allowed() once each.
    const ok = new Map<string, string | undefined>();
    const inside = (c: string) => (ok.has(c) ? ok.get(c) : (ok.set(c, allowed(c)), ok.get(c)));
    const files = (await transcripts())
      .filter((t) => t.cwd && inside(t.cwd) && (!cwd || trim(inside(t.cwd)!) === trim(cwd)))
      .sort((a, b) => b.lastModified - a.lastModified)
      .map((t) => ({ sessionId: t.sessionId, cwd: inside(t.cwd!)!, title: redact(t.summary), file: t.filePath ?? cliFor(t.cli).transcript.file(t.cwd!, t.sessionId) ?? "" }));
    const done = await searchTranscripts(files, query, (r) => conn.send({ type: "sessions.search.result", reqId: msg.reqId, ...r }), { signal: ctl.signal });
    if (searching === ctl) searching = undefined;
    // No query text in the log (it may hold a secret).
    console.log(`sessions.search: ${done.scannedFiles} files, ${Math.round(done.scannedBytes / 1e6)} MB, ${done.ms} ms, first result ${done.firstMs ?? "-"} ms${done.stopped ? `, stopped: ${done.stopped}` : ""}`);
    return res.reply(done);
  };
  const previewRead = async (msg: Msg<"preview.read">, r: Respond) => {
    if (!conn.fromHub) return r.fail("bad_request", "preview.read is for the hub only");
    const piece = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;
    if (typeof msg.nonce !== "string" || typeof msg.key !== "string" || msg.key.length > 1000 || !piece(msg.offset) || !piece(msg.length) || msg.length > MEDIA_CHUNK) return r.fail("bad_request", `nonce and key must be strings, offset and length integers, length at most ${MEDIA_CHUNK}`);
    const e = media.get(msg.nonce);
    if (!e || e.ws !== conn.ws || e.src.kind !== "page" || Date.now() - e.used >= MEDIA_TTL_MS) return r.fail("unknown_nonce", "no such preview");
    e.used = Date.now();
    const x = readArtifactPiece(e.src, msg.key, msg.offset, msg.length);
    return "code" in x ? r.fail(x.code, x.message) : r.reply(x);
  };

  const handlers: Handlers<SessionsTypes> = {
    "session.list": listSessions,
    "session.ids": idsOf,
    "sessions.search": search,
    "project.open": projectOpen,
    "project.remove": projectRemove,
    "fs.upload": upload,
    "preview.read": previewRead,
  };
  return {
    handlers,
    close() {
      searching?.abort();
    },
  };
}
