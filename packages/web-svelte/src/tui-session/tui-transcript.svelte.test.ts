// @module-tag user-visible
import { createRawSnippet, flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Client } from "@/files/terminal-panel.types.ts";
import { act, settle } from "@/lib/test-root.svelte.ts";
import { timeline } from "@web/store.ts";
import { MAX_LOADED_TRANSCRIPT_PARTS_ENV } from "@web/transcript-window.ts";
import { COMPACTION_EXPANDED_MAX, isExpanded, setExpanded } from "../transcript/timeline.ts";
import { TOOL_CARD_EXPANDED_MAX, isToolCardExpanded, setToolCardExpanded } from "../transcript/tool-card.svelte.ts";
import VirtualTimeline from "../transcript/virtual-timeline.svelte";
import { TuiTranscript } from "./tui-transcript.svelte.ts";

// The TUI transcript store (GH-7 plan §2.6): request/reply pages from tui.transcript, the newest-page merge on
// transcript.changed, older pages prepended, prompt images collected, errors shown. No SDK subscription, no push.

const user = (id: string, text: string, images: string[] = []) => ({ type: "user_text" as const, id, text, images });
const assistant = (id: string, text: string) => ({ type: "assistant_text" as const, id, text, streaming: false });

const fake = (pages: Record<string, { parts: unknown[]; older?: string; title?: string; transcriptId?: string; branchKey?: string }>) => {
  const requests: { type: string; sessionId: string; before?: string }[] = [];
  const client = {
    request: vi.fn(async (m: { type: string; sessionId: string; before?: string }) => {
      requests.push(m);
      return pages[m.before ?? "newest"]!;
    }),
  } as unknown as Client;
  return { client, requests };
};

