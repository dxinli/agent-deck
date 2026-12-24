// @module-tag user-visible
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listScratchArtifacts } from "../src/work-artifacts.ts";

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-deck-artifacts-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("work-artifacts", () => {
  it("lists .scratch HTML pages with their <title> and feature", () => {
    const cwd = temp();
    const feature = join(cwd, ".scratch", "login-flow");
    mkdirSync(join(feature, "pages"), { recursive: true });
    writeFileSync(join(feature, "pages", "mockup.html"), "<html><head><title>Login mockup</title></head></html>");
    writeFileSync(join(feature, "notes.md"), "# notes");
    const rows = listScratchArtifacts(cwd);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "Login mockup", feature: "login-flow" });
    expect(rows[0]!.path.endsWith("mockup.html")).toBe(true);
  });

  it("skips symlinks and does not read outside .scratch", () => {
    const cwd = temp();
    const outside = temp();
    writeFileSync(join(outside, "secret.html"), "<title>secret</title>");
    mkdirSync(join(cwd, ".scratch", "f"), { recursive: true });
    symlinkSync(join(outside, "secret.html"), join(cwd, ".scratch", "f", "link.html"));
    expect(listScratchArtifacts(cwd)).toEqual([]);
  });
});
