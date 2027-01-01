// @module-tag user-visible
// @vitest-environment jsdom
import { EditorState } from "@codemirror/state";
import { LOCAL_SIDE } from "@agent-deck/protocol";
import { expect, it, vi } from "vitest";
import type { connect } from "./client.ts";
import { createEditorStore } from "./editor-store.ts";
import { editorKey } from "./pane-ref.ts";

type Client = ReturnType<typeof connect>;
type Msg = { type: string; side?: string; path?: string; content?: string; baseMtime?: number };

const K = (path: string, side = LOCAL_SIDE) => editorKey(side, path);

function setup(files: Record<string, string> = { "/p/a.ts": "a\nb\nc", "/p/b.ts": "bb", "/p/c.md": "# c", "/o/x.ts": "x" }, delay: Record<string, Promise<unknown>> = {}) {
  const request = vi.fn(async (m: Msg) => {
    if (m.type === "fs.read" || m.type === "machine.read") {
      await delay[m.path!];
      return { content: files[m.path!] ?? "", mtime: 1, ...(m.type === "machine.read" ? { writable: true } : {}) };
    }
    if (m.type === "fs.write" || m.type === "machine.write") return { mtime: 2 };
    if (m.type === "fs.create" || m.type === "machine.create") return { path: m.path };
    if (m.type === "fs.media") return { url: `/media/x/${m.path!.split("/").pop()}?v=1`, mime: "image/png", size: 3, mtime: 1 };
    return {};
  });
  const client = { request } as unknown as Client;
  return { store: createEditorStore(() => client), request };
}

it("open() makes a preview tab active; the next preview open replaces it in place", async () => {
  const { store } = setup();
  await store.open("/p/a.ts", { cwd: "/p" });
  expect(Object.keys(store.get().tabs)).toEqual([K("/p/a.ts")]);
  expect(store.get().activePath).toBe(K("/p/a.ts"));
  expect(store.get().tabs[K("/p/a.ts")]!.preview).toBe(true);
  await store.open("/p/b.ts", { cwd: "/p" });
  expect(Object.keys(store.get().tabs)).toEqual([K("/p/b.ts")]);
  await store.open("/p/c.md", { cwd: "/p", preview: false });
  await store.open("/p/a.ts", { cwd: "/p" });
  expect(Object.keys(store.get().tabs)).toEqual([K("/p/a.ts"), K("/p/c.md")]);
  expect(store.get().tabs[K("/p/c.md")]!.preview).toBeUndefined();
});

it("a late reply of an older preview open does not take the preview slot or the focus", async () => {
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  const { store } = setup(undefined, { "/p/a.ts": slow });
  const first = store.open("/p/a.ts", { cwd: "/p" });
  await store.open("/p/b.ts", { cwd: "/p" });
  release();
  await first;
  expect(store.get().activePath).toBe(K("/p/b.ts"));
  expect(Object.keys(store.get().tabs)).toEqual([K("/p/b.ts")]);
});

it("open with a line sets goto for that editor key; a markdown file opened at a line sets sourceOnly", async () => {
  const { store } = setup();
  await store.open("/p/a.ts", { cwd: "/p", line: 2 });
  expect(store.get().goto).toMatchObject({ path: K("/p/a.ts"), line: 2 });
  const key = store.get().goto!.key;
  await store.open("/p/a.ts", { cwd: "/p", line: 2 });
  expect(store.get().goto!.key).toBe(key + 1);
  await store.open("/p/c.md", { cwd: "/p", line: 1 });
  expect(store.get().sourceOnly).toBe(K("/p/c.md"));
  await store.open("/p/c.md", { cwd: "/p" });
  expect(store.get().sourceOnly).toBeUndefined();
  store.clearGoto();
  expect(store.get().goto).toBeUndefined();
});

it("a file outside cwd opened with outside: true is a tab with outside set; the preview scope includes it", async () => {
  const { store } = setup();
  await store.open("/o/x.ts", { cwd: "/p", outside: true });
  expect(store.get().tabs[K("/o/x.ts")]!.outside).toBe(true);
  await store.open("/p/a.ts", { cwd: "/p", outside: false });
  // The outside file held the one preview slot of the dialog's scope: the next preview replaces it.
  expect(Object.keys(store.get().tabs)).toEqual([K("/p/a.ts")]);
});

it("preview scope is isolated by Side even for the same absolute path and folder", async () => {
  const { store } = setup();
  await store.open("/p/a.ts", { cwd: "/p", side: "wsl:Ubuntu" });
  await store.open("/p/b.ts", { cwd: "/p", side: "local" });
  expect(Object.keys(store.get().tabs)).toEqual([K("/p/a.ts", "wsl:Ubuntu"), K("/p/b.ts")]);
});

