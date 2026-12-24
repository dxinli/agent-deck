// Builds the GitHub Releases update manifest (latest.json) for a packed agent-deck tarball.
//   node scripts/release-manifest.mjs --tarball release/agent-deck-7.0.0.tgz --tag v7.0.0 \
//     [--repo dxinli/agent-deck] [--package packages/agent-deck/package.json] [--version 7.0.0] [--node ">=22"] [--out release/latest.json]
// The tarball URL names the release tag (https://github.com/<repo>/releases/download/<tag>/<asset>), never `/latest/`:
// a tag's asset never changes, while `/latest/` moves on to the next release.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_REPO = "dxinli/agent-deck";
export const VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;
export const SHA256 = /^[0-9a-f]{64}$/;

/** Plain release version X.Y.Z (no pre-release). */
export const isVersion = (v) => typeof v === "string" && VERSION.test(v);

/** `vX.Y.Z` (a release tag) -> `X.Y.Z`; throws on any other tag. */
export function tagVersion(tag) {
  const m = /^v(\d{1,9}\.\d{1,9}\.\d{1,9})$/.exec(String(tag ?? ""));
  if (!m) throw new Error(`release tag '${tag}' is not vX.Y.Z`);
  return m[1];
}

/** The asset URL inside release `tag`: it names the tag, never `/latest/`, so a later release cannot move it. */
export function assetUrl(repo, tag, asset) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo ?? ""))) throw new Error(`invalid repository '${repo}' (expected owner/name)`);
  const version = tagVersion(tag);
  if (asset !== `agent-deck-${version}.tgz`) throw new Error(`release asset '${asset}' must be agent-deck-${version}.tgz`);
  return `https://github.com/${repo}/releases/download/${tag}/${asset}`;
}

/** SHA-256 of bytes, lowercase hex (the form `update.ts` › `parseManifest` and install verify). */
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The latest.json object: `{ version, tarball, sha256, node? }`. `sha256` is the hex digest of the tarball file. */
export function buildManifest({ version, tag, repo = DEFAULT_REPO, asset, sha256: digest, node }) {
  if (!isVersion(version)) throw new Error(`invalid version '${version}'`);
  if (tagVersion(tag) !== version) throw new Error(`tag ${tag} does not match version ${version}`);
  if (typeof digest !== "string" || !SHA256.test(digest)) throw new Error("sha256 must be 64 lowercase hex digits");
  return { version, tarball: assetUrl(repo, tag, asset), sha256: digest, ...(node && { node }) };
}

const fail = (message) => {
  console.error(`release-manifest: ${message}`);
  process.exit(1);
};

const USAGE = 'usage: node scripts/release-manifest.mjs --tarball <file.tgz> --tag vX.Y.Z [--repo owner/name] [--package packages/agent-deck/package.json] [--version X.Y.Z] [--node ">=22"] [--out latest.json]';

function parseArgs(argv) {
  const o = { repo: DEFAULT_REPO, packageFile: undefined, version: undefined, tag: undefined, tarball: undefined, node: undefined, out: undefined };
  const flags = { "--repo": "repo", "--package": "packageFile", "--version": "version", "--tag": "tag", "--tarball": "tarball", "--node": "node", "--out": "out" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      console.log(USAGE);
      process.exit(0);
    }
    const eq = a.indexOf("=");
    const name = eq === -1 ? a : a.slice(0, eq);
    const key = flags[name];
    if (!key) fail(`unknown argument '${a}'\n${USAGE}`);
    const value = eq === -1 ? argv[++i] : a.slice(eq + 1);
    if (value === undefined || value === "") fail(`${name} needs a value`);
    o[key] = value;
  }
  return o;
}

/**
 * Reads the tarball (and an optional package.json) and builds the manifest. A `version` option or the package.json's version
 * must agree with the tag (e.g. in CI: tag v7.0.0 == packages/agent-deck/package.json 7.0.0).
 */
export function manifestFromOptions({ tag, repo = DEFAULT_REPO, tarball, version, packageFile, node }) {
  if (!tag) throw new Error("--tag is required");
  if (!tarball) throw new Error("--tarball is required");
  const tagged = tagVersion(tag);
  if (version !== undefined && version !== tagged) throw new Error(`version ${version} does not match tag ${tag}`);
  if (packageFile !== undefined) {
    const pkgVersion = JSON.parse(readFileSync(packageFile, "utf8")).version;
    if (pkgVersion !== tagged) throw new Error(`${packageFile} has version ${pkgVersion}, not ${tagged} (tag ${tag})`);
  }
  const file = resolve(tarball);
  return buildManifest({ version: tagged, tag, repo, asset: basename(file), sha256: sha256(readFileSync(file)), node });
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  let manifest;
  try {
    manifest = manifestFromOptions(o);
  } catch (e) {
    fail(e.message);
  }
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  if (o.out) {
    mkdirSync(dirname(resolve(o.out)), { recursive: true });
    writeFileSync(o.out, text);
    console.log(`wrote ${o.out}: agent-deck ${manifest.version} (${manifest.tarball})`);
  } else {
    process.stdout.write(text);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
