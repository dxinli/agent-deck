// @module-tag user-visible
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants as fsConstants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createFifoSource, ensureFifo, fifoPath } from "../../src/tui-session/fifo.ts";
import { TuiRingBuffer } from "../../src/tui-session/ring-buffer.ts";

const posix = process.platform !== "win32";
const O_WRONLY_NONBLOCK = fsConstants.O_WRONLY | fsConstants.O_NONBLOCK;

describe("the FIFO poll reader (fake open/read/scheduler)", () => {
  const setup = (reads: () => number[]) => {
    const chunks: Buffer[] = [];
    const ends: string[] = [];
    const scheduled: { fn: () => void; ms: number }[] = [];
    const readsLeft = reads();
    const src = createFifoSource({
      path: "/state/tui/s.fifo",
      open: () => 7,
      read: (fd, buf) => {
        expect(fd).toBe(7);
        const n = readsLeft.shift() ?? -1;
        if (n >= 0) buf.write(`chunk${n}`, "utf8");
        return n;
      },
      schedule: (fn, ms) => ((scheduled.push({ fn, ms }), vi.fn()) as unknown as NodeJS.Timeout),
    });
    return { src, chunks, ends, scheduled };
  };

  it("reads until EAGAIN, then reschedules at the poll interval", () => {
    const { src, chunks, ends, scheduled } = setup(() => [4, -1]);
    src.start((c) => chunks.push(c), (w) => ends.push(w));
    expect(chunks).toEqual([Buffer.from("chun")]);
    expect(ends).toEqual([]);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]!.ms).toBe(5);
    scheduled[0]!.fn();
    // EAGAIN again: still polling, nothing appended.
    expect(chunks).toHaveLength(1);
    expect(ends).toEqual([]);
  });

  it("ends on writer-close (read 0 after bytes) and stops polling", () => {
    const { src, chunks, ends, scheduled } = setup(() => [2, 0]);
    src.start((c) => chunks.push(c), (w) => ends.push(w));
    expect(ends).toEqual(["eof"]);
    expect(scheduled).toHaveLength(0);
  });

  it("a 0 read before any byte is not the writer's close: it keeps polling (a fresh FIFO, no pipe-pane writer yet)", () => {
    const { src, chunks, ends, scheduled } = setup(() => [0, 0]);
    src.start((c) => chunks.push(c), (w) => ends.push(w));
    expect(ends).toEqual([]);
    expect(scheduled).toHaveLength(1);
  });

  it("a 0 read after bytes arrived is the writer's close", () => {
    const { src, ends } = setup(() => [3, 0]);
    src.start(() => {}, (w) => ends.push(w));
    expect(ends).toEqual(["eof"]);
  });

  it("stop closes the read fd", () => {
    const closed: number[] = [];
    const src = createFifoSource({ path: "/x", open: () => 11, read: () => -1, schedule: () => 1 as unknown as NodeJS.Timeout, close: (fd) => closed.push(fd) });
    src.start(() => {}, () => {});
    src.stop();
    expect(closed).toEqual([11]);
  });

  it("ends on a read failure and stops polling", () => {
    const readsLeft = [-1];
    const src = createFifoSource({
      path: "/state/tui/s.fifo",
      open: () => 7,
      read: () => {
        const e = new Error("EIO") as NodeJS.ErrnoException;
        e.code = "EIO";
        throw e;
      },
      schedule: (fn, ms) => ((vi.fn()), fn) as unknown as NodeJS.Timeout,
    });
    const ends: string[] = [];
    src.start(() => {}, (w) => ends.push(w));
    expect(ends).toEqual(["EIO"]);
  });

  it("fifoPath puts the FIFO under <stateDir>/tui, named by the session id", () => {
    expect(fifoPath("/state", "s1")).toBe(join("/state", "tui", "s1.fifo"));
  });

  const stream = (total: number, chunk = 64 * 1024) => {
    const source = Buffer.alloc(total);
    for (let i = 0; i < total; i++) source[i] = (i * 31 + 7) & 0xff;
    let offset = 0;
    const read = (_fd: number, buf: Buffer) => {
      if (offset >= source.length) return -1;
      const n = Math.min(chunk, source.length - offset);
      source.copy(buf, 0, offset, offset + n);
      offset += n;
      return n;
    };
    return { source, read };
  };

  it("drains a continuous FIFO in 1 MiB slices, yields through the injected scheduler and keeps every byte in order", () => {
    const total = 2 * 1024 * 1024 + 12345;
    const s = stream(total);
    const ring = new TuiRingBuffer(total + 1024);
    const chunks: Buffer[] = [];
    const ends: string[] = [];
    const pollTimers: { fn: () => void; ms: number }[] = [];
    const immediates: { fn: () => void; cancelled: boolean; ran: boolean }[] = [];
    const src = createFifoSource({
      path: "/state/tui/s.fifo",
      open: () => 7,
      close: () => {},
      read: s.read,
      now: () => 0,
      schedule: (fn, ms) => ((pollTimers.push({ fn, ms }), {}) as unknown as NodeJS.Timeout),
      immediate: (fn) => {
        const job = { fn, cancelled: false, ran: false };
        immediates.push(job);
        return job;
      },
      cancelImmediate: (h) => ((h as { cancelled: boolean }).cancelled = true),
    });
    src.start(
      (c) => {
        chunks.push(Buffer.from(c));
        ring.append(c);
      },
      (w) => ends.push(w),
    );
    expect(Buffer.concat(chunks).length).toBe(1024 * 1024);
    expect(pollTimers).toHaveLength(0);
    expect(immediates).toHaveLength(1);
    // Drive the yielded slices: each one is itself bounded; the last slice ends at EAGAIN and returns to the poll timer.
    for (let guard = 0; guard < 10 && immediates.some((j) => !j.ran && !j.cancelled); guard++) {
      const job = immediates.find((j) => !j.ran && !j.cancelled)!;
      job.ran = true;
      job.fn();
    }
    expect(Buffer.concat(chunks).equals(s.source)).toBe(true);
    expect(ring.snapshot().equals(s.source)).toBe(true);
    expect(ends).toEqual([]);
    expect(pollTimers).toHaveLength(1);
    expect(pollTimers[0]!.ms).toBe(5);
  });

  it("stops at the 8 ms time budget before the byte budget and resumes on the next slice", () => {
    let clock = 0;
    const s = stream(1024 * 1024);
    const chunks: Buffer[] = [];
    const immediates: (() => void)[] = [];
    const src = createFifoSource({
      path: "/state/tui/s.fifo",
      open: () => 7,
      close: () => {},
      now: () => clock,
      read: (fd, buf) => {
        clock += 5;
        return s.read(fd, buf);
      },
      schedule: () => ({}) as unknown as NodeJS.Timeout,
      immediate: (fn) => (immediates.push(fn), {}),
    });
    src.start((c) => chunks.push(Buffer.from(c)), () => {});
    // Two 64 KiB reads reach 10 ms elapsed: the first slice stops there instead of draining 1 MiB synchronously.
    expect(chunks).toHaveLength(2);
    expect(immediates).toHaveLength(1);
    immediates.shift()!();
    expect(chunks).toHaveLength(4);
    expect(immediates).toHaveLength(1);
  });

  it("stop cancels a yielded continuation and it reads nothing more if invoked late", () => {
    const s = stream(2 * 1024 * 1024);
    const chunks: number[] = [];
    const jobs: { fn: () => void; cancelled: boolean }[] = [];
    const src = createFifoSource({
      path: "/state/tui/s.fifo",
      open: () => 7,
      close: () => {},
      read: s.read,
      now: () => 0,
      schedule: () => ({}) as unknown as NodeJS.Timeout,
      immediate: (fn) => {
        const job = { fn, cancelled: false };
        jobs.push(job);
        return job;
      },
      cancelImmediate: (h) => ((h as { cancelled: boolean }).cancelled = true),
    });
    src.start((c) => chunks.push(c.length), () => {});
    expect(chunks.length).toBe(16);
    src.stop();
    expect(jobs[0]!.cancelled).toBe(true);
    jobs[0]!.fn();
    expect(chunks.length).toBe(16);
  });
});

