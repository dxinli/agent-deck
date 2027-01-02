// @module-tag contract
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MAX_UPLOAD_BYTES } from "@agent-deck/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  expirePiCard,
  initialPiHookState,
  installPiHookExtension,
  parsePiHook,
  piContextUsage,
  piContextUsageFromHook,
  piHookExtensionSource,
  reducePiHook,
  removePiHookExtension,
  sweepPiHookExtensions,
} from "../../src/cli/pi-hooks.ts";

const ctx = { now: 1000, newId: () => "id-1" };
const dirs: string[] = [];
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const quotePath = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
const SID = "11111111-1111-4111-8111-111111111111";

const inputCtx = () => {
  const notes: { message: string; type?: string }[] = [];
  const editor: string[] = [];
  return {
    notes,
    editor,
    ctx: {
      ui: {
        notify: (message: string, type?: string) => void notes.push({ message, type }),
        setEditorText: (text: string) => void editor.push(text),
      },
    },
  };
};

/** Loads one generated extension source as an ES module and captures its `input` handler (fake ExtensionAPI; no Pi). */
const loadExtension = async (o: { sessionId?: string; uploadDir?: string } = {}) => {
  const source = piHookExtensionSource({
    sessionId: o.sessionId ?? SID,
    token: "t",
    baseUrl: "http://127.0.0.1:4401",
    ...(o.uploadDir !== undefined && { uploadDir: o.uploadDir }),
  });
  const dir = tempDir("pi-ext-");
  const file = join(dir, "extension.mjs");
  writeFileSync(file, source);
  const mod = (await import(pathToFileURL(file).href)) as { default: (pi: { on: (ev: string, fn: unknown) => void }) => void };
  const handlers = new Map<string, (ev: unknown, ctx: unknown) => Promise<unknown>>();
  mod.default({ on: (ev, fn) => void handlers.set(ev, fn as never) });
  return { input: handlers.get("input")! };
};

