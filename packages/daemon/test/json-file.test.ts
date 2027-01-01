// @module-tag user-visible
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, rename as fsRename, rm, writeFile as fsWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createJsonFile, type JsonFileAsyncIO, type JsonFileOptions } from "../src/json-file.ts";

const make = (options: JsonFileOptions = {}) => {
  const file = join(mkdtempSync(join(tmpdir(), "json-file-")), "s.json");
  let parses = 0;
  const store = createJsonFile(file, (raw) => (parses++, (raw ?? {}) as Record<string, number>), "test", options);
  return { file, store, parses: () => parses };
};

describe("json-file", () => {

  it("reads the file again only when it changed; another daemon's save (rename, same size) is seen", () => {
    const { file, store, parses } = make();
    store.change((d) => (d.a = 1));
    const base = parses();
    expect(store.get()).toEqual({ a: 1 });
    expect(store.get()).toEqual({ a: 1 });
    expect(parses()).toBe(base);
    writeFileSync(`${file}.other`, JSON.stringify({ a: 2 }));
    renameSync(`${file}.other`, file);
    expect(store.get()).toEqual({ a: 2 });
    expect(parses()).toBe(base + 1);
  });

  it("an in-place rewrite is seen", () => {
    const { file, store } = make();
    store.change((d) => (d.a = 1));
    writeFileSync(file, "{}");
    expect(store.get()).toEqual({});
  });

  it("creates a missing parent directory on save", { tags: ["regression"] }, () => {
    const dir = join(mkdtempSync(join(tmpdir(), "json-file-")), "agent-deck");
    const file = join(dir, "s.json");
    const store = createJsonFile(file, (raw) => (raw ?? {}) as Record<string, number>, "test");
    store.change((d) => (d.a = 1));
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 1 });
    expect(readdirSync(dir)).toEqual(["s.json"]);
  });
});

describe("json-file coalesced async saves", () => {
  const gatedIO = (writes: Array<{ started: () => void; gate: Promise<void> }>): JsonFileAsyncIO => {
    let n = 0;
    return {
      mkdir: (path, options) => mkdir(path, options),
      rm: (path, options) => rm(path, options),
      rename: (from, to) => fsRename(from, to),
      writeFile: async (path, data, options) => {
        const entry = writes[n++];
        if (entry) {
          entry.started();
          await entry.gate;
        }
        await fsWriteFile(path, data, options);
      },
    };
  };

  it("schedule() coalesces changes into one async atomic write at the 100ms window end and flush() waits", async () => {
    const saves: string[] = [];
    const { file, store } = make({ onSave: (mode) => saves.push(mode) });
    vi.useFakeTimers();
    try {
      store.change((d) => (d.a = 0));
      expect(saves).toEqual(["sync"]);
      store.schedule((d) => (d.a = 1));
      store.schedule((d) => (d.a = 2));
      store.schedule((d) => (d.a = 3));
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 0 });
      await vi.advanceTimersByTimeAsync(99);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 0 });
      await vi.advanceTimersByTimeAsync(1);
      await store.flush();
      expect(saves).toEqual(["sync", "async"]);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 3 });
      expect(readdirSync(dirname(file)).filter((n) => n.includes(".tmp"))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushSync() writes pending scheduled changes immediately and leaves no timer behind", async () => {
    const saves: string[] = [];
    const { file, store } = make({ onSave: (mode) => saves.push(mode) });
    vi.useFakeTimers();
    try {
      store.schedule((d) => (d.a = 1));
      store.schedule((d) => (d.a = 2));
      expect(existsSync(file)).toBe(false);
      store.flushSync();
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 2 });
      expect(saves).toEqual(["sync"]);
      await vi.advanceTimersByTimeAsync(1_000);
      await store.flush();
      expect(saves).toEqual(["sync"]);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a slow async write never renames its old snapshot over a newer sync write", async () => {
    let started!: () => void;
    const writeStarted = new Promise<void>((r) => (started = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const saves: string[] = [];
    const io = gatedIO([{ started: () => started(), gate }]);
    const { file, store } = make({ flushMs: 5, io, onSave: (mode) => saves.push(mode) });
    store.change((d) => (d.a = 0));
    store.schedule((d) => (d.a = 1));
    await writeStarted; // the first async write is mid-flight with the older snapshot
    store.change((d) => (d.a = 2)); // a sync structural save lands with the newer snapshot
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 2 });
    release();
    await store.flush();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 2 });
    expect(saves).toEqual(["sync", "sync"]);
    expect(readdirSync(dirname(file)).filter((n) => n.includes(".tmp"))).toEqual([]);
  });

  it("serializes scheduled writes so the final file is always the latest snapshot", async () => {
    let firstStarted!: () => void;
    const firstStart = new Promise<void>((r) => (firstStarted = r));
    let firstRelease!: () => void;
    const firstGate = new Promise<void>((r) => (firstRelease = r));
    let secondStarted!: () => void;
    const secondStart = new Promise<void>((r) => (secondStarted = r));
    let secondRelease!: () => void;
    const secondGate = new Promise<void>((r) => (secondRelease = r));
    const saves: string[] = [];
    const io = gatedIO([
      { started: () => firstStarted(), gate: firstGate },
      { started: () => secondStarted(), gate: secondGate },
    ]);
    const { file, store } = make({ flushMs: 5, io, onSave: (mode) => saves.push(mode) });
    store.schedule((d) => (d.a = 1));
    await firstStart;
    store.schedule((d) => (d.a = 2));
    firstRelease();
    await secondStart;
    secondRelease();
    await store.flush();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 2 });
    expect(saves).toEqual(["async", "async"]);
    expect(readdirSync(dirname(file)).filter((n) => n.includes(".tmp"))).toEqual([]);
  });
});

describe("json-file stale rename recovery", () => {
  it("restores the latest snapshot if an async rename lands after a newer sync save", async () => {
    let renameStarted!: () => void;
    const started = new Promise<void>((r) => (renameStarted = r));
    let releaseRename!: () => void;
    const renameGate = new Promise<void>((r) => (releaseRename = r));
    const saves: string[] = [];
    const io: JsonFileAsyncIO = {
      mkdir: (path, options) => mkdir(path, options),
      rm: (path, options) => rm(path, options),
      writeFile: (path, data, options) => fsWriteFile(path, data, options),
      rename: async (from, to) => {
        renameStarted();
        await renameGate;
        await fsRename(from, to);
      },
    };
    const { file, store } = make({ flushMs: 5, io, onSave: (mode) => saves.push(mode) });
    store.change((d) => (d.a = 0));
    store.schedule((d) => (d.a = 1));
    await started; // the old snapshot finished writing its tmp file and is waiting to rename it
    store.change((d) => (d.a = 2)); // a newer structural sync save lands with the latest snapshot
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 2 });
    releaseRename();
    await store.flush();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 2 });
    expect(readdirSync(dirname(file)).filter((n) => n.includes(".tmp"))).toEqual([]);
  });
});