it("park/takeParked returns the parked state only while its document equals the draft; close, move and delete drop it", async () => {
  const { store } = setup();
  await store.open("/p/a.ts", { cwd: "/p", preview: false });
  await store.open("/p/b.ts", { cwd: "/p", preview: false });
  const park = (p: string, doc: string) => store.park(K(p), EditorState.create({ doc }));
  park("/p/a.ts", "a\nb\nc");
  expect(store.takeParked(K("/p/a.ts"))?.doc.toString()).toBe("a\nb\nc");
  expect(store.takeParked(K("/p/a.ts"))).toBeUndefined();
  park("/p/a.ts", "stale");
  expect(store.takeParked(K("/p/a.ts"))).toBeUndefined();
  park("/p/a.ts", "a\nb\nc");
  store.moved(LOCAL_SIDE, "/p/a.ts", "/p/z.ts");
  expect(store.takeParked(K("/p/a.ts"))).toBeUndefined();
  expect(store.takeParked(K("/p/z.ts"))?.doc.toString()).toBe("a\nb\nc");
  park("/p/b.ts", "bb");
  store.close(K("/p/b.ts"));
  expect(store.takeParked(K("/p/b.ts"))).toBeUndefined();
  // A view that unmounts after its tab closed does not leave a state behind.
  park("/p/b.ts", "bb");
  expect(store.takeParked(K("/p/b.ts"))).toBeUndefined();
});

it("close() of a dirty tab asks; Cancel keeps it", async () => {
  const { store } = setup();
  await store.open("/p/a.ts", { cwd: "/p", preview: false });
  store.update(K("/p/a.ts"), (t) => ({ ...t, draft: "x" }));
  const confirmFn = vi.fn(() => false);
  vi.stubGlobal("confirm", confirmFn);
  store.close(K("/p/a.ts"));
  expect(confirmFn).toHaveBeenCalledWith("Discard unsaved changes to a.ts?");
  expect(store.get().tabs[K("/p/a.ts")]).toBeDefined();
  confirmFn.mockReturnValue(true);
  store.close(K("/p/a.ts"));
  expect(store.get().tabs[K("/p/a.ts")]).toBeUndefined();
  vi.unstubAllGlobals();
});

it("save writes the draft, clears dirty and bumps the git nudge", async () => {
  const { store, request } = setup();
  await store.open("/p/a.ts", { cwd: "/p", preview: false });
  store.update(K("/p/a.ts"), (t) => ({ ...t, draft: "new" }));
  const nudge = store.get().gitNudge;
  await store.save(K("/p/a.ts"));
  expect(request).toHaveBeenCalledWith({ type: "fs.write", path: "/p/a.ts", content: "new", baseMtime: 1 });
  expect(store.get().tabs[K("/p/a.ts")]!.disk).toBe("new");
  expect(store.get().gitNudge).toBe(nudge + 1);
});

it("discard drops tabs without asking, also dirty ones", async () => {
  const { store } = setup();
  const ask = vi.spyOn(globalThis, "confirm").mockReturnValue(false);
  await store.open("/p/a.ts", { cwd: "/p", preview: false });
  await store.open("/p/b.ts", { cwd: "/p", preview: false });
  store.update(K("/p/a.ts"), (t) => ({ ...t, draft: "x" }));
  store.discard([K("/p/a.ts"), K("/p/b.ts")]);
  expect(Object.keys(store.get().tabs)).toEqual([]);
  expect(ask).not.toHaveBeenCalled();
  ask.mockRestore();
});

it("a machine tab only uses machine.* and maps writable:false to readOnly", async () => {
  const request = vi.fn(async (m: Msg) => {
    if (m.type === "machine.read") return { content: "disk", mtime: 1, writable: false, readOnly: true };
    if (m.type === "machine.write") return { mtime: 2 };
    return {};
  });
  const store = createEditorStore(() => ({ request } as unknown as Client));
  await store.open("/etc/hosts", { cwd: "/", side: "wsl:Ubuntu", transport: "machine", preview: false });
  expect(request).toHaveBeenCalledWith({ type: "machine.read", side: "wsl:Ubuntu", path: "/etc/hosts" });
  expect(request.mock.calls.some(([m]) => m.type.startsWith("fs."))).toBe(false);
  expect(store.get().tabs[K("/etc/hosts", "wsl:Ubuntu")]).toMatchObject({ transport: "machine", readOnly: true, side: "wsl:Ubuntu" });
  await store.save(K("/etc/hosts", "wsl:Ubuntu"));
  expect(request.mock.calls.some(([m]) => m.type === "machine.write" || m.type === "fs.write")).toBe(false);
});

