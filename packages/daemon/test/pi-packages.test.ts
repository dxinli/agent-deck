// @module-tag user-visible
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parsePiPackageSource, resolvePiPackageDir, resolvePiPackageResourceFiles, resolvePiSettingsPackages } from "../src/pi-packages.ts";

const dirs: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const writePkg = (dir: string, pkg: Record<string, unknown>) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
};

describe("Pi package source parsing and layout resolution", () => {
  it("parses npm, git, URL and local package sources like Pi", () => {
    expect(parsePiPackageSource("npm:@example/pi-tools@1.0.0")).toMatchObject({ kind: "npm", name: "@example/pi-tools", version: "1.0.0" });
    expect(parsePiPackageSource("npm:pi-tools")).toMatchObject({ kind: "npm", name: "pi-tools" });
    expect(parsePiPackageSource("git:github.com/example/pi-tools@v1")).toMatchObject({ kind: "git", host: "github.com", path: "example/pi-tools", ref: "v1" });
    expect(parsePiPackageSource("https://github.com/example/pi-tools.git")).toMatchObject({ kind: "git", host: "github.com", path: "example/pi-tools" });
    expect(parsePiPackageSource("ssh://git@github.com/example/pi-tools@dev")).toMatchObject({ kind: "git", host: "github.com", path: "example/pi-tools", ref: "dev" });
    expect(parsePiPackageSource("git:git@github.com:example/pi-tools")).toMatchObject({ kind: "git", host: "github.com", path: "example/pi-tools" });
    expect(parsePiPackageSource("./local-pkg")).toMatchObject({ kind: "local", path: "./local-pkg" });
    expect(parsePiPackageSource("/abs/pkg")).toMatchObject({ kind: "local", path: "/abs/pkg" });
    // Pi treats a bare host/path shorthand without a git: prefix or protocol as a local path.
    expect(parsePiPackageSource("github.com/example/pi-tools")).toMatchObject({ kind: "local" });
    // hosted-git-info shorthands Pi accepts after `git:`.
    expect(parsePiPackageSource("git:github:owner/repo")).toMatchObject({ kind: "git", host: "github.com", path: "owner/repo" });
    expect(parsePiPackageSource("git:github:owner/repo@v1")).toMatchObject({ kind: "git", host: "github.com", path: "owner/repo", ref: "v1" });
    expect(parsePiPackageSource("git:gitlab:group/sub/repo@dev")).toMatchObject({ kind: "git", host: "gitlab.com", path: "group/sub/repo", ref: "dev" });
    expect(parsePiPackageSource("git:bitbucket:owner/repo")).toMatchObject({ kind: "git", host: "bitbucket.org", path: "owner/repo" });
    expect(parsePiPackageSource("git:sourcehut:user/repo")).toMatchObject({ kind: "git", host: "git.sr.ht", path: "user/repo" });
    expect(parsePiPackageSource("git:owner/repo")).toMatchObject({ kind: "git", host: "github.com", path: "owner/repo" });
    expect(parsePiPackageSource("git:owner/repo@v2")).toMatchObject({ kind: "git", host: "github.com", path: "owner/repo", ref: "v2" });
    expect(parsePiPackageSource("git:example.com/owner/repo")).toMatchObject({ kind: "git", host: "example.com", path: "owner/repo" });
    expect(parsePiPackageSource("git:gist:abc")).toMatchObject({ kind: "git", host: "gist.github.com", path: "null/abc" });
    expect(parsePiPackageSource("https://github.com/owner/repo.git#v2")).toMatchObject({ kind: "git", host: "github.com", path: "owner/repo", ref: "v2" });
    expect(parsePiPackageSource("https://github.com/owner/repo/tree/main")).toMatchObject({ kind: "git", host: "github.com", path: "owner/repo", ref: "main" });
    expect(parsePiPackageSource("git:git@github.com:owner/repo#v2")).toMatchObject({ kind: "git", host: "github.com", path: "owner/repo", ref: "v2" });
    // Without git: or a protocol Pi's parseSource falls back to a local path for github: and builtin:.
    expect(parsePiPackageSource("github:owner/repo")).toMatchObject({ kind: "local", path: "github:owner/repo" });
    expect(parsePiPackageSource("builtin:foo")).toMatchObject({ kind: "local", path: "builtin:foo" });
    expect(parsePiPackageSource("git:codeberg:owner/repo")).toMatchObject({ kind: "local", path: "git:codeberg:owner/repo" });
    // Path traversal in a git source is rejected as a git source, never escaping the install root.
    expect(parsePiPackageSource("git:github.com/example/../../escape")?.kind).not.toBe("git");
  });

  it.each([
    ["user", "npm:@example/pi-tools@1.0.0", ["npm", "node_modules", "@example", "pi-tools"]],
    ["project", "npm:@example/pi-tools@1.0.0", [".pi", "npm", "node_modules", "@example", "pi-tools"]],
    ["user", "./local-pkg", ["local-pkg"]],
    ["project", "./local-pkg", [".pi", "local-pkg"]],
    ["user", "git:github.com/example/pi-tools@v1", ["git", "github.com", "example", "pi-tools"]],
    ["project", "https://github.com/example/pi-tools", [".pi", "git", "github.com", "example", "pi-tools"]],
    ["user", "git:github:owner/repo@v1", ["git", "github.com", "owner", "repo"]],
    ["user", "git:gitlab:group/sub/repo@dev", ["git", "gitlab.com", "group", "sub", "repo"]],
  ] as const)("resolves a %s %s source to Pi's install directory", (scope, source, parts) => {
    const agentDir = tempDir("pi-pkg-agent-");
    const cwd = tempDir("pi-pkg-cwd-");
    const parsed = parsePiPackageSource(source);
    const dir = resolvePiPackageDir(parsed!, scope, { agentDir, cwd, home: tempDir("pi-pkg-home-") });
    expect(dir).toBe(scope === "user" ? join(agentDir, ...parts) : join(cwd, ...parts));
  });

  it("resolves local ~ and relative paths from the settings base directory", () => {
    const agentDir = tempDir("pi-pkg-agent-");
    const cwd = tempDir("pi-pkg-cwd-");
    const home = tempDir("pi-pkg-home-");
    const ctx = { agentDir, cwd, home };
    expect(resolvePiPackageDir(parsePiPackageSource("~/shared-pkg")!, "user", ctx)).toBe(join(home, "shared-pkg"));
    expect(resolvePiPackageDir(parsePiPackageSource("../outside-pkg")!, "project", ctx)).toBe(join(cwd, "outside-pkg"));
  });
});