describe("Pi hook extension source", () => {
  it("embeds the loopback URL and subscribes to the lifecycle events without touching Pi config", () => {
    const src = piHookExtensionSource({ sessionId: "11111111-1111-4111-8111-111111111111", token: "a".repeat(64), baseUrl: "http://127.0.0.1:4401/" });
    expect(src).toContain("http://127.0.0.1:4401/api/hooks/11111111-1111-4111-8111-111111111111/" + "a".repeat(64));
    for (const ev of ["session_start", "session_shutdown", "before_agent_start", "tool_call", "tool_execution_end", "agent_settled", "ui_prompt_start", "ui_prompt_end", "project_trust", "session_info_changed", "session_tree", "session_compact", "input"]) {
      expect(src).toContain(`pi.on("${ev}"`);
    }
    expect(src).toContain("newLeafId");
    expect(src).toContain("oldLeafId");
    expect(src).toContain("imageMarkers: true");
    expect(src).not.toContain("registerCommand");
    expect(src).not.toContain("registerTool");
  });

  it("reports context usage only at settled boundaries, never on an intermediate assistant message_end", () => {
    const src = piHookExtensionSource({ sessionId: "11111111-1111-4111-8111-111111111111", token: "a".repeat(64), baseUrl: "http://127.0.0.1:4401" });
    expect(src).not.toContain('pi.on("message_end"');
    expect(src).not.toContain('type: "context_usage"');
    for (const ev of ["session_start", "agent_settled", "session_compact", "session_shutdown"]) {
      const handler = new RegExp(`pi\\.on\\("${ev}"[\\s\\S]*?\\n  \\}\\);`);
      expect(src, ev).toMatch(handler);
      expect(src.match(handler)?.[0], ev).toContain("contextUsage");
    }
  });

  it("posts contextUsage on settled lifecycle events only when Pi invokes the generated extension", async () => {
    const sid = "11111111-1111-4111-8111-111111111111";
    const src = piHookExtensionSource({ sessionId: sid, token: "a".repeat(64), baseUrl: "http://127.0.0.1:4401" });
    const handlers = new Map<string, (ev: unknown, ctx: unknown) => unknown>();
    const posts: Record<string, unknown>[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
      if (typeof init?.body === "string") posts.push(JSON.parse(init.body) as Record<string, unknown>);
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      const file = join(tempDir("pi-ext-"), "extension.mjs");
      writeFileSync(file, src);
      const mod = (await import(pathToFileURL(file).href)) as { default: (pi: { on(name: string, fn: (ev: unknown, ctx: unknown) => unknown): void }) => void };
      mod.default({ on: (name, fn) => handlers.set(name, fn) });
      const extCtx = {
        sessionManager: { getSessionId: () => sid, getSessionFile: () => "/tmp/s.jsonl", getCwd: () => "/work", getBranch: () => [] },
        getContextUsage: () => ({ tokens: 40, contextWindow: 100, percent: 40 }),
      };
      expect(handlers.has("message_end")).toBe(false);
      for (const name of ["session_start", "agent_settled", "session_compact", "session_shutdown"]) {
        const handler = handlers.get(name);
        expect(handler, name).toBeTypeOf("function");
        await handler!({ reason: "startup", aborted: false }, extCtx);
      }
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(posts.map((p) => p.type).sort()).toEqual(["agent_settled", "session_compact", "session_shutdown", "session_start"]);
    for (const post of posts) {
      expect(post.contextUsage, String(post.type)).toMatchObject({ tokens: 40, contextWindow: 100 });
      expect(post.sessionId).toBe(sid);
    }
    expect(posts.some((p) => p.type === "context_usage")).toBe(false);
  });

  it("installs an extension scoped to this Session's uploads folder", () => {
    const hooksDir = tempDir("pi-hooks-scope-");
    const uploadDir = join(tempDir("pi-uploads-root-"), SID);
    const { settingsFile } = installPiHookExtension({ sessionId: SID, token: "t", baseUrl: "http://127.0.0.1:4401", hooksDir, uploadDir });
    expect(readFileSync(settingsFile, "utf8")).toContain(JSON.stringify(uploadDir));
  });

  it("installs, sweeps and removes extension files per session", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-hooks-"));
    try {
      const keep = "11111111-1111-4111-8111-111111111111";
      const drop = "22222222-2222-4222-8222-222222222222";
      const { settingsFile } = installPiHookExtension({ sessionId: keep, token: "t", baseUrl: "http://127.0.0.1:4401", hooksDir: dir });
      installPiHookExtension({ sessionId: drop, token: "t", baseUrl: "http://127.0.0.1:4401", hooksDir: dir });
      expect(existsSync(settingsFile)).toBe(true);
      expect(readdirSync(dir).filter((f) => f.startsWith("pi-")).length).toBe(2);
      sweepPiHookExtensions(dir, (id) => id === keep);
      expect(existsSync(join(dir, `pi-${drop}.ts`))).toBe(false);
      removePiHookExtension(dir, keep);
      expect(existsSync(join(dir, `pi-${keep}.ts`))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Pi per-session extension image attachment", () => {
  const uploaded = (o: { sessionId?: string; name?: string } = {}) => {
    const root = tempDir("pi-uploads-");
    const sessionId = o.sessionId ?? SID;
    const uploadDir = join(root, sessionId);
    const files = join(uploadDir, "u-AbCdEf");
    mkdirSync(files, { recursive: true });
    const file = join(files, o.name ?? "shot.png");
    writeFileSync(file, PNG);
    return { root, sessionId, uploadDir, file };
  };

  it("transforms this Session's uploaded image path into image content and removes the path from the prompt text", async () => {
    const u = uploaded({ name: "Screenshot 2026 'x'.png" });
    const ext = await loadExtension({ uploadDir: u.uploadDir });
    const { ctx: inputEventCtx, notes, editor } = inputCtx();
    const existing = { type: "image", data: "existing", mimeType: "image/jpeg" };
    const out = await ext.input({ type: "input", text: `look at ${quotePath(u.file)} please`, images: [existing], source: "interactive" }, inputEventCtx);
    expect(out).toEqual({
      action: "transform",
      text: "look at please",
      images: [existing, { type: "image", data: PNG.toString("base64"), mimeType: "image/png" }],
    });
    expect(notes).toEqual([]);
    expect(editor).toEqual([]);
    // An image-only prompt leaves empty text and still carries the image.
    const only = await ext.input({ type: "input", text: quotePath(u.file), source: "interactive" }, inputEventCtx);
    expect(only).toEqual({ action: "transform", text: "", images: [{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }] });
    // Ordinary apostrophes or a path typed right after text keep the prompt text and still attach the image.
    const apostrophe = await ext.input({ type: "input", text: `don't ${quotePath(u.file)} ok`, source: "interactive" }, inputEventCtx);
    expect(apostrophe).toMatchObject({ action: "transform", text: "don't ok" });
    const adjacent = await ext.input({ type: "input", text: `don't${quotePath(u.file)}`, source: "interactive" }, inputEventCtx);
    expect(adjacent).toMatchObject({ action: "transform", text: "don't", images: [{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }] });
  });

  it("transforms a [Image #N] marker through this Session's image map and leaves unknown markers as text", async () => {
    const u = uploaded();
    writeFileSync(join(u.uploadDir, ".pi-images.json"), JSON.stringify({ "1": u.file }));
    const ext = await loadExtension({ uploadDir: u.uploadDir });
    const { ctx: inputEventCtx, notes, editor } = inputCtx();
    const out = await ext.input({ type: "input", text: "look at [Image #1] please", source: "interactive" }, inputEventCtx);
    expect(out).toEqual({ action: "transform", text: "look at please", images: [{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }] });
    const only = await ext.input({ type: "input", text: "[Image #1]", source: "interactive" }, inputEventCtx);
    expect(only).toEqual({ action: "transform", text: "", images: [{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }] });
    const unknown = await ext.input({ type: "input", text: "literal [Image #9]", source: "interactive" }, inputEventCtx);
    expect(unknown).toEqual({ action: "continue" });
    expect(notes).toEqual([]);
    expect(editor).toEqual([]);
  });

  it("a marker whose mapped file is missing fails safely and restores the prompt", async () => {
    const u = uploaded();
    writeFileSync(join(u.uploadDir, ".pi-images.json"), JSON.stringify({ "2": u.file }));
    unlinkSync(u.file);
    const ext = await loadExtension({ uploadDir: u.uploadDir });
    const { ctx: inputEventCtx, notes, editor } = inputCtx();
    const text = "describe [Image #2]";
    expect(await ext.input({ type: "input", text, source: "interactive" }, inputEventCtx)).toEqual({ action: "handled" });
    expect(notes[0]).toMatchObject({ type: "error" });
    expect(notes[0]!.message).toMatch(/no longer available: shot\.png/);
    expect(editor).toEqual([text]);
  });

  it("leaves typed paths outside this Session's uploads, other Sessions and ordinary text as plain text", async () => {
    const u = uploaded();
    const outsideDir = tempDir("pi-outside-");
    const outside = join(outsideDir, "outside.png");
    writeFileSync(outside, PNG);
    const other = uploaded({ sessionId: "22222222-2222-4222-8222-222222222222" });
    const txt = join(u.uploadDir, "u-AbCdEf", "notes.txt");
    writeFileSync(txt, "hello");
    const ext = await loadExtension({ uploadDir: u.uploadDir });
    for (const text of [`see ${outside}`, `see ${quotePath(outside)}`, `see ${quotePath(other.file)}`, `see ${quotePath(txt)}`, "plain words", "see uploads/shot.png"]) {
      const { ctx: inputEventCtx, notes, editor } = inputCtx();
      expect(await ext.input({ type: "input", text, source: "interactive" }, inputEventCtx), text).toEqual({ action: "continue" });
      expect(notes, text).toEqual([]);
      expect(editor, text).toEqual([]);
    }
  });

  it("does not transform paths that came from an extension or rpc, or when no upload folder is configured", async () => {
    const u = uploaded();
    const ext = await loadExtension({ uploadDir: u.uploadDir });
    for (const source of ["extension", "rpc"] as const) {
      expect(await ext.input({ type: "input", text: quotePath(u.file), source }, inputCtx().ctx)).toEqual({ action: "continue" });
    }
    const plain = await loadExtension();
    expect(await plain.input({ type: "input", text: quotePath(u.file), source: "interactive" }, inputCtx().ctx)).toEqual({ action: "continue" });
  });

  it.each([
    ["missing", (file: string) => unlinkSync(file)],
    ["invalid bytes", (file: string) => writeFileSync(file, "not an image")],
    ["oversized", (file: string) => truncateSync(file, MAX_UPLOAD_BYTES + 1)],
  ])("revalidation failure (%s) handles the input without sending the path as text", async (_name, breakFile) => {
    const u = uploaded();
    breakFile(u.file);
    const ext = await loadExtension({ uploadDir: u.uploadDir });
    const { ctx: inputEventCtx, notes, editor } = inputCtx();
    const text = `describe ${quotePath(u.file)}`;
    const out = await ext.input({ type: "input", text, source: "interactive" }, inputEventCtx);
    expect(out).toEqual({ action: "handled" });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ type: "error" });
    expect(notes[0]!.message).toMatch(/image/i);
    expect(editor).toEqual([text]);
  });

  it("posts a compact image_attach_failed hook payload on revalidation failure without rewriting the prompt or leaking the upload path", async () => {
    const u = uploaded();
    unlinkSync(u.file);
    const posts: Record<string, unknown>[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
      if (typeof init?.body === "string") posts.push(JSON.parse(init.body) as Record<string, unknown>);
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      const ext = await loadExtension({ uploadDir: u.uploadDir });
      const { ctx: inputEventCtx, notes, editor } = inputCtx();
      const text = `describe ${quotePath(u.file)}`;
      expect(await ext.input({ type: "input", text, source: "interactive" }, inputEventCtx)).toEqual({ action: "handled" });
      await new Promise((r) => setTimeout(r, 0));
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject({ type: "image_attach_failed", sessionId: SID, message: expect.stringMatching(/no longer available: shot\.png/) });
      expect(JSON.stringify(posts[0])).not.toContain(u.uploadDir);
      expect(notes[0]?.type).toBe("error");
      expect(editor).toEqual([text]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("refuses a symlink or a symlinked folder escaping this Session's uploads without sending the path as text", async () => {
    const u = uploaded();
    const outsideDir = tempDir("pi-outside-link-");
    const outside = join(outsideDir, "outside.png");
    writeFileSync(outside, PNG);
    const linked = join(u.uploadDir, "u-AbCdEf", "linked.png");
    let made = false;
    try {
      symlinkSync(outside, linked);
      made = true;
    } catch {}
    if (made) {
      const ext = await loadExtension({ uploadDir: u.uploadDir });
      const { ctx: inputEventCtx, notes, editor } = inputCtx();
      const text = `describe ${quotePath(linked)}`;
      expect(await ext.input({ type: "input", text, source: "interactive" }, inputEventCtx)).toEqual({ action: "handled" });
      expect(notes[0]?.type).toBe("error");
      expect(editor).toEqual([text]);
    }
    const escapeDir = join(u.uploadDir, "u-Escape");
    try {
      symlinkSync(outsideDir, escapeDir);
      made = true;
    } catch {}
    if (made) {
      const escaped = join(escapeDir, "outside.png");
      const ext = await loadExtension({ uploadDir: u.uploadDir });
      const { ctx: inputEventCtx, notes, editor } = inputCtx();
      const text = `describe ${quotePath(escaped)}`;
      expect(await ext.input({ type: "input", text, source: "interactive" }, inputEventCtx)).toEqual({ action: "handled" });
      expect(notes[0]?.message).toMatch(/outside|image/i);
      expect(editor).toEqual([text]);
    }
  });
});

describe("parsePiHook", () => {
  it("normalizes lifecycle events and rejects unknown payloads", () => {
    expect(parsePiHook(null)).toBeUndefined();
    expect(parsePiHook({ type: "unknown" })).toBeUndefined();
    expect(parsePiHook({ type: "session_start", reason: "new", sessionId: "s1", sessionFile: "/a/b/s1.jsonl", cwd: "/p" })).toEqual({
      kind: "SessionStart",
      source: "new",
      sessionId: "s1",
      transcriptPath: "/a/b/s1.jsonl",
      cwd: "/p",
    });
    expect(parsePiHook({ type: "session_shutdown", reason: "quit" })).toEqual({ kind: "SessionEnd", reason: "quit" });
    expect(parsePiHook({ type: "before_agent_start", prompt: "hi" })).toEqual({ kind: "UserPromptSubmit" });
    expect(parsePiHook({ type: "tool_call", toolName: "bash", toolCallId: "c1", summary: "bash: echo hi" })).toEqual({
      kind: "PreToolUse",
      toolName: "bash",
      toolUseId: "c1",
      summary: "bash: echo hi",
    });
    expect(parsePiHook({ type: "tool_execution_end", toolName: "bash", toolCallId: "c1", isError: true, summary: "bash: false" })).toEqual({
      kind: "PostToolUseFailure",
      toolName: "bash",
      toolUseId: "c1",
      summary: "bash: false",
    });
    expect(parsePiHook({ type: "agent_settled", aborted: true })).toEqual({ kind: "Interrupt" });
    expect(parsePiHook({ type: "agent_settled", aborted: false })).toEqual({ kind: "Stop" });
    expect(parsePiHook({ type: "ui_prompt_start", kind: "confirm", title: "Spike confirm" })).toEqual({ kind: "UiPromptStart", summary: "Spike confirm" });
    expect(parsePiHook({ type: "ui_prompt_end", kind: "confirm", title: "Spike confirm" })).toEqual({ kind: "UiPromptEnd", summary: "Spike confirm" });
    expect(parsePiHook({ type: "project_trust", cwd: "/p" })).toEqual({ kind: "UiPromptStart", summary: "trust project", cwd: "/p" });
    expect(parsePiHook({ type: "session_info_changed", name: "x" })).toEqual({ kind: "TitleChanged" });
    expect(parsePiHook({ type: "session_before_compact" })).toEqual({ kind: "PreCompact" });
    expect(parsePiHook({ type: "session_compact" })).toEqual({ kind: "PostCompact" });
    expect(parsePiHook({ type: "context_usage", sessionId: "s1", tokens: 1, contextWindow: 2 })).toEqual({ kind: "ContextUsage" });
  });

  it("normalizes image_attach_failed payloads with a safe single-line message", () => {
    expect(parsePiHook({ type: "image_attach_failed", message: "Pi image attachment failed: image file is no longer available: shot.png", sessionId: "s1", cwd: "/p" })).toEqual({
      kind: "AttachFailed",
      message: "Pi image attachment failed: image file is no longer available: shot.png",
      sessionId: "s1",
      cwd: "/p",
    });
    expect(parsePiHook({ type: "image_attach_failed", message: "bad\r\nline\0x" })).toEqual({ kind: "AttachFailed", message: "bad line x" });
    expect(parsePiHook({ type: "image_attach_failed" })).toEqual({ kind: "AttachFailed", message: "Image attachment failed" });
    expect(parsePiHook({ type: "image_attach_failed", message: "x".repeat(400) })?.message).toHaveLength(300);
  });

  it("normalizes session_tree leaf movement and rejects malformed leaf ids", () => {
    expect(parsePiHook({ type: "session_tree", sessionId: "s1", sessionFile: "/a/b/s1.jsonl", cwd: "/p", newLeafId: "u2", oldLeafId: "a1" })).toEqual({
      kind: "SessionTree",
      sessionId: "s1",
      transcriptPath: "/a/b/s1.jsonl",
      cwd: "/p",
      newLeafId: "u2",
      oldLeafId: "a1",
    });
    expect(parsePiHook({ type: "session_tree", sessionId: "s1", newLeafId: null, oldLeafId: null })).toEqual({
      kind: "SessionTree",
      sessionId: "s1",
      newLeafId: null,
      oldLeafId: null,
    });
    expect(parsePiHook({ type: "session_tree", sessionId: "s1", newLeafId: "u2" })).toEqual({
      kind: "SessionTree",
      sessionId: "s1",
      newLeafId: "u2",
    });
    expect(parsePiHook({ type: "session_tree", sessionId: "s1" })).toBeUndefined();
    expect(parsePiHook({ type: "session_tree", sessionId: "s1", newLeafId: 42 })).toBeUndefined();
    expect(parsePiHook({ type: "session_tree", sessionId: "s1", newLeafId: "" })).toBeUndefined();
    expect(parsePiHook({ type: "session_tree", sessionId: "s1", newLeafId: "u2", oldLeafId: 7 })).toBeUndefined();
  });
});

describe("reducePiHook", () => {
  it("tracks project trust, turns, needs input, interrupts, session switches and exits", () => {
    let s = initialPiHookState();
    let r = reducePiHook(s, parsePiHook({ type: "project_trust", cwd: "/p" })!, ctx);
    s = r.next;
    expect(s.live).toBe("needs_input");
    expect(s.activity).toBe("trust project");

    r = reducePiHook(s, parsePiHook({ type: "session_start", reason: "startup", sessionId: "s1", sessionFile: "/sessions/x_s1.jsonl" })!, ctx);
    s = r.next;
    expect(s.live).toBe("idle");
    expect(r.effect.adopt).toEqual({ cliSessionId: "s1", transcriptPath: "/sessions/x_s1.jsonl" });

    r = reducePiHook(s, parsePiHook({ type: "before_agent_start", prompt: "hi" })!, ctx);
    s = r.next;
    expect(s.live).toBe("running");
    expect(s.turn).toBe(true);

    r = reducePiHook(s, parsePiHook({ type: "tool_call", toolName: "bash", summary: "bash: echo hi" })!, ctx);
    s = r.next;
    expect(s.activity).toBe("bash: echo hi");

    r = reducePiHook(s, parsePiHook({ type: "tool_execution_end", toolName: "bash", summary: "bash: echo hi", isError: false })!, ctx);
    s = r.next;
    expect(s.activity).toBe("bash: echo hi done");

    // An extension UI prompt during a turn: needs_input, then back to running when answered.
    r = reducePiHook(s, parsePiHook({ type: "ui_prompt_start", kind: "confirm", title: "Confirm?" })!, ctx);
    s = r.next;
    expect(s.live).toBe("needs_input");
    expect(s.card).toBeUndefined();
    r = reducePiHook(s, parsePiHook({ type: "ui_prompt_end", kind: "confirm", title: "Confirm?" })!, ctx);
    s = r.next;
    expect(s.live).toBe("running");
    expect(s.activity).toBe("running");

    // A manual /compact from idle shows compacting, then settles back to idle.
    const idle = initialPiHookState();
    r = reducePiHook(idle, parsePiHook({ type: "session_before_compact" })!, ctx);
    s = r.next;
    expect(s).toMatchObject({ live: "running", activity: "compacting" });
    expect(s.turn).toBeFalsy();
    r = reducePiHook(s, parsePiHook({ type: "session_compact" })!, ctx);
    s = r.next;
    expect(s).toMatchObject({ live: "idle", activity: "compacted" });
    expect(s.turn).toBeFalsy();

    s = reducePiHook(initialPiHookState(), parsePiHook({ type: "before_agent_start", prompt: "hi" })!, ctx).next;
    r = reducePiHook(s, parsePiHook({ type: "agent_settled", aborted: true })!, ctx);
    s = r.next;
    expect(s.live).toBe("idle");
    expect(s.activity).toBe("interrupted");
    expect(s.turn).toBeFalsy();

    // A session switch inside Pi is not an exit; quit is.
    expect(reducePiHook(s, parsePiHook({ type: "session_shutdown", reason: "new" })!, ctx).effect.exited).toBeUndefined();
    expect(reducePiHook(s, parsePiHook({ type: "session_shutdown", reason: "fork" })!, ctx).effect.exited).toBeUndefined();
    expect(reducePiHook(s, parsePiHook({ type: "session_shutdown", reason: "quit" })!, ctx).effect.exited).toBe(true);

    expect(expirePiCard(s)).toEqual({ next: s, effect: {} });
  });

  it("stores an image attachment failure and clears it on the next prompt or session start", () => {
    let s = initialPiHookState();
    let r = reducePiHook(s, parsePiHook({ type: "image_attach_failed", message: "Pi image attachment failed: not a valid image: shot.png" })!, ctx);
    s = r.next;
    expect(s.error).toBe("Pi image attachment failed: not a valid image: shot.png");
    r = reducePiHook(s, parsePiHook({ type: "session_start", reason: "startup", sessionId: "s1", cwd: "/p" })!, ctx);
    s = r.next;
    expect(s.error).toBeUndefined();
    expect(s.live).toBe("idle");
    r = reducePiHook(s, parsePiHook({ type: "image_attach_failed", message: "Pi image attachment failed: too large" })!, ctx);
    s = r.next;
    r = reducePiHook(s, parsePiHook({ type: "before_agent_start", prompt: "try again" })!, ctx);
    s = r.next;
    expect(s.error).toBeUndefined();
    expect(s.live).toBe("running");
  });

  it("treats context, title and session tree updates as transcript refreshes without changing state", () => {
    const s = initialPiHookState();
    for (const p of [
      { type: "context_usage", sessionId: "s1", tokens: 1, contextWindow: 10 },
      { type: "session_info_changed", name: "N" },
      { type: "session_tree", sessionId: "s1", newLeafId: "u2", oldLeafId: "a1" },
    ]) {
      const r = reducePiHook(s, parsePiHook(p)!, ctx);
      expect(r.next).toBe(s);
      expect(r.effect.transcriptChanged).toBe(true);
    }
  });
});

describe("piContextUsage", () => {
  it("normalizes tokens, window, percentage and breakdown", () => {
    const u = piContextUsage({ tokens: 18, contextWindow: 100000, percent: 0.018, breakdown: { inputTokens: 15, outputTokens: 3, cachedInputTokens: 0, reasoningTokens: 0 } });
    expect(u).toEqual({
      totalTokens: 18,
      maxTokens: 100000,
      percentage: 0,
      categories: [
        { name: "Used", tokens: 18, kind: "used" },
        { name: "Free", tokens: 99982, kind: "free" },
      ],
      breakdown: { inputTokens: 15, outputTokens: 3, cachedInputTokens: 0, reasoningTokens: 0 },
    });
    expect(piContextUsage({ tokens: 0, contextWindow: 100000 })).toBeUndefined();
    expect(piContextUsage({ tokens: 5, contextWindow: 0 })).toBeUndefined();
    // Only settled lifecycle events update the settled context map; an intermediate turn estimate is ignored.
    for (const type of ["session_start", "agent_settled", "session_compact", "session_shutdown"]) {
      expect(piContextUsageFromHook({ type, sessionId: "s1", contextUsage: { tokens: 5, contextWindow: 10 } }), type).toMatchObject({
        cliSessionId: "s1",
        usage: { totalTokens: 5, maxTokens: 10, percentage: 50 },
      });
    }
    expect(piContextUsageFromHook({ type: "context_usage", sessionId: "s1", tokens: 5, contextWindow: 10 })).toBeUndefined();
    expect(piContextUsageFromHook({ type: "session_start", sessionId: "s1", contextUsage: { tokens: 0, contextWindow: 10 } })).toBeUndefined();
    expect(piContextUsageFromHook({ type: "session_start", contextUsage: { tokens: 5, contextWindow: 10 } })).toBeUndefined();
  });
});