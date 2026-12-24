// @module-tag contract
// The release manifest script: a tag names its own asset URL (never /latest/), the version must match the tag and
// package.json, the SHA-256 comes from the packed tarball, and the output parses as the manifest update.ts expects.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs release script
import { assetUrl, buildManifest, isVersion, manifestFromOptions, sha256, tagVersion } from "../../../scripts/release-manifest.mjs";
import { parseManifest } from "../src/update.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "cu-relman-"));
const TARBALL = Buffer.from("agent-deck-packed-tarball");

describe("release-manifest", () => {
  it("tagVersion accepts only vX.Y.Z", () => {
    expect(tagVersion("v7.0.0")).toBe("7.0.0");
    expect(isVersion("7.0.0")).toBe(true);
  });
  it.each(["7.0.0", "v7.0.0-beta.1", "v7.0", "latest", "", null])("tagVersion rejects %j", (bad) => expect(() => tagVersion(bad)).toThrow(/vX\.Y\.Z/));

  it("assetUrl names the tag's release asset, never /latest/", () => {
    const url = assetUrl("dxinli/agent-deck", "v7.0.0", "agent-deck-7.0.0.tgz");
    expect(url).toBe("https://github.com/dxinli/agent-deck/releases/download/v7.0.0/agent-deck-7.0.0.tgz");
    expect(url).not.toContain("/latest/");
    expect(assetUrl("acme/agent-deck", "v1.2.3", "agent-deck-1.2.3.tgz")).toBe("https://github.com/acme/agent-deck/releases/download/v1.2.3/agent-deck-1.2.3.tgz");
    expect(() => assetUrl("dxinli/agent-deck", "v7.0.0", "agent-deck-7.0.1.tgz")).toThrow(/must be agent-deck-7\.0\.0\.tgz/);
    expect(() => assetUrl("not a repo", "v7.0.0", "agent-deck-7.0.0.tgz")).toThrow(/invalid repository/);
    expect(() => assetUrl("dxinli/agent-deck", "7.0.0", "agent-deck-7.0.0.tgz")).toThrow(/vX\.Y\.Z/);
  });

  it("sha256 is the lowercase hex SHA-256 of the bytes (a known-good digest)", () => {
    expect(sha256(Buffer.from("hello"))).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
    expect(sha256(TARBALL)).toBe(createHash("sha256").update(TARBALL).digest("hex"));
  });

  it("buildManifest checks the tag/version pair, the digest and includes node only when given", () => {
    const digest = sha256(TARBALL);
    expect(buildManifest({ version: "7.0.0", tag: "v7.0.0", repo: "dxinli/agent-deck", asset: "agent-deck-7.0.0.tgz", sha256: digest })).toEqual({
      version: "7.0.0",
      tarball: "https://github.com/dxinli/agent-deck/releases/download/v7.0.0/agent-deck-7.0.0.tgz",
      sha256: digest,
    });
    expect(buildManifest({ version: "7.0.0", tag: "v7.0.0", asset: "agent-deck-7.0.0.tgz", sha256: digest, node: ">=22" })).toMatchObject({ node: ">=22" });
    expect(() => buildManifest({ version: "7.0.1", tag: "v7.0.0", asset: "agent-deck-7.0.0.tgz", sha256: digest })).toThrow(/does not match version/);
    expect(() => buildManifest({ version: "7.0.0", tag: "v7.0.0", asset: "agent-deck-7.0.0.tgz", sha256: "nope" })).toThrow(/64 lowercase hex/);
  });

  it("manifestFromOptions reads the tarball and package.json and round-trips through update.ts's parseManifest", () => {
    const d = tmp();
    const tarball = join(d, "agent-deck-7.0.0.tgz");
    writeFileSync(tarball, TARBALL);
    const packageFile = join(d, "package.json");
    writeFileSync(packageFile, JSON.stringify({ name: "agent-deck", version: "7.0.0", engines: { node: ">=22" } }));
    const manifest = manifestFromOptions({ tag: "v7.0.0", repo: "dxinli/agent-deck", tarball, packageFile, version: "7.0.0", node: ">=22" });
    expect(manifest).toEqual({
      version: "7.0.0",
      tarball: "https://github.com/dxinli/agent-deck/releases/download/v7.0.0/agent-deck-7.0.0.tgz",
      sha256: sha256(TARBALL),
      node: ">=22",
    });
    // The same JSON the release publishes parses back in the updater, with the URL still on the tag.
    expect(parseManifest(JSON.parse(JSON.stringify(manifest)), "https://github.com/dxinli/agent-deck/releases/latest/download/latest.json")).toEqual(manifest);
    expect(() => manifestFromOptions({ tag: "v7.0.1", repo: "dxinli/agent-deck", tarball, packageFile })).toThrow(/has version 7\.0\.0, not 7\.0\.1/);
    expect(() => manifestFromOptions({ tag: "v7.0.0", repo: "dxinli/agent-deck", tarball, version: "7.0.1" })).toThrow(/does not match tag/);
    expect(() => manifestFromOptions({ tag: "v7.0.0", repo: "dxinli/agent-deck" })).toThrow(/--tarball is required/);
    expect(() => manifestFromOptions({ tarball, repo: "dxinli/agent-deck" })).toThrow(/--tag is required/);
  });

  it("the release workflow verifies the tag, packs with --ignore-scripts, pins the tag URL and publishes a non-prerelease release", () => {
    const workflow = readFileSync(new URL("../../../.github/workflows/release.yml", import.meta.url), "utf8");
    expect(workflow).toContain('tags: ["v*"]');
    expect(workflow).toContain("does not match packages/agent-deck/package.json version");
    expect(workflow).toContain("npm ci");
    expect(workflow).toContain("npm run typecheck");
    expect(workflow).toContain("npm test");
    expect(workflow).toContain("npm run build -w agent-deck");
    expect(workflow).toContain("npm pack --ignore-scripts");
    expect(workflow).toContain("scripts/release-manifest.mjs");
    expect(workflow).toContain("gh release create");
    expect(workflow).toContain("--generate-notes");
    expect(workflow).not.toContain("--prerelease");
    expect(workflow).not.toContain("--draft");
  });
});