it("a writable machine tab saves with machine.write and baseMtime, without fs.* or a git nudge", async () => {
  const request = vi.fn(async (m: Msg) => {
    if (m.type === "machine.read") return { content: "disk", mtime: 4, writable: true };
    if (m.type === "machine.write") return { mtime: 9 };
    return {};
  });
  const store = createEditorStore(() => ({ request } as unknown as Client));
  await store.open("/p/a", { cwd: "/p", side: "ssh:box", transport: "machine", preview: false });
  const key = K("/p/a", "ssh:box");
  store.update(key, (t) => ({ ...t, draft: "mine" }));
  await store.save(key);
  expect(request).toHaveBeenCalledWith({ type: "machine.write", side: "ssh:box", path: "/p/a", content: "mine", baseMtime: 4 });
  expect(request.mock.calls.some(([m]) => m.type.startsWith("fs."))).toBe(false);
  expect(store.get().tabs[key]).toMatchObject({ disk: "mine", draft: "mine", transport: "machine" });
  expect(store.get().gitNudge).toBe(0);
});

it("machine tabs never request fs.media, even for an image path", async () => {
  const request = vi.fn(async (m: Msg) => {
    if (m.type === "machine.read") return { content: "not-an-image", mtime: 1, writable: true };
    return {};
  });
  const store = createEditorStore(() => ({ request } as unknown as Client));
  await store.open("/p/a.png", { cwd: "/p", transport: "machine", preview: false });
  expect(request).toHaveBeenCalledWith({ type: "machine.read", side: LOCAL_SIDE, path: "/p/a.png" });
  expect(request.mock.calls.some(([m]) => m.type === "fs.media")).toBe(false);
  expect(store.get().tabs[K("/p/a.png")]!.media).toBeUndefined();
});

it("opening an existing fs tab from Filesystem upgrades it with machine.read and keeps the draft", async () => {
  const request = vi.fn(async (m: Msg) => {
    if (m.type === "fs.read") return { content: "disk", mtime: 1 };
    if (m.type === "machine.read") return { content: "disk", mtime: 1, writable: true };
    if (m.type === "machine.write") return { mtime: 2 };
    return {};
  });
  const store = createEditorStore(() => ({ request } as unknown as Client));
  await store.open("/p/a", { cwd: "/p", preview: false });
  const key = K("/p/a");
  store.update(key, (t) => ({ ...t, draft: "mine" }));
  await store.open("/p/a", { cwd: "/", transport: "machine", preview: false });
  expect(store.get().tabs[key]).toMatchObject({ transport: "machine", draft: "mine" });
  request.mockClear();
  await store.save(key);
  expect(request).toHaveBeenCalledWith({ type: "machine.write", side: LOCAL_SIDE, path: "/p/a", content: "mine", baseMtime: 1 });
  expect(request.mock.calls.some(([m]) => m.type.startsWith("fs."))).toBe(false);
});

it("machine refresh downgrade keeps the path and draft and marks it read-only", async () => {
  const request = vi.fn(async (m: Msg) => {
    if (m.type === "machine.read") return { content: "disk", mtime: 1, writable: true };
    return {};
  });
  const store = createEditorStore(() => ({ request } as unknown as Client));
  const key = K("/p/a", "wsl:Ubuntu");
  await store.open("/p/a", { cwd: "/", side: "wsl:Ubuntu", transport: "machine", preview: false });
  store.update(key, (t) => ({ ...t, draft: "mine" }));
  request.mockImplementation(async () => {
    throw Object.assign(new Error("refused path"), { code: "path_not_allowed" });
  });
  await store.refresh(key);
  expect(store.get().tabs[key]).toMatchObject({ path: "/p/a", draft: "mine", readOnly: true, error: "refused path" });
});

it("moved and deleted only affect the named Side", async () => {
  const { store } = setup();
  await store.open("/p/src/a", { cwd: "/p", side: "local", preview: false });
  await store.open("/p/src/a", { cwd: "/p", side: "wsl:Ubuntu", preview: false });
  store.moved("local", "/p/src", "/p/lib");
  expect(store.get().tabs[K("/p/src/a", "wsl:Ubuntu")]).toBeDefined();
  expect(store.get().tabs[K("/p/lib/a", "local")]).toBeDefined();
  store.deleted("wsl:Ubuntu", "/p/src");
  expect(store.get().tabs[K("/p/src/a", "wsl:Ubuntu")]).toBeUndefined();
  expect(store.get().tabs[K("/p/lib/a", "local")]).toBeDefined();
});

