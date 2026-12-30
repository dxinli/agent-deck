// @module-tag user-visible
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyLaunch } from "./launch-queue.ts";
import { LAST_WORKSPACE_KEY, toolSourceOf } from "./tool-routes.ts";

afterEach(() => {
  history.replaceState(null, "", "/");
  localStorage.clear();
});

describe("launch queue (agent-deck open into the open app window)", () => {
  const loc = () => ({ origin: "http://127.0.0.1:4744", hash: "#old" });
  it("sets the hash of a same-origin launch URL: pairing token and session deep link", () => {
    const l = loc();
    expect(applyLaunch({ targetURL: "http://127.0.0.1:4744/#token=abc" }, l, "")).toBe(true);
    expect(l.hash).toBe("#token=abc");
    expect(applyLaunch({ targetURL: "http://127.0.0.1:4744/#sess-2" }, l, "")).toBe(true);
    expect(l.hash).toBe("#sess-2");
  });
  it("ignores the token this browser already holds (no reload of a paired window), applies another one", () => {
    const l = loc();
    expect(applyLaunch({ targetURL: "http://127.0.0.1:4744/#token=abc" }, l, "abc")).toBe(false);
    expect(l.hash).toBe("#old");
    expect(applyLaunch({ targetURL: "http://127.0.0.1:4744/#token=new" }, l, "abc")).toBe(true);
  });
  it("ignores another origin, no fragment, the same fragment and a missing URL", () => {
    const l = loc();
    for (const targetURL of ["http://evil.example/#x", "http://127.0.0.1:4744/", "http://127.0.0.1:4744/#old", undefined]) expect(applyLaunch({ targetURL }, l, "")).toBe(false);
    expect(l.hash).toBe("#old");
  });
});

describe("launch queue Tool view path (agent-deck open <file>)", () => {
  it("opens a same-origin Tool view path+query in place, records the workspace as its source and notifies the router once", () => {
    history.replaceState(null, "", "/#11111111-2222-3333-4444-555555555555");
    const seen: Event[] = [];
    const onPop = (e: Event) => void seen.push(e);
    addEventListener("popstate", onPop);
    try {
      const url = `${location.origin}/tools/filesystem?side=local&path=${encodeURIComponent("/home/u/a.ts")}`;
      expect(applyLaunch({ targetURL: url }, location, "")).toBe(true);
      expect.soft(location.pathname, "Tool view pathname").toBe("/tools/filesystem");
      expect.soft(location.search, "Tool view query").toBe("?side=local&path=%2Fhome%2Fu%2Fa.ts");
      expect.soft(seen, "popstate dispatched").toHaveLength(1);
      expect.soft(toolSourceOf(history.state), "workspace source for Back / Close").toBe("/#11111111-2222-3333-4444-555555555555");
      expect.soft(localStorage.getItem(LAST_WORKSPACE_KEY), "last workspace fallback updated").toBe("/#11111111-2222-3333-4444-555555555555");

      // Applying the same Tool view URL again is a no-op (no extra history entry or popstate).
      seen.length = 0;
      expect(applyLaunch({ targetURL: url }, location, "")).toBe(false);
      expect.soft(seen, "same URL dispatches nothing").toHaveLength(0);
    } finally {
      removeEventListener("popstate", onPop);
    }
  });

  it("ignores another origin, the workspace root without a fragment, and an unknown Tool view namespace is left to the router's fallback", () => {
    history.replaceState(null, "", "/#sess-1");
    const seen: Event[] = [];
    const onPop = (e: Event) => void seen.push(e);
    addEventListener("popstate", onPop);
    try {
      for (const targetURL of ["http://evil.example/tools/filesystem?side=local", "http://127.0.0.1:4744/", "http://127.0.0.1:4744/#sess-1"]) expect(applyLaunch({ targetURL }, location, "")).toBe(false);
      expect.soft(location.pathname, "pathname unchanged").toBe("/");
      expect.soft(location.hash, "hash unchanged").toBe("#sess-1");
      expect.soft(seen, "no popstate for ignored launches").toHaveLength(0);
    } finally {
      removeEventListener("popstate", onPop);
    }
  });

  it("navigating to another Tool view preserves the first workspace source for Back / Close", () => {
    history.replaceState(null, "", "/#sess-1");
    expect(applyLaunch({ targetURL: `${location.origin}/tools/databases` }, location, "")).toBe(true);
    const first = history.state;
    expect(applyLaunch({ targetURL: `${location.origin}/tools/filesystem?side=local` }, location, "")).toBe(true);
    expect.soft(location.pathname, "second Tool view").toBe("/tools/filesystem");
    expect.soft(toolSourceOf(history.state), "workspace source kept").toBe("/#sess-1");
    expect.soft(toolSourceOf(first), "first entry source").toBe("/#sess-1");
  });
});