describe("a real FIFO (POSIX)", () => {
  it.runIf(posix)("opens the read side non-blocking and delivers bytes a writer writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-fifo-"));
    try {
      const path = join(dir, "s.fifo");
      execFileSync("mkfifo", ["-m", "600", path]);
      const chunks: Buffer[] = [];
      const ends: string[] = [];
      // The read side opens without a writer (O_RDONLY|O_NONBLOCK never blocks; POSIX). The reader is not polling yet.
      const readFd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
      // The producer (pipe-pane) opens its write end next (blocks until a reader exists, so the reader is open already).
      const writeFd = openSync(path, O_WRONLY_NONBLOCK);
      const src = createFifoSource({ path, open: () => readFd });
      src.start((c) => chunks.push(c), (w) => ends.push(w));
      expect(ends).toEqual([]);
      // A writer writes; the poller sees it on the next poll.
      execFileSync("sh", ["-c", `printf 'hello-fifo' > ${path}`]);
      await new Promise((r) => setTimeout(r, 60)); // the poller's next poll
      expect(chunks).toEqual([Buffer.from("hello-fifo")]);
      // The producer closes: the reader ends on EOF.
      closeSync(writeFd);
      await new Promise((r) => setTimeout(r, 60));
      expect(ends).toEqual(["eof"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ensureFifo (reconcile and restart reuse a session's FIFO)", () => {
  it.runIf(posix)("creates it once, keeps an existing FIFO, and replaces a regular file with a FIFO", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-fifo-ensure-"));
    try {
      const path = join(dir, "s.fifo");
      await ensureFifo(path);
      expect(statSync(path).isFIFO()).toBe(true);
      // A second call over the same FIFO is not an error (makeFifo's EEXIST).
      await ensureFifo(path);
      expect(statSync(path).isFIFO()).toBe(true);
      // A regular file at the path (a stray copy) is not a usable pipe: replaced.
      const other = join(dir, "t.fifo");
      writeFileSync(other, "stray");
      await ensureFifo(other);
      expect(statSync(other).isFIFO()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