it("same absolute path on two Sides has independent tabs and drafts", async () => {
  const { store, request } = setup({ "/p/a": "same file" });
  await store.open("/p/a", { cwd: "/p", side: "local", preview: false });
  await store.open("/p/a", { cwd: "/p", side: "wsl:Ubuntu", preview: false });
  expect(Object.keys(store.get().tabs)).toEqual([K("/p/a", "local"), K("/p/a", "wsl:Ubuntu")]);
  store.update(K("/p/a", "wsl:Ubuntu"), (t) => ({ ...t, draft: "other" }));
  expect(store.get().tabs[K("/p/a", "local")]!.draft).toBe("same file");
  expect(store.get().tabs[K("/p/a", "wsl:Ubuntu")]!.draft).toBe("other");
  expect(request.mock.calls.filter(([m]) => m.type === "fs.read")).toHaveLength(2);
});

it("fs requests of a Side tab carry the Side explicitly; Hub-local tabs stay unchanged", async () => {
  const { store, request } = setup();
  const key = K("/p/a.ts", "wsl:Ubuntu");
  await store.open("/p/a.ts", { cwd: "/p", side: "wsl:Ubuntu", preview: false });
  expect(request).toHaveBeenCalledWith({ type: "fs.read", path: "/p/a.ts", side: "wsl:Ubuntu" });
  store.update(key, (t) => ({ ...t, draft: "side draft" }));
  await store.save(key);
  expect(request).toHaveBeenCalledWith({ type: "fs.write", path: "/p/a.ts", content: "side draft", baseMtime: 1, side: "wsl:Ubuntu" });
  request.mockClear();
  await store.refresh(key);
  expect(request).toHaveBeenCalledWith({ type: "fs.read", path: "/p/a.ts", side: "wsl:Ubuntu" });
  request.mockClear();
  await store.open("/p/pic.png", { cwd: "/p", side: "wsl:Ubuntu", preview: false });
  expect(request).toHaveBeenCalledWith({ type: "fs.media", path: "/p/pic.png", side: "wsl:Ubuntu" });
});

it("a late slower refresh does not overwrite newer content or a newer error", { tags: ["regression"] }, async () => {
  const { store, request } = setup({ "/p/a.ts": "v0" });
  const key = K("/p/a.ts");
  await store.open("/p/a.ts", { cwd: "/p", preview: false });
  expect(store.get().tabs[key]!.disk).toBe("v0");
  type Pending = { resolve: (r: { content: string; mtime: number }) => void; reject: (e: unknown) => void };
  const pending: Pending[] = [];
  request.mockImplementation((m: Msg) =>
    m.type === "fs.read"
      ? new Promise((resolve, reject) => {
          pending.push({ resolve: resolve as Pending["resolve"], reject });
        })
      : Promise.resolve({}),
  );

  // Slow v1 after fast v2: v2 stays.
  const slow = store.refresh(key);
  const fast = store.refresh(key);
  expect(pending).toHaveLength(2);
  pending[1]!.resolve({ content: "v2", mtime: 2 });
  await fast;
  expect(store.get().tabs[key]!.disk).toBe("v2");
  pending[0]!.resolve({ content: "v1", mtime: 1 });
  await slow;
  expect(store.get().tabs[key]!.disk).toBe("v2");

  // Slow error after fast content: the newer content and no error stay.
  const slowErr = store.refresh(key);
  const fastOk = store.refresh(key);
  pending[3]!.resolve({ content: "v3", mtime: 3 });
  await fastOk;
  pending[2]!.reject(Object.assign(new Error("disk gone"), { code: "not_found" }));
  await slowErr;
  expect(store.get().tabs[key]!.disk).toBe("v3");
  expect(store.get().tabs[key]!.error).toBeUndefined();

  // Slow old content after a newer error/notice: the notice and its content stay.
  const slowContent = store.refresh(key);
  const fastErr = store.refresh(key);
  pending[5]!.reject(Object.assign(new Error("binary raw"), { code: "binary", size: 2048 }));
  await fastErr;
  expect(store.get().tabs[key]!.notice).toBeDefined();
  pending[4]!.resolve({ content: "stale", mtime: 4 });
  await slowContent;
  expect(store.get().tabs[key]!.disk).toBe("v3");
  expect(store.get().tabs[key]!.notice).toBeDefined();
});