describe("TuiTranscript", () => {
  it("reads maxLoadedTranscriptParts from the env channel when the constructor option is absent", () => {
    vi.stubEnv(MAX_LOADED_TRANSCRIPT_PARTS_ENV, "250");
    try {
      expect(new TuiTranscript().maxLoadedTranscriptParts).toBe(250);
      expect(new TuiTranscript({ maxLoadedTranscriptParts: 120 }).maxLoadedTranscriptParts).toBe(120);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(new TuiTranscript().maxLoadedTranscriptParts).toBe(5000);
  });

  it("loads the newest page: parts, older and title", async () => {
    const pages = { newest: { parts: [user("u1", "hi"), assistant("a1", "hello")], older: "u1", title: "hi" } };
    const { client } = fake(pages);
    const store = new TuiTranscript();
    await store.load(client, "s1");
    expect(store.parts.map((p) => p.id)).toEqual(["u1", "a1"]);
    expect(store.older).toBe("u1");
    expect(store.title).toBe("hi");
    expect(store.view.order).toEqual(["u1", "a1"]);
    expect(store.loading).toBe(false);
  });

  it("merges a transcript.changed refetch that overlaps the held page, without dropping pages the user already has", async () => {
    const pages: Record<string, { parts: unknown[]; older?: string; transcriptId?: string }> = { newest: { parts: [user("u1", "one")], older: "u1", transcriptId: "A" } };
    const { client } = fake(pages);
    const store = new TuiTranscript();
    await store.load(client, "s1");
    expect(store.transcriptId).toBe("A");
    // The daemon now answers a newer page that still carries u1; the client keeps u1's position and its older marker.
    pages.newest = { parts: [user("u1", "one"), user("u3", "three"), assistant("a3", "ok")], older: "u1", transcriptId: "A" };
    await store.load(client, "s1", { merge: true });
    expect(store.parts.map((p) => p.id)).toEqual(["u1", "u3", "a3"]);
    expect(store.older).toBe("u1");
    // Re-emitted parts replace in place (same id, newer value).
    pages.newest = { parts: [{ ...user("u1", "one edited") }], older: "u1", transcriptId: "A" };
    await store.load(client, "s1", { merge: true });
    expect(store.parts[0]).toMatchObject({ id: "u1", text: "one edited" });
  });

  it("resets to the head when the file grew past the page limit (no non-contiguous append, paging recovers the middle)", async () => {
    const pages: Record<string, { parts: unknown[]; older?: string; transcriptId?: string }> = {
      newest: { parts: [user("p1", "1"), user("p2", "2")], older: "p1", transcriptId: "A" },
    };
    const { client } = fake(pages);
    const store = new TuiTranscript();
    await store.load(client, "s1");
    // > one page of new parts arrived: the newest page shares nothing with what the client holds.
    pages.newest = { parts: [user("p5", "5"), user("p6", "6")], older: "p5", transcriptId: "A" };
    await store.load(client, "s1", { merge: true });
    expect(store.parts.map((p) => p.id)).toEqual(["p5", "p6"]);
    expect(store.older).toBe("p5"); // paging before p5 reaches p1..p4, so the middle is not lost
  });

  it("switches to the new conversation when transcriptId changes (/clear), instead of merging old and new", async () => {
    const pages: Record<string, { parts: unknown[]; older?: string; title?: string; transcriptId?: string }> = {
      newest: { parts: [user("o1", "old question"), assistant("o2", "old answer")], older: "o1", title: "old question", transcriptId: "OLD" },
    };
    const { client } = fake(pages);
    const store = new TuiTranscript();
    await store.load(client, "s1");
    pages.newest = { parts: [user("n1", "new question")], title: "new question", transcriptId: "NEW" };
    await store.load(client, "s1", { merge: true });
    expect(store.parts.map((p) => p.id)).toEqual(["n1"]);
    expect(store.older).toBeUndefined();
    expect(store.title).toBe("new question");
    expect(store.transcriptId).toBe("NEW");
  });

  it("clears loadingOlder when a transcript.changed refetch supersedes an older-page request", async () => {
    const pages: Record<string, { parts: unknown[]; older?: string; transcriptId?: string }> = {
      newest: { parts: [user("u2", "two")], older: "u2", transcriptId: "A" },
    };
    const store = new TuiTranscript();
    const { client } = fake(pages);
    await store.load(client, "s1");
    let release: (v: unknown) => void = () => {};
    const oldRequest = (client as unknown as { request: (m: { before?: string }) => Promise<unknown> }).request;
    (client as unknown as { request: (m: { before?: string }) => Promise<unknown> }).request = (m) =>
      m.before ? new Promise((r) => (release = r)) : oldRequest(m);
    const paging = store.olderPage(client);
    expect(store.loadingOlder).toBe(true);
    pages.newest = { parts: [user("u2", "two")], older: "u2", transcriptId: "A" };
    await store.load(client, "s1", { merge: true });
    expect(store.loadingOlder).toBe(false);
    release({ parts: [], transcriptId: "A" });
    await paging;
    expect(store.loadingOlder).toBe(false);
  });

  it("prepends an older page and moves the marker; the start has no older", async () => {
    const pages: Record<string, { parts: unknown[]; older?: string }> = {
      newest: { parts: [user("u2", "two")], older: "u2" },
      u2: { parts: [user("u1", "one")] },
    };
    const { client, requests } = fake(pages);
    const store = new TuiTranscript();
    await store.load(client, "s1");
    await store.olderPage(client);
    expect(store.parts.map((p) => p.id)).toEqual(["u1", "u2"]);
    expect(store.older).toBeUndefined();
    expect(requests.map((r) => r.before)).toEqual([undefined, "u2"]);
    // Nothing more to ask for.
    await store.olderPage(client);
    expect(requests).toHaveLength(2);
  });

  it("a failed page sets the error and keeps the loaded parts; a session change resets", async () => {
    const { client } = fake({ newest: { parts: [user("u1", "one")] } });
    const store = new TuiTranscript();
    await store.load(client, "s1");
    (client as unknown as { request: () => Promise<unknown> }).request = vi.fn(async () => {
      throw new Error("disconnected");
    });
    await store.load(client, "s1");
    expect(store.error).toBe("disconnected");
    expect(store.parts).toHaveLength(1);
    await store.load(client, "s2").catch(() => {});
    expect(store.sessionId).toBe("s2");
    expect(store.parts).toEqual([]);
  });

  it("resets to the selected branch when branchKey changes (Pi /tree), instead of merging old branch parts", async () => {
    const pages: Record<string, { parts: unknown[]; older?: string; transcriptId?: string; branchKey?: string }> = {
      newest: {
        parts: [user("u1", "root"), assistant("a1", "root reply"), user("u2", "main question"), assistant("a2", "main reply")],
        older: "u1",
        transcriptId: "A",
      },
    };
    const { client } = fake(pages);
    const store = new TuiTranscript();
    await store.load(client, "s1");
    expect(store.parts.map((p) => p.id)).toEqual(["u1", "a1", "u2", "a2"]);

    // /tree moves the leaf to a branch sharing u1/a1: the old branch's u2/a2 must disappear.
    pages.newest = {
      parts: [user("u1", "root"), assistant("a1", "root reply"), user("uAlt", "alt question"), assistant("aAlt", "alt reply")],
      older: "u1",
      transcriptId: "A",
      branchKey: "leaf:aAlt",
    };
    await store.load(client, "s1", { merge: true });
    expect(store.parts.map((p) => p.id)).toEqual(["u1", "a1", "uAlt", "aAlt"]);
    expect(store.older).toBe("u1");

    // A same-branch refetch still merges normally.
    pages.newest = {
      parts: [user("u1", "root"), assistant("a1", "root reply"), user("uAlt", "alt question"), assistant("aAlt", "alt reply"), assistant("a3", "alt new")],
      older: "u1",
      transcriptId: "A",
      branchKey: "leaf:aAlt",
    };
    await store.load(client, "s1", { merge: true });
    expect(store.parts.map((p) => p.id)).toEqual(["u1", "a1", "uAlt", "aAlt", "a3"]);

    // Moving again to another leaf resets to that branch's parts.
    pages.newest = {
      parts: [user("u1", "root"), assistant("a1", "root reply"), user("u2", "main question"), assistant("a2", "main reply"), assistant("a4", "main later")],
      older: "u1",
      transcriptId: "A",
      branchKey: "leaf:a4",
    };
    await store.load(client, "s1", { merge: true });
    expect(store.parts.map((p) => p.id)).toEqual(["u1", "a1", "u2", "a2", "a4"]);

    // When a new entry invalidates the hint (branchKey disappears), the view returns to the file branch.
    pages.newest = {
      parts: [user("u1", "root"), assistant("a1", "root reply"), user("u2", "main question"), assistant("a2", "main reply"), assistant("a4", "main later"), user("u5", "new")],
      older: "u1",
      transcriptId: "A",
    };
    await store.load(client, "s1", { merge: true });
    expect(store.parts.map((p) => p.id)).toEqual(["u1", "a1", "u2", "a2", "a4", "u5"]);
  });

  it("preserves object references for unchanged same-id parts across a merge while replacing changed ones", async () => {
    const pages: Record<string, { parts: unknown[]; older?: string; transcriptId?: string }> = {
      newest: { parts: [user("u1", "one"), assistant("a1", "alpha")], older: "u1", transcriptId: "A" },
    };
    const { client } = fake(pages);
    const store = new TuiTranscript();
    await store.load(client, "s1");
    const heldU1 = store.parts[0];
    const heldA1 = store.parts[1];
    pages.newest = { parts: [user("u1", "one"), assistant("a1", "alpha edited"), user("u3", "three")], older: "u1", transcriptId: "A" };
    await store.load(client, "s1", { merge: true });
    expect(store.parts.map((p) => p.id)).toEqual(["u1", "a1", "u3"]);
    expect(store.parts[0]).toBe(heldU1);
    expect(store.parts[1]).not.toBe(heldA1);
    expect(store.parts[1]).toMatchObject({ id: "a1", text: "alpha edited" });
    expect(store.view.parts.get("u1")).toBe(heldU1);
  });

  it("evicts farthest old pages only past the configurable window, keeps parts and view index bounded, and reloads an evicted boundary with its cursor", async () => {
    const part = (id: string) => user(id, `text ${id}`);
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => part(`p${from + i}`));
    const pageRequests: { anchor?: string; after?: string; before?: string }[] = [];
    const pages: Record<string, { parts: unknown[]; older?: string; transcriptId?: string }> = {
      newest: { parts: range(201, 300), older: "p201" },
      p201: { parts: range(101, 200), older: "p101" },
      p101: { parts: range(1, 100) },
      anchor201: { parts: range(201, 300), transcriptId: "A" },
    };
    const client = {
      request: vi.fn(async (m: { type: string; before?: string; anchor?: string; after?: string }) => {
        if (m.type !== "tui.transcript") return { epoch: "e1", reset: true, prompts: [] };
        pageRequests.push({ ...(m.before !== undefined && { before: m.before }), ...(m.anchor !== undefined && { anchor: m.anchor }), ...(m.after !== undefined && { after: m.after }) });
        if (m.anchor) return pages.anchor201!;
        return pages[m.before ?? "newest"] ?? { parts: [], transcriptId: "A" };
      }),
    } as unknown as Client;
    const store = new TuiTranscript({ maxLoadedTranscriptParts: 250 });
    await store.load(client, "s1");
    await store.olderPage(client);
    // 200 loaded parts <= 250: nothing evicted and the older cursor still pages further back.
    expect(store.parts).toHaveLength(200);
    expect(store.older).toBe("p101");
    // The user is reading the oldest loaded page when one more page prepends: the farthest (newest) page is evicted.
    store.setViewportAnchor("p101");
    await store.olderPage(client);
    expect(store.parts.length).toBeLessThanOrEqual(250);
    expect(store.parts.map((p) => p.id)).toEqual([...range(1, 100), ...range(101, 200)].map((p) => p.id));
    expect(store.view.parts.size).toBe(store.parts.length);
    expect(store.view.parts.has("p201")).toBe(false);
    expect(store.newer).toBeTruthy();
    // Scrolling down past the evicted boundary reloads the newest page through its cursor, with no duplicate ids.
    store.setViewportAnchor("p200");
    await store.newerPage(client);
    expect(store.parts.length).toBeLessThanOrEqual(250);
    const ids = store.parts.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("p201");
    expect(store.view.parts.size).toBe(store.parts.length);
    expect(pageRequests.some((r) => r.anchor === "p201" || r.after !== undefined)).toBe(true);
  });

  it("keeps the default 5,000-part window bounded and synchronized with the view index", async () => {
    const part = (id: string) => user(id, id);
    const pages: Record<string, { parts: unknown[]; older?: string }> = {
      newest: { parts: Array.from({ length: 100 }, (_, i) => part(`p${5001 + i}`)), older: "p5001" },
    };
    // Requesting `before: pX` (X = a page's first part id) returns the 100 parts before pX; it is the page's older cursor.
    for (let n = 49; n >= 0; n--) {
      const from = n * 100 + 1;
      const to = from + 99;
      pages[`p${(n + 1) * 100 + 1}`] = {
        parts: Array.from({ length: 100 }, (_, i) => part(`p${from + i}`)),
        ...(n > 0 ? { older: `p${from}` } : {}),
      };
    }
    const client = {
      request: vi.fn(async (m: { type: string; before?: string }) => {
        if (m.type !== "tui.transcript") return { epoch: "e1", reset: true, prompts: [] };
        if (!m.before) return pages.newest!;
        return pages[m.before] ?? { parts: [] };
      }),
    } as unknown as Client;
    const store = new TuiTranscript();
    await store.load(client, "s1");
    for (let i = 0; i < 50 && store.older; i++) await store.olderPage(client);
    expect(store.parts.length).toBeLessThanOrEqual(5000);
    expect(store.parts.length).toBe(5000);
    expect(store.view.parts.size).toBe(5000);
    expect(new Set(store.parts.map((p) => p.id)).size).toBe(5000);
  });

  it("reuses the unchanged timeline item prefix across an append merge (lineage memo)", async () => {
    const pages: Record<string, { parts: unknown[]; older?: string; transcriptId?: string }> = {
      newest: { parts: [user("u1", "one"), assistant("a1", "reply")], older: "u1", transcriptId: "A" },
    };
    const { client } = fake(pages);
    const store = new TuiTranscript();
    await store.load(client, "s1");
    const before = timeline(store.view);
    pages.newest = { parts: [user("u1", "one"), assistant("a1", "reply"), user("u2", "two")], older: "u1", transcriptId: "A" };
    await store.load(client, "s1", { merge: true });
    const after = timeline(store.view);
    expect(after).toHaveLength(3);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).toMatchObject({ kind: "part", part: { id: "u2" } });
  });

  it("only ever requests tui.transcript (no session.subscribe, no event feed)", async () => {
    const { client, requests } = fake({ newest: { parts: [] } });
    const store = new TuiTranscript();
    await store.load(client, "s1");
    expect(requests.map((r) => r.type)).toEqual(["tui.transcript"]);
  });

  it("loads full-session prompt anchors and applies prefix deltas", async () => {
    const calls: { type?: string; known?: unknown }[] = [];
    let reply: Record<string, unknown> = {
      transcriptId: "A",
      epoch: "e1",
      reset: true,
      prompts: [
        { id: "u1", question: "one", answer: "a1", images: 0 },
        { id: "u2", question: "two", images: 0 },
      ],
    };
    const client = {
      request: vi.fn(async (m: { type?: string; known?: unknown }) => {
        calls.push(m);
        if (m.type === "tui.transcriptPrompts") return reply;
        return { parts: [user("u1", "one")], transcriptId: "A" };
      }),
    } as unknown as Client;
    const store = new TuiTranscript();
    await store.load(client, "s1");
    await store.loadPrompts(client, "s1");
    expect(store.prompts.map((p) => p.id)).toEqual(["u1", "u2"]);
    expect(calls.find((c) => c.type === "tui.transcriptPrompts")!.known).toBeUndefined();
    reply = {
      transcriptId: "A",
      epoch: "e1",
      updated: [{ id: "u2", question: "two", answer: "a2", images: 0 }],
      added: [{ id: "u3", question: "three", images: 0 }],
    };
    await store.loadPrompts(client, "s1");
    expect(store.prompts).toEqual([
      { id: "u1", question: "one", answer: "a1", images: 0 },
      { id: "u2", question: "two", answer: "a2", images: 0 },
      { id: "u3", question: "three", images: 0 },
    ]);
    expect(calls.filter((c) => c.type === "tui.transcriptPrompts")[1]!.known).toEqual({ transcriptId: "A", epoch: "e1", count: 2, lastId: "u2" });
  });

  it("loads an anchor page, pages forward to the latest tail, and ignores live ticks while detached", async () => {
    const calls: { type?: string; anchor?: string; after?: string; before?: string }[] = [];
    const pages: Record<string, unknown> = {
      newest: { parts: [user("u2", "two"), assistant("a2", "two answer")], older: "u2", transcriptId: "A" },
      anchor: { parts: [user("u0", "zero"), assistant("a0", "zero answer")], newer: "cur1", transcriptId: "A" },
      after: { parts: [user("u1", "one"), assistant("a1", "one answer")], transcriptId: "A" },
      latest: { parts: [user("u2", "two"), assistant("a2", "two answer")], transcriptId: "A" },
    };
    const client = {
      request: vi.fn(async (m: { type?: string; anchor?: string; after?: string; before?: string }) => {
        calls.push(m);
        if (m.type !== "tui.transcript") return { epoch: "e1", reset: true, prompts: [] };
        if (m.anchor) return pages.anchor;
        if (m.after) return pages.after;
        if (calls.filter((c) => c.type === "tui.transcript").length > 1) return pages.latest;
        return pages.newest;
      }),
    } as unknown as Client;
    const store = new TuiTranscript();
    await store.load(client, "s1");
    expect(store.parts.map((p) => p.id)).toEqual(["u2", "a2"]);
    expect(await store.loadAnchor(client, "u0")).toBe(true);
    expect(store.parts.map((p) => p.id)).toEqual(["u0", "a0"]);
    expect(store.newer).toBe("cur1");
    const atTail = calls.filter((c) => c.type === "tui.transcript").length;
    // A live tick while detached must not pull the timeline back to the newest page.
    await store.load(client, "s1", { merge: true });
    expect(calls.filter((c) => c.type === "tui.transcript")).toHaveLength(atTail);
    expect(store.parts.map((p) => p.id)).toEqual(["u0", "a0"]);
    await store.newerPage(client);
    expect(calls.at(-1)).toMatchObject({ type: "tui.transcript", after: "cur1" });
    expect(store.parts.map((p) => p.id)).toEqual(["u0", "a0", "u1", "a1"]);
    expect(store.newer).toBeUndefined();
    // At the tail again, a live refetch follows the newest page.
    await store.jumpLatest(client);
    expect(store.parts.map((p) => p.id)).toEqual(["u2", "a2"]);
    expect(store.newer).toBeUndefined();
    expect(calls.at(-1)).toMatchObject({ type: "tui.transcript" });
    expect(calls.at(-1)).not.toHaveProperty("anchor");
    expect(calls.at(-1)).not.toHaveProperty("after");
  });
});

