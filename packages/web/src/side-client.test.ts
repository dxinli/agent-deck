// @module-tag user-visible
import { LOCAL_SIDE } from "@agent-deck/protocol";
import { describe, expect, it, vi } from "vitest";
import type { connect } from "./client.ts";
import { withSide } from "./side-client.ts";

type Client = ReturnType<typeof connect>;
const fake = () => {
  const calls: unknown[] = [];
  const request = vi.fn(async (m: unknown) => (calls.push(m), {}));
  const onFsChanged = vi.fn(() => () => {});
  return { client: { request, onFsChanged } as unknown as Client, request, onFsChanged, calls };
};

describe("withSide", () => {
  it("keeps the Hub-local client identical and adds an explicit side to requests of a Side", async () => {
    const f = fake();
    expect(withSide(f.client, LOCAL_SIDE)).toBe(f.client);
    expect(withSide(f.client, undefined)).toBe(f.client);
    await withSide(f.client, LOCAL_SIDE).request({ type: "fs.read", path: "/p/a" });
    expect(f.calls[0]).toEqual({ type: "fs.read", path: "/p/a" });
    const ubuntu = withSide(f.client, "wsl:Ubuntu");
    expect(ubuntu).not.toBe(f.client);
    expect(withSide(f.client, "wsl:Ubuntu")).toBe(ubuntu);
    await ubuntu.request({ type: "fs.read", path: "/p/a" });
    expect(f.calls[1]).toEqual({ type: "fs.read", path: "/p/a", side: "wsl:Ubuntu" });
  });

  it("preserves a message's own side (cross-Side paste source) and named target; wraps another Side from the base client", async () => {
    const f = fake();
    const ubuntu = withSide(f.client, "wsl:Ubuntu");
    const debian = withSide(ubuntu, "wsl:Debian");
    expect(debian).not.toBe(ubuntu);
    await debian.request({ type: "fs.walk", path: "/p", side: "wsl:Ubuntu" });
    await debian.request({ type: "fs.walk", path: "/p" });
    expect(f.calls[0]).toMatchObject({ type: "fs.walk", path: "/p", side: "wsl:Ubuntu" });
    expect(f.calls[1]).toMatchObject({ type: "fs.walk", path: "/p", side: "wsl:Debian" });
  });

  it("delegates the other client methods to the current target method", () => {
    const f = fake();
    const ubuntu = withSide(f.client, "wsl:Ubuntu");
    const listener = () => {};
    ubuntu.onFsChanged(listener);
    expect(f.onFsChanged).toHaveBeenCalledWith(listener);
    const next = vi.fn(async () => ({}));
    (f.client as unknown as { request: typeof next }).request = next;
    void ubuntu.request({ type: "git.status", cwd: "/p" });
    expect(next).toHaveBeenCalledWith({ type: "git.status", cwd: "/p", side: "wsl:Ubuntu" });
  });
});
