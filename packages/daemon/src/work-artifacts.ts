// Local HTML Artifacts of a Project: every `.scratch/**/*.html` in the current checkout.
// No cross-worktree merging and no cloud store; previews reuse `fs.htmlPreview`.
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import type { ScratchArtifact } from "@agent-deck/protocol";
import { ARTIFACT_PREVIEW_MAX } from "./artifact-preview.ts";
import { SCRATCH_DIR, scratchRootOf } from "./work-scratch.ts";

export const MAX_LOCAL_ARTIFACTS = 200;
const MAX_DEPTH = 6;

function titleOf(path: string): string {
  try {
    const fd = readFileSync(path, "utf8");
    const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(fd.slice(0, 8192));
    if (m && m[1]?.trim()) return m[1].trim().replace(/\s+/g, " ").slice(0, 200);
  } catch {}
  return basename(path).replace(/\.html?$/i, "");
}

/** Walks `.scratch` for previewable HTML pages. Symlinks and files over the preview cap are skipped. */
export function listScratchArtifacts(cwd: string): ScratchArtifact[] {
  const root = scratchRootOf(cwd);
  if (!root) return [];
  const out: ScratchArtifact[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_DEPTH || out.length >= MAX_LOCAL_ARTIFACTS) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (out.length >= MAX_LOCAL_ARTIFACTS) return;
      const full = join(dir, name);
      let l;
      try {
        l = lstatSync(full);
      } catch {
        continue;
      }
      if (l.isSymbolicLink()) continue;
      if (l.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!l.isFile() || !/\.html?$/i.test(name) || l.size > ARTIFACT_PREVIEW_MAX) continue;
      let real: string;
      try {
        real = realpathSync(full);
      } catch {
        continue;
      }
      const rel = relative(root.real, real);
      if (rel === ".." || rel.startsWith(".." + sep)) continue;
      const relFromScratch = relative(join(cwd, SCRATCH_DIR), full);
      const parts = relFromScratch.split(sep);
      out.push({ path: real, title: titleOf(real), feature: parts.length > 1 ? parts[0]! : "", mtime: statSync(real).mtimeMs });
    }
  };
  walk(root.dir, 0);
  return out.sort((a, b) => a.feature.localeCompare(b.feature) || a.title.localeCompare(b.title));
}