describe("Pi installed package resolution from settings", () => {
  it("reads user and project settings entries and their manifests without side effects", () => {
    const agentDir = tempDir("pi-pkg-agent-");
    const cwd = tempDir("pi-pkg-cwd-");
    const home = tempDir("pi-pkg-home-");
    const npmDir = join(agentDir, "npm", "node_modules", "@example", "pi-tools");
    writePkg(npmDir, { name: "pi-tools", version: "1.2.3", description: "Tools for Pi", pi: { skills: ["./skills"] } });
    const gitDir = join(agentDir, "git", "github.com", "example", "git-pack");
    writePkg(gitDir, { name: "git-pack", version: "0.2.0" });
    const localDir = join(cwd, ".pi", "local-pkg");
    writePkg(localDir, { name: "local-pkg", version: "0.1.0", description: "Local package" });
    const brokenDir = join(agentDir, "broken");
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(join(brokenDir, "package.json"), "{not json");
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        packages: ["npm:@example/pi-tools@1.2.3", { source: "git:github.com/example/git-pack@v1" }, "./broken", "npm:@example/missing"],
      }),
    );
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: [{ source: "./local-pkg" }] }));

    const user = resolvePiSettingsPackages(join(agentDir, "settings.json"), "user", { agentDir, cwd, home });
    expect(user.map((p) => [p.source, p.scope, p.kind, p.dir, p.manifest?.name, p.manifest?.version, p.manifest?.description, p.manifest?.pi])).toEqual([
      ["npm:@example/pi-tools@1.2.3", "user", "npm", npmDir, "pi-tools", "1.2.3", "Tools for Pi", { skills: ["./skills"] }],
      ["git:github.com/example/git-pack@v1", "user", "git", gitDir, "git-pack", "0.2.0", undefined, undefined],
      ["./broken", "user", "local", brokenDir, undefined, undefined, undefined, undefined],
      ["npm:@example/missing", "user", "npm", join(agentDir, "npm", "node_modules", "@example", "missing"), undefined, undefined, undefined, undefined],
    ]);
    const project = resolvePiSettingsPackages(join(cwd, ".pi", "settings.json"), "project", { agentDir, cwd, home });
    expect(project.map((p) => [p.source, p.scope, p.dir, p.manifest?.name])).toEqual([["./local-pkg", "project", localDir, "local-pkg"]]);

    // Resolution only reads: a missing package directory is not created.
    expect(existsSync(join(agentDir, "npm", "node_modules", "@example", "missing"))).toBe(false);
  });

  it("matches Pi manifest precedence: any declared resource field skips conventional folders for every type", () => {
    const agentDir = tempDir("pi-pkg-agent-");
    const cwd = tempDir("pi-pkg-cwd-");
    const home = tempDir("pi-pkg-home-");
    const explicit = join(agentDir, "explicit");
    writePkg(explicit, { name: "explicit", pi: { prompts: ["./manifest-prompts/*.md"] } });
    mkdirSync(join(explicit, "manifest-prompts"), { recursive: true });
    writeFileSync(join(explicit, "manifest-prompts", "declared.md"), "Declared prompt");
    mkdirSync(join(explicit, "prompts"), { recursive: true });
    writeFileSync(join(explicit, "prompts", "conventional-prompt.md"), "Ignored conventional prompt");
    mkdirSync(join(explicit, "skills", "conventional-skill"), { recursive: true });
    writeFileSync(join(explicit, "skills", "conventional-skill", "SKILL.md"), "---\nname: conventional-skill\ndescription: Ignored\n---\nBody");
    const metadataOnly = join(agentDir, "metadata-only");
    writePkg(metadataOnly, { name: "metadata-only", pi: { changelogPath: "CHANGELOG.md" } });
    mkdirSync(join(metadataOnly, "skills", "conv"), { recursive: true });
    writeFileSync(join(metadataOnly, "skills", "conv", "SKILL.md"), "---\nname: conv\ndescription: Conventional\n---\nBody");
    mkdirSync(join(metadataOnly, "prompts"), { recursive: true });
    writeFileSync(join(metadataOnly, "prompts", "conv-prompt.md"), "Conventional prompt");
    const malformedManifest = join(agentDir, "malformed-manifest");
    writePkg(malformedManifest, { name: "malformed-manifest", pi: { skills: ["ok", 42] } });
    mkdirSync(join(malformedManifest, "skills", "fallback"), { recursive: true });
    writeFileSync(join(malformedManifest, "skills", "fallback", "SKILL.md"), "---\nname: fallback\ndescription: Fallback\n---\nBody");
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ packages: ["./explicit", "./metadata-only", "./malformed-manifest"] }),
    );
    const packages = resolvePiSettingsPackages(join(agentDir, "settings.json"), "user", { agentDir, cwd, home });
    const find = (source: string) => packages.find((p) => p.source === source)!;
    expect(resolvePiPackageResourceFiles(find("./explicit"), "skills")).toEqual([]);
    expect(resolvePiPackageResourceFiles(find("./explicit"), "prompts")).toEqual([join(explicit, "manifest-prompts", "declared.md")]);
    expect(resolvePiPackageResourceFiles(find("./metadata-only"), "skills")).toEqual([join(metadataOnly, "skills", "conv", "SKILL.md")]);
    expect(resolvePiPackageResourceFiles(find("./metadata-only"), "prompts")).toEqual([join(metadataOnly, "prompts", "conv-prompt.md")]);
    expect(resolvePiPackageResourceFiles(find("./malformed-manifest"), "skills")).toEqual([join(malformedManifest, "skills", "fallback", "SKILL.md")]);
  });

  it("extracts object-form resource filters from settings entries and ignores malformed ones", () => {
    const agentDir = tempDir("pi-pkg-agent-");
    const cwd = tempDir("pi-pkg-cwd-");
    const home = tempDir("pi-pkg-home-");
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [
          { source: "npm:@example/pi-tools@1.2.3", skills: ["!./skills/skip"], prompts: [], extensions: ["x"], autoload: false },
          { source: "./bad", skills: "oops", prompts: [1] },
        ],
      }),
    );
    const resolved = resolvePiSettingsPackages(join(agentDir, "settings.json"), "user", { agentDir, cwd, home });
    expect(resolved.map((p) => [p.source, p.filter])).toEqual([
      ["npm:@example/pi-tools@1.2.3", { skills: ["!./skills/skip"], prompts: [], autoload: false }],
      // Pi treats any object-form entry as a filter; malformed filter fields are ignored safely.
      ["./bad", {}],
    ]);
  });
});