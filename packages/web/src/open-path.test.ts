// @module-tag user-visible
import { describe, expect, it, vi } from "vitest";
import type { FsOutsideResult } from "@agent-deck/protocol";
import type { Request } from "./client.ts";
import { ensureReadable } from "./open-path.ts";

const reply = (state: FsOutsideResult["state"], kind: FsOutsideResult["kind"] = "file", path = "/x/a.ts") => ({ path, kind, state });
const fail = (code: string) => Object.assign(new Error(code), { code });

describe("ensureReadable (GH-1112)", () => {
  it("inside the roots opens editable, a granted file read-only, without a confirm", async () => {
    const confirm = vi.fn(async () => true);
    expect(await ensureReadable("/x/a.ts", async () => reply("inside"), confirm)).toEqual({ path: "/x/a.ts", readOnly: false });
    expect(await ensureReadable("/x/a.ts", async () => reply("granted"), confirm)).toEqual({ path: "/x/a.ts", readOnly: true });
    expect(confirm).not.toHaveBeenCalled();
  });
  it("ask + Cancel opens nothing and sends no grant", async () => {
    const request = vi.fn(async (_m: Request) => reply("ask"));
    expect(await ensureReadable("/x/a.ts", request, async () => false)).toEqual({ cancelled: true });
    expect(request.mock.calls.map((c) => c[0])).toEqual([{ type: "fs.outside", path: "/x/a.ts" }]);
  });
  it("ask + Open read-only grants, then opens read-only", async () => {
    const request = vi.fn(async (m: Request) => ("grant" in m ? reply("granted") : reply("ask")));
    expect(await ensureReadable("/x/a.ts", request, async () => true)).toEqual({ path: "/x/a.ts", readOnly: true });
    expect(request.mock.calls[1]![0]).toEqual({ type: "fs.outside", path: "/x/a.ts", grant: true });
  });
  it("not_local is an error and never shows the confirm; a folder is an error without the path being opened", async () => {
    const confirm = vi.fn(async () => true);
    expect(await ensureReadable("/x/a.ts", async () => Promise.reject(fail("not_local")), confirm)).toMatchObject({ error: expect.stringContaining("daemon machine") });
    expect(await ensureReadable("/x", async () => reply("ask", "dir", "/x"), confirm)).toMatchObject({ error: expect.stringContaining("/x is a folder") });
    expect(await ensureReadable("/x", async () => reply("inside", "dir", "/x"), confirm)).toMatchObject({ error: expect.stringContaining("/x is a folder") });
    expect(confirm).not.toHaveBeenCalled();
  });
  it("missing and refused paths report the matching message with the request path", async () => {
    const confirm = vi.fn(async () => true);
    expect(await ensureReadable("/x/missing.ts", async () => Promise.reject(fail("not_found")), confirm)).toMatchObject({ error: expect.stringContaining("No such file: /x/missing.ts") });
    expect(await ensureReadable("/x/locked.ts", async () => Promise.reject(fail("path_not_allowed")), confirm)).toMatchObject({ error: expect.stringContaining("cannot be opened: /x/locked.ts") });
    expect(confirm).not.toHaveBeenCalled();
  });
});
