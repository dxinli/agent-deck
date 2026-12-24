// Bundles the daemon + protocol into dist/cli.js, the `agent-deck` launcher into dist/launcher.js, and copies the web build to dist/web (the daemon finds it next to itself).
// dist/side/: the Docker side bundle's JS (docs/spec.md "Sides").
// Only native/optional modules stay runtime dependencies: every pure-JS dependency is inlined here and in the side JS,
// so a global install fetches just node-pty instead of ~50 packages (third-party texts are generated next to both bundles).
import { build } from "esbuild";
import { chmodSync, cpSync, copyFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pkg from "../package.json" with { type: "json" };

const at = (p) => fileURLToPath(new URL(p, import.meta.url));
// jsonc-parser's "main" is a UMD build whose relative require() calls esbuild leaves dynamic, so the ESM bundle throws at load: take its ESM build.
const alias = { "jsonc-parser": "jsonc-parser/lib/esm/main.js" };
// node-pty is native; bufferutil and utf-8-validate are optional ws add-ons (absent: ws falls back to its JS path).
const external = ["node-pty", "bufferutil", "utf-8-validate"];
// Inlined CommonJS packages call require() for Node built-ins.
const requireBanner = `import { createRequire as __cuiRequire } from 'node:module'; const require = __cuiRequire(import.meta.url);`;
const target = `node${pkg.engines.node.replace(/^>=\s*/, "").split(".")[0]}`;

rmSync(at("../dist"), { recursive: true, force: true });
const main = await build({
  entryPoints: { cli: at("../../daemon/src/main.ts"), launcher: at("../../daemon/src/launcher-main.ts") },
  outdir: at("../dist"),
  bundle: true,
  platform: "node",
  format: "esm",
  target,
  external,
  alias,
  banner: { js: `#!/usr/bin/env node\n${requireBanner}` },
  metafile: true,
  logLevel: "warning",
});
// The side JS of the Docker bundle: everything but node-pty (native) is inlined.
const side = await build({
  entryPoints: { cli: at("../../daemon/src/main.ts") },
  outdir: at("../dist/side"),
  bundle: true,
  platform: "node",
  format: "esm",
  target,
  external,
  alias,
  banner: { js: requireBanner },
  metafile: true,
  logLevel: "warning",
});

/** Every npm package whose code esbuild inlined into a bundle (metafile inputs), with its license text. */
const inlinedPackages = (metafile) => {
  const roots = new Set();
  for (const id of Object.keys(metafile.inputs)) {
    const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(id.replaceAll("\\", "/"));
    if (m) roots.add(resolve(m[1]));
  }
  return [...roots].sort().map((root) => {
    const p = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const texts = readdirSync(root).filter((f) => /^(licen[cs]e|notice|copying)/i.test(f)).map((f) => readFileSync(join(root, f), "utf8").trim());
    return `${p.name} ${p.version} (${p.license ?? "see text"})${p.license === "MPL-2.0" ? `\nSource Code Form: the npm package ${p.name}@${p.version} (https://www.npmjs.com/package/${p.name}), inlined unmodified.` : ""}\n\n${texts.join("\n\n") || "No license file shipped."}`;
  });
};
const licenseText = (metafile, title) => `${title}\n\n${inlinedPackages(metafile).join(`\n\n${"-".repeat(80)}\n\n`)}\n`;
writeFileSync(at("../dist/THIRD_PARTY_LICENSES.txt"), licenseText(main.metafile, "Packages inlined in cli.js and launcher.js"));
writeFileSync(at("../dist/side/THIRD_PARTY_LICENSES.txt"), licenseText(side.metafile, "Packages inlined in cli.js"));
for (const f of ["cli.js", "launcher.js"]) chmodSync(at(`../dist/${f}`), 0o755);
cpSync(at("../../web-svelte/dist"), at("../dist/web"), { recursive: true });
// The visualize skill (GH-690): the daemon passes this folder to the CLI as a local plugin. A copy in dist/side/plugins too: the side bundles pack it next to the side JS (GH-693).
for (const d of ["../dist/plugins/visualize", "../dist/side/plugins/visualize"]) cpSync(at("../../../plugins/visualize"), at(d), { recursive: true });
// The markdown-style rule (GH-1052): always loaded, same two copies.
for (const d of ["../dist/plugins/markdown-style", "../dist/side/plugins/markdown-style"]) cpSync(at("../../../plugins/markdown-style"), at(d), { recursive: true });
for (const f of ["README.md", "LICENSE", "THIRD_PARTY_NOTICES.md"]) copyFileSync(at(`../../../${f}`), at(`../${f}`));
