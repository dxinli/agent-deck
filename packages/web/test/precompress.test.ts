// @module-tag user-visible
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomFillSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { precompressDir } from "../precompress.ts";

const dirs: string[] = [];
afterEach(() => void dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
const tempDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

describe("precompressDir", () => {
  it("writes .br (and no .gz) that decompress to the original, only where the file is big and compressible enough", async () => {
    const dir = tempDir("agent-deck-precompress-");
    mkdirSync(join(dir, "assets"));
    const big = "const a = 1;\n".repeat(500);
    writeFileSync(join(dir, "assets", "app.js"), big);
    writeFileSync(join(dir, "index.html"), "<p>small</p>");
    writeFileSync(join(dir, "assets", "font.woff2"), "x".repeat(5000));
    writeFileSync(join(dir, "icon.png"), "x".repeat(5000));
    const noise = Buffer.alloc(4000);
    writeFileSync(join(dir, "assets", "noise.js"), randomFillSync(noise));

    const r = await precompressDir(dir, { brotliQuality: 5 });

    expect(brotliDecompressSync(readFileSync(join(dir, "assets", "app.js.br"))).toString()).toBe(big);
    expect(existsSync(join(dir, "assets", "app.js.gz"))).toBe(false);
    for (const skipped of ["index.html.br", "index.html.gz", "assets/font.woff2.br", "assets/font.woff2.gz", "icon.png.gz", "assets/noise.js.br", "assets/noise.js.gz"]) {
      expect(existsSync(join(dir, skipped)), skipped).toBe(false);
    }
    expect(r.files).toBe(2);
  });

  it("reuses cached results by content hash and compresses misses on worker threads", async () => {
    const dir = tempDir("agent-deck-precompress-");
    const cacheDir = tempDir("agent-deck-precompress-cache-");
    mkdirSync(join(dir, "assets"));
    const big = "const a = 1;\n".repeat(500);
    writeFileSync(join(dir, "assets", "app.js"), big);
    writeFileSync(join(dir, "assets", "other.js"), "const b = 2;\n".repeat(500));
    writeFileSync(join(dir, "assets", "noise.js"), randomFillSync(Buffer.alloc(4000)));
    const workerFile = fileURLToPath(new URL("../precompress-worker.mjs", import.meta.url));

    const r1 = await precompressDir(dir, { brotliQuality: 5, cacheDir, workerFile, workers: 2 });
    expect(r1.files).toBe(3);
    expect(brotliDecompressSync(readFileSync(join(dir, "assets", "app.js.br"))).toString()).toBe(big);
    expect(existsSync(join(dir, "assets", "noise.js.br"))).toBe(false);

    // The second run reads every result from the cache: no worker is started (the worker path is not even valid).
    for (const f of ["assets/app.js.br", "assets/other.js.br"]) rmSync(join(dir, f));
    const r2 = await precompressDir(dir, { brotliQuality: 5, cacheDir, workerFile: join(cacheDir, "missing-worker.mjs"), workers: 2 });
    expect(r2).toEqual(r1);
    expect(brotliDecompressSync(readFileSync(join(dir, "assets", "app.js.br"))).toString()).toBe(big);
  });
});