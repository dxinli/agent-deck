// Build step: writes .br next to every compressible file in dist/, served by packages/daemon/src/static.ts (gzip for a client without br is made there on request, so the package ships .br only).
// The compression cache (outside dist, which Vite empties) keys results by content hash + quality, so an unchanged chunk
// is copied from the cache; misses run on worker threads (sync brotli per core) instead of the 4-thread libuv pool.
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";
import type { Plugin } from "vite";

const brotli = promisify(brotliCompress);

/** Keep in step with COMPRESSIBLE in packages/daemon/src/static.ts. woff2 and png are already compressed. */
const COMPRESSIBLE = new Set([".js", ".css", ".html", ".svg", ".json", ".webmanifest", ".txt", ".wasm"]);
const MIN_BYTES = 1024;
/** A variant must be at least 10% smaller than the original, else the client gets the plain file. */
const MAX_RATIO = 0.9;
/** Cache bounds (one entry per content hash and quality; a few builds' worth of chunks). */
const CACHE_MAX = 2048;
const CACHE_KEEP = 1536;

async function* walk(dir: string): AsyncGenerator<string> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

export type PrecompressResult = { files: number; originalBytes: number; brBytes: number };
export type PrecompressOptions = {
  brotliQuality?: number;
  /** Parallel jobs on the libuv pool (default 4). Ignored when a `workerFile` pool runs; tests lower it. */
  concurrency?: number;
  /** Reuse `.br` results by content hash across builds. Must live outside dist (Vite empties dist). */
  cacheDir?: string;
  /** Worker-thread script (precompress-worker.mjs): compresses misses on all cores when `cacheDir` is set. */
  workerFile?: string;
  /** Worker threads (default: min(availableParallelism(), 16) when a `workerFile` is given). */
  workers?: number;
};

async function listCompressible(dir: string): Promise<string[]> {
  const files: string[] = [];
  for await (const f of walk(dir)) if (COMPRESSIBLE.has(extname(f)) && (await stat(f)).size >= MIN_BYTES) files.push(f);
  return files;
}

type Job = { file: string; out: string; cacheBr: string; cacheSkip: string; size: number };

/** Drops the oldest cache entries once the cache outgrows CACHE_MAX. */
async function pruneCache(cacheDir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(cacheDir);
  } catch {
    return;
  }
  if (names.length <= CACHE_MAX) return;
  const entries = await Promise.all(
    names.map(async (name) => {
      const path = join(cacheDir, name);
      try {
        return { path, at: (await stat(path)).mtimeMs };
      } catch {
        return undefined;
      }
    }),
  );
  const live = entries.filter((e): e is { path: string; at: number } => e !== undefined).sort((a, b) => a.at - b.at);
  await Promise.all(live.slice(0, live.length - CACHE_KEEP).map((e) => unlink(e.path).catch(() => {})));
}

/** Cached path: copy hits from `cacheDir`, compress misses (worker threads when available), record them in the cache. */
async function compressCached(files: string[], quality: number, opts: PrecompressOptions & { cacheDir: string }): Promise<PrecompressResult> {
  const cacheDir = opts.cacheDir;
  await mkdir(cacheDir, { recursive: true });
  const cached = new Set(await readdir(cacheDir));
  const result: PrecompressResult = { files: 0, originalBytes: 0, brBytes: 0 };
  const jobs: Job[] = [];
  const copies: Promise<void>[] = [];
  for (const file of files) {
    const data = await readFile(file);
    result.files++;
    result.originalBytes += data.length;
    const key = `${createHash("sha256").update(data).digest("hex")}-q${quality}`;
    const brName = `${key}.br`;
    const skipName = `${key}.skip`;
    if (cached.has(brName)) {
      const cacheBr = join(cacheDir, brName);
      result.brBytes += (await stat(cacheBr)).size;
      copies.push(copyFile(cacheBr, file + ".br"));
    } else if (!cached.has(skipName)) {
      jobs.push({ file, out: file + ".br", cacheBr: join(cacheDir, brName), cacheSkip: join(cacheDir, skipName), size: data.length });
    }
  }
  await Promise.all(copies);
  if (jobs.length) {
    const workers = Math.min(opts.workers ?? (opts.workerFile ? Math.min(availableParallelism(), 16) : 1), jobs.length);
    if (workers > 1 && opts.workerFile) {
      // Longest files first, dealt round-robin: brotli quality 11 cost grows with the input size.
      jobs.sort((a, b) => b.size - a.size);
      const slices: Job[][] = Array.from({ length: workers }, () => []);
      jobs.forEach((job, i) => slices[i % workers]!.push(job));
      const { Worker } = await import("node:worker_threads");
      const parts = await Promise.all(
        slices.map(
          (slice) =>
            new Promise<number>((resolve, reject) => {
              const w = new Worker(opts.workerFile!, { workerData: { quality, maxRatio: MAX_RATIO, jobs: slice } });
              w.once("message", (r: { brBytes: number }) => resolve(r.brBytes));
              w.once("error", reject);
              w.once("exit", (code) => {
                if (code !== 0) reject(new Error(`precompress worker exited with code ${code}`));
              });
            }),
        ),
      );
      for (const n of parts) result.brBytes += n;
    } else {
      // One job or no worker script: compress here, still recording the cache.
      for (const job of jobs) {
        const data = await readFile(job.file);
        const br = await brotli(data, { params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_SIZE_HINT]: data.length } });
        if (br.length <= data.length * MAX_RATIO) {
          await writeFile(job.out, br);
          await writeFile(job.cacheBr, br);
          result.brBytes += br.length;
        } else await writeFile(job.cacheSkip, "");
      }
    }
  }
  await pruneCache(cacheDir);
  return result;
}

export async function precompressDir(dir: string, opts: PrecompressOptions = {}): Promise<PrecompressResult> {
  const quality = opts.brotliQuality ?? 11;
  const files = await listCompressible(dir);
  if (opts.cacheDir) return compressCached(files, quality, { ...opts, cacheDir: opts.cacheDir });
  const result: PrecompressResult = { files: 0, originalBytes: 0, brBytes: 0 };
  const one = async (f: string) => {
    const data = await readFile(f);
    const br = await brotli(data, { params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_SIZE_HINT]: data.length } });
    result.files++;
    result.originalBytes += data.length;
    if (br.length <= data.length * MAX_RATIO) (await writeFile(f + ".br", br), (result.brBytes += br.length));
  };
  // The zlib work runs on libuv's pool (4 threads): a few files at a time keeps it busy without holding every file in memory.
  const queue = [...files];
  await Promise.all(Array.from({ length: opts.concurrency ?? 4 }, async () => { for (let f = queue.shift(); f; f = queue.shift()) await one(f); }));
  return result;
}

export function precompress(o: Omit<PrecompressOptions, "brotliQuality" | "concurrency"> = {}): Plugin {
  let outDir = "dist";
  return {
    name: "precompress",
    apply: "build",
    configResolved: (c) => void (outDir = join(c.root, c.build.outDir)),
    // closeBundle: public/ files and THIRD_PARTY_LICENSES.txt are in dist by now.
    async closeBundle() {
      const t = Date.now();
      const r = await precompressDir(outDir, o);
      console.log(`precompress: ${r.files} files, ${(r.originalBytes / 1e6).toFixed(1)} MB -> br ${(r.brBytes / 1e6).toFixed(1)} MB in ${((Date.now() - t) / 1000).toFixed(1)} s`);
    },
  };
}
