// @module-tag user-visible
// @module-tag regression
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import WebSocket from "ws";
import { MAX_UPLOAD_BYTES, TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL } from "@agent-deck/protocol";
import { describe, expect, it, vi } from "vitest";
import { createDaemon } from "../src/server.ts";
import { configDir } from "../src/token.ts";
import { createUploads, decodedBase64Bytes, defaultUploadsDir } from "../src/uploads.ts";

const posix = process.platform !== "win32";
const tmp = () => mkdtempSync(join(tmpdir(), "uploads-test-"));
const ID_A = "3f2a1b4c-0000-4000-8000-000000000001";
const ID_B = "3f2a1b4c-0000-4000-8000-000000000002";
const T = "a".repeat(64);

describe("uploads", () => {
  it.skipIf(!posix)("creates the parent 0700 and each session folder 0700, files 0600", () => {
    const dir = join(tmp(), "parent");
    const up = createUploads({ dir });
    const folder = up.dirFor(ID_A);
    const file = up.store(ID_A, "a.txt", Buffer.from("x"));
    expect(up.parent).toBe(dir);
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    expect(lstatSync(folder).mode & 0o777).toBe(0o700);
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(!posix)("uses a parent of another user only as a fallback", () => {
    const dir = tmp();
    const up = createUploads({ dir, uid: process.getuid!() + 1 });
    expect(up.parent).not.toBe(dir);
    expect(createUploads({ dir, uid: process.getuid!() }).parent).toBe(dir);
  });

  it.skipIf(!posix)("tightens an existing parent and session folder to 0700", () => {
    const dir = join(tmp(), "p");
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    const up = createUploads({ dir });
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    mkdirSync(join(dir, ID_A), { mode: 0o755 });
    chmodSync(join(dir, ID_A), 0o755);
    up.dirFor(ID_A);
    expect(lstatSync(join(dir, ID_A)).mode & 0o777).toBe(0o700);
  });

  it("rejects a session id that is not a lowercase UUID", () => {
    const dir = join(tmp(), "p");
    const up = createUploads({ dir });
    for (const id of ["../x", ID_A.toUpperCase(), "", "..", `${ID_A}/..`]) expect(() => up.dirFor(id)).toThrow();
    expect(() => up.store("../x", "a", Buffer.alloc(0))).toThrow();
    expect(existsSync(join(dir, "..", "x"))).toBe(false);
  });

  it("decodedBase64Bytes matches the decoded length of valid base64 from its encoded length alone", () => {
    for (const n of [0, 1, 2, 3, 4, 5, 100]) {
      const buf = Buffer.alloc(n, n % 251);
      const b64 = buf.toString("base64");
      expect(decodedBase64Bytes(b64)).toBe(buf.length);
      expect(decodedBase64Bytes(b64.replace(/=+$/, ""))).toBe(buf.length);
    }
    expect(decodedBase64Bytes("")).toBe(0);
  });

  it("storeAsync writes with the same path and permission checks as store", async () => {
    const dir = join(tmp(), "p");
    const up = createUploads({ dir });
    const file = await up.storeAsync(ID_A, "../notes.txt", Buffer.from("hello"));
    expect(file).toMatch(new RegExp(`notes\.txt$`));
    expect(file.includes(`${ID_A}`)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("hello");
    await expect(up.storeAsync("../x", "a", Buffer.from("x"))).rejects.toThrow();
    if (posix) {
      expect(lstatSync(join(dir, ID_A)).mode & 0o777).toBe(0o700);
      expect(lstatSync(file).mode & 0o777).toBe(0o600);
      const target = join(tmp(), "target");
      mkdirSync(target);
      symlinkSync(target, join(dir, ID_B));
      await expect(up.storeAsync(ID_B, "a", Buffer.from("x"))).rejects.toThrow();
      expect(existsSync(join(target, "a"))).toBe(false);
    }
  });

  it("store keeps the name under u-XXXXXX in the session folder", () => {
    const dir = tmp();
    const up = createUploads({ dir });
    const sep = "[\\\\/]";
    const esc = (s: string) => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    const re = (n: string) => new RegExp(`${esc(dir)}${sep}${ID_A}${sep}u-[A-Za-z0-9]{6}${sep}${esc(n)}$`);
    expect(up.store(ID_A, "notes.txt", Buffer.from("hi"))).toMatch(re("notes.txt"));
    expect(up.store(ID_A, "../notes.txt", Buffer.from("hi"))).toMatch(re("notes.txt"));
    expect(up.store(ID_A, ".env", Buffer.from("hi"))).toMatch(re("env"));
    expect(readFileSync(up.store(ID_A, "c", Buffer.from("body")), "utf8")).toBe("body");
  });

  it("a draft token maps to one id until claimed; a claim is one-shot", () => {
    const up = createUploads({ dir: tmp() });
    const id = up.ownerOfDraft(T);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(up.ownerOfDraft(T)).toBe(id);
    expect(up.hasDraftId(id!)).toBe(true);
    expect(up.claim(T)).toBe(id);
    expect(up.claim(T)).toBeUndefined();
    expect(up.ownerOfDraft(T)).toBeUndefined();
    expect(up.draftClaimed(T)).toBe(true);
    for (const bad of ["x", "a".repeat(63), "A".repeat(64)]) {
      expect(up.ownerOfDraft(bad)).toBeUndefined();
      expect(up.claim(bad)).toBeUndefined();
    }
    expect(up.claim("b".repeat(64))).toBeUndefined();
  });

  it("a draft token expires after 24 h", () => {
    let now = 1_000_000;
    const up = createUploads({ dir: tmp(), now: () => now });
    const id = up.ownerOfDraft(T);
    now += 24 * 3600_000 + 1;
    expect(up.claim(T)).toBeUndefined();
    expect(up.ownerOfDraft(T)).not.toBe(id);
  });

  it("hasDraftId honours the expiry, so an abandoned draft folder can be swept", () => {
    let now = 1_000_000;
    const up = createUploads({ dir: tmp(), now: () => now });
    const id = up.ownerOfDraft(T)!;
    expect(up.hasDraftId(id)).toBe(true);
    now += 24 * 3600_000 + 1;
    expect(up.hasDraftId(id)).toBe(false);
  });

  it("caps the draft map by dropping the oldest", () => {
    let now = 1;
    const up = createUploads({ dir: tmp(), now: () => now++ });
    const first = up.ownerOfDraft("0".repeat(64));
    for (let i = 1; i <= 1000; i++) up.ownerOfDraft(i.toString(16).padStart(64, "0"));
    expect(up.hasDraftId(first!)).toBe(false);
  });

  it.skipIf(!posix)("refuses a symlinked parent or session folder", () => {
    const base = tmp();
    const target = join(base, "target");
    mkdirSync(target);
    const link = join(base, "link");
    symlinkSync(target, link);
    const up = createUploads({ dir: link });
    expect(up.parent).not.toBe(link);
    expect(lstatSync(up.parent).isSymbolicLink()).toBe(false);

    const dir = join(base, "parent");
    const ok = createUploads({ dir });
    symlinkSync(target, join(dir, ID_A));
    expect(() => ok.dirFor(ID_A)).toThrow();
    expect(() => ok.store(ID_A, "a", Buffer.from("x"))).toThrow();
    expect(existsSync(join(target, "a"))).toBe(false);
  });

  it("remove deletes only that session's folder", async () => {
    const base = tmp();
    const dir = join(base, "p");
    const up = createUploads({ dir });
    const a = up.store(ID_A, "a", Buffer.from("x"));
    const b = up.store(ID_B, "b", Buffer.from("x"));
    up.ownerOfDraft(T);
    await up.remove(ID_A);
    expect(existsSync(a)).toBe(false);
    expect(existsSync(join(dir, ID_A))).toBe(false);
    expect(existsSync(b)).toBe(true);
    await up.remove("../p");
    await up.remove("");
    expect(existsSync(b)).toBe(true);
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "k");
    if (posix) {
      const other = "3f2a1b4c-0000-4000-8000-000000000003";
      symlinkSync(outside, join(dir, other));
      await up.remove(other);
      expect(existsSync(join(dir, other))).toBe(false);
      expect(existsSync(join(outside, "keep"))).toBe(true);
    }
  });

  it("remove drops the draft entries of that id", async () => {
    const up = createUploads({ dir: tmp() });
    const id = up.ownerOfDraft(T)!;
    await up.remove(id);
    expect(up.hasDraftId(id)).toBe(false);
  });

  it("sweep removes old unknown folders only", async () => {
    const dir = join(tmp(), "p");
    const up = createUploads({ dir });
    const ids = ["1", "2", "3", "4"].map((n) => `3f2a1b4c-0000-4000-8000-00000000001${n}`);
    const age = (id: string, h: number) => {
      const t = new Date(Date.now() - h * 3600_000);
      const f = up.store(id, "f", Buffer.from("x"));
      for (const p of [f, join(f, ".."), join(f, "..", ".."), ]) utimesSync(p, t, t);
    };
    age(ids[0]!, 25); // known, old
    age(ids[1]!, 1); // unknown, young
    age(ids[2]!, 25); // unknown, old
    mkdirSync(join(dir, "foo"));
    const old = new Date(Date.now() - 48 * 3600_000);
    utimesSync(join(dir, "foo"), old, old);
    const removed = await up.sweep((id) => id === ids[0]);
    expect(removed).toEqual([ids[2]]);
    expect(existsSync(join(dir, ids[0]!))).toBe(true);
    expect(existsSync(join(dir, ids[1]!))).toBe(true);
    expect(existsSync(join(dir, ids[2]!))).toBe(false);
    expect(existsSync(join(dir, "foo"))).toBe(true);
  });

  it("sweep keeps a folder whose draft is live", async () => {
    const dir = join(tmp(), "p");
    const up = createUploads({ dir });
    const id = up.ownerOfDraft(T)!;
    const f = up.store(id, "f", Buffer.from("x"));
    const t = new Date(Date.now() - 48 * 3600_000);
    for (const p of [f, join(f, ".."), join(f, "..", "..")]) utimesSync(p, t, t);
    expect(await up.sweep((i) => up.hasDraftId(i))).toEqual([]);
  });
});

describe("fs.upload over the wire", () => {
  it("stores a legal upload asynchronously and rejects over 20 MiB from the base64 length without decoding it", async () => {
    const root = tmp();
    const uploadDir = join(root, "uploads");
    const token = "uploads-test-token-abcdefghijklmnop";
    const daemon = createDaemon({
      webRoot: root,
      roots: [root],
      token,
      uploadDir,
      uploadSweepMs: 0,
      privateDir: join(root, "private"),
      historyDir: join(root, "history"),
      claudeDir: join(root, "claude"),
      codexHome: join(root, "codex"),
      piAgentDir: join(root, "pi"),
    });
    await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
    const port = (daemon.address() as AddressInfo).port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { origin: `http://127.0.0.1:${port}` });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    const request = (msg: object) =>
      new Promise<any>((resolve) => {
        const reqId = Math.random().toString(36).slice(2);
        const on = (data: WebSocket.RawData) => {
          const m = JSON.parse(String(data)) as { reqId?: string; type?: string };
          if (m.reqId !== reqId || (m.type !== "reply" && m.type !== "error")) return;
          ws.off("message", on);
          resolve(m);
        };
        ws.on("message", on);
        ws.send(JSON.stringify({ ...msg, reqId }));
      });
    try {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
      const uploaded = await request({ type: "fs.upload", draft: "b".repeat(64), name: "shot.png", data: png.toString("base64") });
      expect(uploaded).toMatchObject({ type: "reply" });
      const file = uploaded.result.path as string;
      expect(readFileSync(file)).toEqual(png);
      expect(file.startsWith(uploadDir)).toBe(true);
      if (posix) expect(lstatSync(file).mode & 0o777).toBe(0o600);

      const huge = "A".repeat(Math.ceil(((MAX_UPLOAD_BYTES + 1) * 4) / 3));
      const calls: unknown[][] = [];
      const original = Buffer.from;
      const spy = vi.spyOn(Buffer, "from").mockImplementation(((...args: unknown[]) => {
        calls.push(args);
        return (original as (...a: unknown[]) => Buffer)(...args);
      }) as unknown as typeof Buffer.from);
      try {
        const rejected = await request({ type: "fs.upload", draft: "c".repeat(64), name: "huge.bin", data: huge });
        expect(rejected).toMatchObject({ type: "error", code: "too_large" });
        expect(calls.some((a) => a[1] === "base64")).toBe(false);
      } finally {
        spy.mockRestore();
      }
    } finally {
      ws.close();
      await daemon.stopAll();
      daemon.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("defaultUploadsDir", () => {
  it("is %LOCALAPPDATA%\\agent-deck\\uploads on Windows, else under the config dir", () => {
    expect(defaultUploadsDir({ LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local", APPDATA: "C:\\R" }, "win32")).toBe(win32.join("C:\\Users\\me\\AppData\\Local", "agent-deck", "uploads"));
    const env = { APPDATA: "C:\\R", XDG_CONFIG_HOME: undefined };
    expect(defaultUploadsDir(env, "win32", configDir(env, "win32", () => false))).toBe(join(configDir(env, "win32", () => false), "uploads"));
    expect(defaultUploadsDir({ XDG_CONFIG_HOME: "/x/cfg" }, "linux")).toBe(join("/x/cfg", "agent-deck", "uploads"));
  });
});
