// Worker thread of the web precompress build step (packages/web/precompress.ts): brotli quality 11 over a slice of
// files, running sync zlib on this thread's CPU (the libuv pool has only 4 threads; a build machine has more cores).
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { constants, brotliCompressSync } from "node:zlib";
import { parentPort, workerData } from "node:worker_threads";

const { quality, maxRatio, jobs } = workerData;
let brBytes = 0;

/** Cache writes are atomic: another build reading the cache must never see a half-written file. */
const writeCache = (file, data) => {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, file);
};

for (const job of jobs) {
  const data = readFileSync(job.file);
  const br = brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_SIZE_HINT]: data.length } });
  if (br.length <= data.length * maxRatio) {
    writeFileSync(job.out, br);
    writeCache(job.cacheBr, br);
    brBytes += br.length;
  } else writeCache(job.cacheSkip, "");
}

parentPort.postMessage({ brBytes });
