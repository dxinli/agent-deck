// Local release: bump the package version (default: patch), build, pack the tarball into the temp folder, and install it globally.
//   node scripts/release-local.mjs                 bump patch, build, pack, npm install -g
//   node scripts/release-local.mjs --bump minor    bump minor (or major) instead
//   node scripts/release-local.mjs --no-bump       keep the current version
//   node scripts/release-local.mjs --no-install    only bump/build/pack (the tarball stays in the temp folder)
//   node scripts/release-local.mjs --keep-tarball  keep the tarball after a successful global install
// The version lives in packages/claude-ui/package.json and the workspace entry in package-lock.json; nothing is committed.
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkgDir = join(root, "packages", "claude-ui");
const pkgFile = join(pkgDir, "package.json");
const lockFile = join(root, "package-lock.json");
const BUMP_KINDS = new Set(["patch", "minor", "major"]);

const fail = (message) => {
  console.error(`release-local: ${message}`);
  process.exit(1);
};

const parseArgs = (argv) => {
  let bump = "patch";
  let install = true;
  let keepTarball = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--no-bump") bump = "none";
    else if (arg === "--no-install") install = false;
    else if (arg === "--keep-tarball") keepTarball = true;
    else if (arg === "--bump" || arg.startsWith("--bump=")) {
      bump = arg === "--bump" ? argv[++i] : arg.slice("--bump=".length);
      if (!BUMP_KINDS.has(bump)) fail(`invalid --bump value '${bump}' (expected patch, minor or major)`);
    } else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/release-local.mjs [--bump patch|minor|major] [--no-bump] [--no-install] [--keep-tarball]");
      process.exit(0);
    } else fail(`unknown argument '${arg}'`);
  }
  return { bump, install, keepTarball };
};

const bumpVersion = (version, kind) => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version);
  if (!m) fail(`unsupported version '${version}' in packages/claude-ui/package.json`);
  let major = Number(m[1]);
  let minor = Number(m[2]);
  let patch = Number(m[3]);
  if (kind === "major") {
    major += 1;
    minor = 0;
    patch = 0;
  } else if (kind === "minor") {
    minor += 1;
    patch = 0;
  } else if (m[4]) {
    // A prerelease moves to its stable release on a patch bump.
  } else {
    patch += 1;
  }
  return `${major}.${minor}.${patch}`;
};

const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

const shell = process.platform === "win32";
const q = (a) => (shell && /\s/.test(a) ? `"${a}"` : a);
const npm = shell ? "npm.cmd" : "npm";
const run = (args, { cwd = root, capture = false } = {}) =>
  execFileSync(q(npm), args.map(q), {
    cwd,
    encoding: "utf8",
    shell,
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  });

const main = () => {
  const { bump, install, keepTarball } = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
  const current = pkg.version;

  if (bump !== "none") {
    const next = bumpVersion(current, bump);
    pkg.version = next;
    writeJson(pkgFile, pkg);
    const lock = JSON.parse(readFileSync(lockFile, "utf8"));
    const workspace = lock.packages?.["packages/claude-ui"];
    if (!workspace) fail("package-lock.json has no packages/claude-ui entry");
    workspace.version = next;
    writeJson(lockFile, lock);
    console.log(`== version ${current} -> ${next}`);
  } else {
    console.log(`== version ${current} (unchanged)`);
  }

  console.log("== build");
  run(["run", "build", "-w", "claude-code-ui"]);

  console.log(`== pack to ${tmpdir()}`);
  const packed = JSON.parse(run(["pack", "--ignore-scripts", "--pack-destination", tmpdir(), "--json"], { cwd: pkgDir, capture: true }));
  const filename = packed?.[0]?.filename;
  if (!filename) fail("npm pack printed no tarball name");
  const tarball = join(tmpdir(), filename);
  console.log(`== tarball ${tarball} (${(packed[0].size / 1024 / 1024).toFixed(1)} MB)`);

  if (install) {
    console.log(`== npm install -g ${tarball}`);
    run(["install", "-g", "--no-audit", "--no-fund", "--prefer-offline", tarball]);
    if (keepTarball) console.log(`\ninstalled claude-code-ui ${pkg.version} globally; tarball kept at ${tarball}`);
    else {
      rmSync(tarball, { force: true });
      console.log(`\ninstalled claude-code-ui ${pkg.version} globally; removed ${tarball}`);
    }
  } else {
    console.log(`\nskipped global install (--no-install); tarball kept at ${tarball}`);
  }
};

main();