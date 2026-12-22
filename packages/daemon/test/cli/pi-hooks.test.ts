// @module-tag contract
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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

describe("Pi hook extension source", () => {
  it("embeds the loopback URL and subscribes to the lifecycle events without touching Pi config", () => {
    const src = piHookExtensionSource({ sessionId: "11111111-1111-4111-8111-111111111111", token: "a".repeat(64), baseUrl: "http://127.0.0.1:4401/" });
    expect(src).toContain("http://127.0.0.1:4401/api/hooks/11111111-1111-4111-8111-111111111111/" + "a".repeat(64));
    for (const ev of ["session_start", "session_shutdown", "before_agent_start", "tool_call", "tool_execution_end", "agent_settled", "ui_prompt_start", "ui_prompt_end", "project_trust", "session_info_changed", "session_tree", "session_compact"]) {
      expect(src).toContain(`pi.on("${ev}"`);
    }
    expect(src).toContain("newLeafId");
    expect(src).toContain("oldLeafId");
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
      const factory = new Function(src.replace("export default function (pi)", "return function (pi)"))() as (pi: { on(name: string, fn: (ev: unknown, ctx: unknown) => unknown): void }) => void;
      factory({ on: (name, fn) => handlers.set(name, fn) });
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

    r = reducePiHook(s, parsePiHook({ type: "agent_settled", aborted: true })!, ctx);
    s = r.next;
    expect(s.live).toBe("idle");
    expect(s.activity).toBe("interrupted");
    expect(s.turn).toBeFalsy();

    // A session switch inside Pi is not an exit; quit is.
    expect(reducePiHook(s, parsePiHook({ type: "session_shutdown", reason: "new" })!, ctx).effect.exited).toBeUndefined();
    expect(reducePiHook(s, parsePiHook({ type: "session_shutdown", reason: "fork" })!, ctx).effect.exited).toBeUndefined();
    expect(reducePiHook(s, parsePiHook({ type: "session_shutdown", reason: "quit" })!, ctx).effect.exited).toBe(true);

    expect(expirePiCard(s)).toEqual({ next: s, effect: {}, changed: false });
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
      expect(r.changed).toBe(false);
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