describe("VirtualTimeline", () => {
  type Item = { id: string };
  const itemKey = (item: Item) => item.id;
  const renderItem = createRawSnippet((item: () => Item) => ({ render: () => `<div data-testid="row">${item().id}</div>` }));

  let app: Record<string, unknown> | undefined;
  let target: HTMLElement | undefined;
  afterEach(() => {
    if (app) unmount(app);
    app = undefined;
    target?.remove();
    target = undefined;
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  const mountTimeline = (props: Record<string, unknown>) => {
    target = document.body.appendChild(document.createElement("div"));
    app = mount(VirtualTimeline, {
      target,
      props: {
        items: Array.from({ length: 30 }, (_, i) => ({ id: `p${i + 1}` })),
        itemKey,
        renderItem,
        ...props,
      } as never,
    });
    flushSync();
    const log = target.querySelector<HTMLElement>('[role="log"]')!;
    Object.defineProperty(log, "clientHeight", { configurable: true, value: 200 });
    Object.defineProperty(log, "scrollHeight", { configurable: true, value: 2400 });
    return { el: target, log };
  };

  it("renders the visible window rows and reports the newest item as the viewport anchor while pinned", async () => {
    const anchor = vi.fn();
    const { el, log } = mountTimeline({ onViewportAnchor: anchor });
    await settle();
    expect(el.querySelectorAll('[data-testid="row"]').length).toBeGreaterThan(0);
    // Pinned initially: the newest item is the anchor.
    expect(anchor).toHaveBeenCalledWith("p30");
    log.scrollTop = 0;
    log.dispatchEvent(new Event("scroll"));
    await settle();
    expect(anchor).toHaveBeenCalledWith("p1");
  });

  it("reports reach-top and reach-bottom from scroll geometry and active marker by visible position", async () => {
    const reachTop = vi.fn();
    const reachBottom = vi.fn();
    const active = vi.fn();
    const { log } = mountTimeline({
      markerKeys: new Set(["p1", "p10", "p20"]),
      onReachTop: reachTop,
      onReachBottom: reachBottom,
      onActiveMarker: active,
    });
    await settle();
    expect(active).toHaveBeenCalledWith("p20");
    reachTop.mockClear();
    reachBottom.mockClear();
    active.mockClear();
    log.scrollTop = 0;
    log.dispatchEvent(new Event("scroll"));
    await settle();
    expect(reachTop).toHaveBeenCalled();
    expect(active).toHaveBeenCalledWith("p1");
    expect(reachBottom).not.toHaveBeenCalled();
    // Pinned bottom: within BOTTOM_THRESHOLD, the bottom request fires; active marker returns to the newest marker.
    log.scrollTop = 2400 - 200;
    log.dispatchEvent(new Event("scroll"));
    await settle();
    expect(reachBottom).toHaveBeenCalled();
    expect(active).toHaveBeenCalledWith("p20");
  });

  it("shows the sticky bar for the latest sticky item scrolled above the viewport", async () => {
    const { log } = mountTimeline({ sticky: (item: Item) => ({ label: item.id, content: item.id }) });
    await settle();
    log.scrollTop = 420;
    log.dispatchEvent(new Event("scroll"));
    await settle();
    const sticky = document.querySelector<HTMLElement>('[data-testid="sticky-message"]');
    expect(sticky).not.toBeNull();
    expect(sticky!.textContent).toContain("p6");
  });

  it("restores a saved unpinned anchor once and reports bottom-follow state changes", async () => {
    const states: { anchor?: string; pinned: boolean }[] = [];
    const { log } = mountTimeline({ restore: { key: "p10", pinned: false }, onScrollStateChange: (s: { anchor?: string; pinned: boolean }) => states.push(s) });
    await settle();
    expect(log.scrollTop).toBeGreaterThan(0);
    expect(states.at(-1)).toMatchObject({ anchor: "p10", pinned: false });
    log.scrollTop = 2200;
    log.dispatchEvent(new Event("scroll"));
    await settle();
    expect(states.at(-1)).toMatchObject({ pinned: true });
  });

  it("keeps the visible anchor in place when an oldest prefix is evicted", async () => {
    const props = $state({
      items: Array.from({ length: 30 }, (_, i) => ({ id: `p${i + 1}` })),
      itemKey,
      renderItem,
      onViewportAnchor: vi.fn(),
    });
    target = document.body.appendChild(document.createElement("div"));
    app = mount(VirtualTimeline, { target, props: props as never });
    flushSync();
    const log = target.querySelector<HTMLElement>('[role="log"]')!;
    Object.defineProperty(log, "clientHeight", { configurable: true, value: 200 });
    Object.defineProperty(log, "scrollHeight", { configurable: true, value: 2400 });
    await settle();
    log.scrollTop = 800;
    log.dispatchEvent(new Event("scroll"));
    await settle();
    expect(props.onViewportAnchor).toHaveBeenCalledWith("p10");
    // Oldest five items evicted while the user reads p10 at the viewport top: p10 moves from index 9 to 4,
    // so scrollTop follows its new start instead of jumping.
    props.items = props.items.slice(5);
    flushSync();
    await settle();
    expect(log.scrollTop).toBe(400);
  });
});

describe("bounded expanded transcript state", () => {
  it("bounds tool-card expanded ids as an LRU of about 5,000 entries", () => {
    expect(TOOL_CARD_EXPANDED_MAX).toBe(5000);
    const prefix = `tool-card-lru-${TOOL_CARD_EXPANDED_MAX}`;
    for (let i = 0; i < TOOL_CARD_EXPANDED_MAX; i++) setToolCardExpanded(`${prefix}-${i}`, true);
    expect(isToolCardExpanded(`${prefix}-0`)).toBe(true);
    setToolCardExpanded(`${prefix}-${TOOL_CARD_EXPANDED_MAX}`, true);
    expect(isToolCardExpanded(`${prefix}-0`)).toBe(true);
    expect(isToolCardExpanded(`${prefix}-1`)).toBe(false);
    expect(isToolCardExpanded(`${prefix}-${TOOL_CARD_EXPANDED_MAX}`)).toBe(true);
    setToolCardExpanded(`${prefix}-${TOOL_CARD_EXPANDED_MAX}`, false);
    expect(isToolCardExpanded(`${prefix}-${TOOL_CARD_EXPANDED_MAX}`)).toBe(false);
  });

  it("bounds opened compaction summary ids as an LRU of about 5,000 entries", () => {
    expect(COMPACTION_EXPANDED_MAX).toBe(5000);
    const prefix = `compaction-lru-${COMPACTION_EXPANDED_MAX}`;
    for (let i = 0; i < COMPACTION_EXPANDED_MAX; i++) setExpanded(`compaction:${prefix}-${i}`, true);
    expect(isExpanded(`compaction:${prefix}-0`)).toBe(true);
    setExpanded(`compaction:${prefix}-${COMPACTION_EXPANDED_MAX}`, true);
    expect(isExpanded(`compaction:${prefix}-0`)).toBe(true);
    expect(isExpanded(`compaction:${prefix}-1`)).toBe(false);
    setExpanded(`compaction:${prefix}-${COMPACTION_EXPANDED_MAX}`, false);
    expect(isExpanded(`compaction:${prefix}-${COMPACTION_EXPANDED_MAX}`)).toBe(false);
  });
});
