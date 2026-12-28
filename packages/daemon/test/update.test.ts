// @module-tag user-visible
// @module-tag contract
// The GitHub Releases update channel: manifest parsing and validation, SHA-256 verification, tarball install, and the
// updater's check/install/restart modes (launcher, manual systemd/non-launcher, attach retire). No network, no npm, no daemon.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createUpdater,
  fetchManifest,
  installedVersions,
  installVersion,
  latestNewer,
  parseManifest,
  parseUpdateUrl,
  pruneVersions,
  RESTART_CODE,
  runCommand,
  UPDATE_MANIFEST_URL,
  winQuote,
  type Runner,
  type UpdateManifest,
} from "../src/update.ts";

const TARBALL = Buffer.from("agent-deck release tarball bytes\n");
const TARBALL_SHA = createHash("sha256").update(TARBALL).digest("hex");
const MANIFEST_URL = "https://updates.example.com/releases/download/v0.2.1/latest.json";

const manifest = (over: Record<string, unknown> = {}): UpdateManifest => ({ version: "0.2.1", tarball: "agent-deck-0.2.1.tgz", sha256: TARBALL_SHA, ...over });

/** A fake fetch: answers the manifest URL and any .tgz URL; records every URL and header. */
function fakeFetch(o: { manifest?: unknown; manifestOk?: boolean; manifestJson?: () => Promise<unknown>; tarball?: Buffer; tarballOk?: boolean; url?: string; offline?: boolean } = {}) {
  const manifestUrl = o.url ?? MANIFEST_URL;
  const seen: { url: string; accept?: string }[] = [];
  const f = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, accept: String((init?.headers as Record<string, string> | undefined)?.accept ?? "") });
    if (url === manifestUrl) {
      if (o.offline) throw new Error("offline");
      const ok = o.manifestOk ?? true;
      return { ok, status: ok ? 200 : 503, json: o.manifestJson ?? (async () => o.manifest ?? manifest()) };
    }
    if (url.endsWith(".tgz")) {
      const ok = o.tarballOk ?? true;
      return { ok, status: ok ? 200 : 404, arrayBuffer: async () => o.tarball ?? TARBALL };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }) as unknown as typeof fetch;
  return { f, seen };
}

/** A fake npm that "installs" `version` the way npm lays it out and checks the local tarball file is there. */
const fakeNpm = (version = "0.2.1"): Runner & { calls: string[][]; tarballs: Buffer[] } => {
  const calls: string[][] = [];
  const tarballs: Buffer[] = [];
  const run = (async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    tarballs.push(readFileSync(args.at(-1)!));
    const pkg = join(args[args.indexOf("--prefix") + 1]!, "node_modules", "agent-deck");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ version }));
    writeFileSync(join(pkg, "dist", "cli.js"), "");
    return { code: 0, output: "" };
  }) as Runner & { calls: string[][]; tarballs: Buffer[] };
  run.calls = calls;
  run.tarballs = tarballs;
  return run;
};

/** A complete installed version dir without running npm. */
const fakeInstall = (dir: string, v: string) => {
  const pkg = join(dir, v, "node_modules", "agent-deck");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: v }));
  writeFileSync(join(pkg, "dist", "cli.js"), "");
};

const dir = () => mkdtempSync(join(tmpdir(), "cu-versions-"));

afterEach(() => vi.useRealTimers());

describe("UPDATE_MANIFEST_URL / parseUpdateUrl", () => {
  it("defaults to the GitHub Releases latest.json asset", () => {
    expect(UPDATE_MANIFEST_URL).toBe("https://github.com/dxinli/agent-deck/releases/latest/download/latest.json");
    expect(parseUpdateUrl({})).toBe(UPDATE_MANIFEST_URL);
    expect(parseUpdateUrl({ AGENT_DECK_UPDATE_URL: "  " })).toBe(UPDATE_MANIFEST_URL);
  });
  it("takes https anywhere", () => {
    expect(parseUpdateUrl({ AGENT_DECK_UPDATE_URL: "https://mirror.example.com/agent-deck/latest.json" })).toBe("https://mirror.example.com/agent-deck/latest.json");
  });
  it.each(["http://127.0.0.1:41739/latest.json", "http://localhost:4873/latest.json", "http://[::1]:8080/latest.json"])("allows plain http on loopback (%s)", (loop) =>
    expect(parseUpdateUrl({ AGENT_DECK_UPDATE_URL: loop })).toBe(loop),
  );
  it.each(["http://mirror.example.com/latest.json", "ftp://mirror.example.com/latest.json", "not a url", "file:///tmp/latest.json"])("refuses %j", (bad) =>
    expect(() => parseUpdateUrl({ AGENT_DECK_UPDATE_URL: bad })).toThrow("AGENT_DECK_UPDATE_URL"),
  );
});

describe("parseManifest", () => {
  it("resolves a relative tarball against the manifest URL and keeps an absolute one", () => {
    const relative = parseManifest(manifest(), MANIFEST_URL);
    expect(relative).toEqual({ version: "0.2.1", tarball: "https://updates.example.com/releases/download/v0.2.1/agent-deck-0.2.1.tgz", sha256: TARBALL_SHA });
    const absolute = parseManifest(manifest({ tarball: "https://cdn.example.com/agent-deck-0.2.1.tgz", sha256: TARBALL_SHA.toUpperCase(), node: ">=22" }), MANIFEST_URL);
    expect(absolute).toEqual({ version: "0.2.1", tarball: "https://cdn.example.com/agent-deck-0.2.1.tgz", sha256: TARBALL_SHA, node: ">=22" });
  });
  it.each(["1.0.0-beta.1", "v1.0.0", "next", 1, null, undefined])("rejects the version %j", (version) =>
    expect(() => parseManifest(manifest({ version }), MANIFEST_URL)).toThrow(/X\.Y\.Z version/),
  );
  it.each([undefined, null, "", 3])("rejects the tarball %j", (tarball) =>
    expect(() => parseManifest(manifest({ tarball }), MANIFEST_URL)).toThrow(/tarball URL/),
  );
  it("rejects a non-loopback http tarball and accepts a loopback one", () => {
    expect(() => parseManifest(manifest({ tarball: "http://cdn.example.com/a.tgz" }), MANIFEST_URL)).toThrow(/tarball must be an https URL/);
    expect(() => parseManifest(manifest({ tarball: "http://127.0.0.1:9/a.tgz" }), MANIFEST_URL)).not.toThrow();
  });
  it.each([undefined, "", "abc", "z".repeat(64), "a".repeat(63), 5])("rejects the sha256 %j", (sha256) =>
    expect(() => parseManifest(manifest({ sha256 }), MANIFEST_URL)).toThrow(/64-hex SHA-256/),
  );
  it.each(["", 3, null])("rejects the node %j", (node) => expect(() => parseManifest(manifest({ node }), MANIFEST_URL)).toThrow(/node/));
  it.each([{ raw: null }, { raw: "x" }, { raw: [] }, { raw: 3 }])("rejects a manifest that is not an object (%j)", ({ raw }) =>
    expect(() => parseManifest(raw, MANIFEST_URL)).toThrow(/X\.Y\.Z version/),
  );
});

describe("fetchManifest / latestNewer", () => {
  it("fetches the manifest URL with a JSON accept header and validates it", async () => {
    const { f, seen } = fakeFetch();
    expect(await fetchManifest({ url: MANIFEST_URL, fetch: f })).toEqual({ version: "0.2.1", tarball: "https://updates.example.com/releases/download/v0.2.1/agent-deck-0.2.1.tgz", sha256: TARBALL_SHA });
    expect(seen).toEqual([{ url: MANIFEST_URL, accept: "application/json" }]);
  });
  it("throws on an HTTP error, invalid JSON, a network failure and a bad manifest", async () => {
    await expect(fetchManifest({ url: MANIFEST_URL, fetch: fakeFetch({ manifestOk: false }).f })).rejects.toThrow("the update manifest answered 503");
    await expect(fetchManifest({ url: MANIFEST_URL, fetch: fakeFetch({ manifestJson: async () => { throw new SyntaxError("bad json"); } }).f })).rejects.toThrow("not valid JSON");
    await expect(fetchManifest({ url: MANIFEST_URL, fetch: fakeFetch({ offline: true }).f })).rejects.toThrow("offline");
    await expect(fetchManifest({ url: MANIFEST_URL, fetch: fakeFetch({ manifest: manifest({ sha256: "nope" }) }).f })).rejects.toThrow(/64-hex SHA-256/);
  });
  it("latestNewer returns only a newer manifest version and is silent on any failure", async () => {
    expect(await latestNewer("0.2.0", { url: MANIFEST_URL, fetch: fakeFetch().f })).toBe("0.2.1");
    expect(await latestNewer("0.2.0", { url: MANIFEST_URL, fetch: fakeFetch({ manifest: manifest({ version: "0.10.0" }) }).f })).toBe("0.10.0");
    expect(await latestNewer("0.2.1", { url: MANIFEST_URL, fetch: fakeFetch().f })).toBeUndefined();
    expect(await latestNewer("0.2.2", { url: MANIFEST_URL, fetch: fakeFetch().f })).toBeUndefined();
    expect(await latestNewer("0.2.0", { url: MANIFEST_URL, fetch: fakeFetch({ manifestOk: false }).f })).toBeUndefined();
    expect(await latestNewer("0.2.0", { url: MANIFEST_URL, fetch: fakeFetch({ offline: true }).f })).toBeUndefined();
    expect(await latestNewer("0.2.0", { url: MANIFEST_URL, fetch: fakeFetch({ manifest: manifest({ version: "1.0.0-beta.1" }) }).f })).toBeUndefined();
    const { f, seen } = fakeFetch();
    expect(await latestNewer("dev", { url: MANIFEST_URL, fetch: f })).toBeUndefined();
    expect(seen).toHaveLength(0);
  });
});

describe("installVersion", () => {
  it("downloads the manifest tarball, verifies SHA-256, installs from the local file (no registry) and renames atomically", async () => {
    const d = dir();
    const run = fakeNpm();
    const { f, seen } = fakeFetch();
    await installVersion(d, "0.2.1", { url: MANIFEST_URL, fetch: f, run });
    expect(seen.map((s) => s.url)).toEqual([MANIFEST_URL, "https://updates.example.com/releases/download/v0.2.1/agent-deck-0.2.1.tgz"]);
    expect(run.calls).toHaveLength(1);
    const args = run.calls[0]!;
    expect(args.slice(0, 3)).toEqual(["npm", "install", "--prefix"]);
    expect(args[3]).toBe(join(d, "0.2.1.partial"));
    expect(args.slice(4, 8)).toEqual(["--omit=dev", "--no-save", "--no-fund", "--no-audit"]);
    expect(args).toHaveLength(9);
    expect(args.at(-1)).toMatch(/agent-deck-0\.2\.1\.tgz$/);
    expect(args).not.toContain("--registry");
    expect(args).not.toContain("agent-deck@0.2.1");
    expect(run.tarballs[0]).toEqual(TARBALL);
    expect(readdirSync(d)).toEqual(["0.2.1"]);
    expect(installedVersions(d)).toEqual(["0.2.1"]);
    // Already installed: a second call fetches and runs nothing.
    const again = fakeNpm();
    const second = fakeFetch();
    await installVersion(d, "0.2.1", { url: MANIFEST_URL, fetch: second.f, run: again });
    expect(again.calls).toHaveLength(0);
    expect(second.seen).toHaveLength(0);
  });
  it("accepts an already fetched manifest (one fetch for check + install)", async () => {
    const run = fakeNpm();
    const { f, seen } = fakeFetch();
    const m = await fetchManifest({ url: MANIFEST_URL, fetch: f });
    seen.length = 0;
    await installVersion(dir(), "0.2.1", { manifest: m, fetch: f, run });
    expect(seen.map((s) => s.url)).toEqual(["https://updates.example.com/releases/download/v0.2.1/agent-deck-0.2.1.tgz"]);
  });
  it("rejects a SHA-256 mismatch before npm runs and leaves nothing behind", async () => {
    const d = dir();
    const run = fakeNpm();
    const { f } = fakeFetch({ manifest: manifest({ sha256: "0".repeat(64) }) });
    await expect(installVersion(d, "0.2.1", { url: MANIFEST_URL, fetch: f, run })).rejects.toThrow(/SHA-256/);
    expect(run.calls).toHaveLength(0);
    expect(readdirSync(d)).toEqual([]);
  });
  it("rejects a tarball HTTP error and leaves nothing behind", async () => {
    const d = dir();
    const { f } = fakeFetch({ tarballOk: false });
    await expect(installVersion(d, "0.2.1", { url: MANIFEST_URL, fetch: f, run: fakeNpm() })).rejects.toThrow("the update tarball answered 404");
    expect(readdirSync(d)).toEqual([]);
  });
  it("fails with npm's error output and removes the partial install and the temp tarball", async () => {
    const d = dir();
    const run: Runner = async (_cmd, args) => {
      // The tarball npm got is a real temp file; the partial dir may exist.
      expect(readFileSync(args.at(-1)!).length).toBeGreaterThan(0);
      return { code: 1, output: "a\nb\nnpm ERR! code E404\nnpm ERR! 404 Not Found\nnpm ERR! end\n" };
    };
    const { f } = fakeFetch();
    await expect(installVersion(d, "0.2.1", { url: MANIFEST_URL, fetch: f, run })).rejects.toThrow("npm ERR! code E404\nnpm ERR! 404 Not Found\nnpm ERR! end");
    expect(readdirSync(d)).toEqual([]);
  });
  it("keeps npm's exit code and the error before a Node crash footer", { tags: ["regression"] }, async () => {
    const d = dir();
    const output = [
      "Error: ENOENT: process.cwd failed with error no such file or directory, uv_cwd",
      ...Array.from({ length: 12 }, (_, i) => `    at frame${i}`),
      "}",
      "",
      "Node.js v24.22.2",
    ].join("\n");
    const run: Runner = async () => ({ code: 7, output: output + "\n" });
    const { f } = fakeFetch();
    await expect(installVersion(d, "0.2.1", { url: MANIFEST_URL, fetch: f, run })).rejects.toThrow(/npm exited with 7:[\s\S]*uv_cwd[\s\S]*Node\.js v24\.22\.2/);
    expect(readdirSync(d)).toEqual([]);
  });
  it("refuses a different installed version, a missing dist/cli.js and a manifest for another version", async () => {
    const d = dir();
    const { f } = fakeFetch();
    await expect(installVersion(d, "0.2.1", { url: MANIFEST_URL, fetch: f, run: fakeNpm("0.2.2") })).rejects.toThrow("npm installed 0.2.2, not 0.2.1");
    expect(readdirSync(d)).toEqual([]);
    const noCli: Runner = async (_cmd, args) => {
      const pkg = join(args[args.indexOf("--prefix") + 1]!, "node_modules", "agent-deck");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "0.2.1" }));
      return { code: 0, output: "" };
    };
    await expect(installVersion(d, "0.2.1", { url: MANIFEST_URL, fetch: f, run: noCli })).rejects.toThrow("npm installed 0.2.1 without dist/cli.js");
    expect(readdirSync(d)).toEqual([]);
    await expect(installVersion(d, "0.2.2", { url: MANIFEST_URL, fetch: f, run: fakeNpm() })).rejects.toThrow("the update manifest offers 0.2.1, not 0.2.2");
    await expect(installVersion(d, "0.2.1 --global", { url: MANIFEST_URL, fetch: f, run: fakeNpm() })).rejects.toThrow("invalid version");
    expect(readdirSync(d)).toEqual([]);
  });
  it("replaces a stale partial install and a failed-start mark", async () => {
    const d = dir();
    mkdirSync(join(d, "0.2.1.partial"));
    fakeInstall(d, "0.2.1");
    writeFileSync(join(d, "0.2.1", "failed-start"), "exit 1\n");
    expect(installedVersions(d)).toEqual([]);
    await installVersion(d, "0.2.1", { url: MANIFEST_URL, fetch: fakeFetch().f, run: fakeNpm() });
    expect(readdirSync(d)).toEqual(["0.2.1"]);
    expect(installedVersions(d)).toEqual(["0.2.1"]);
  });
});

describe("installedVersions / pruneVersions", () => {
  it("lists complete installs newest first and keeps current + previous, newer installs, .partial and other names", () => {
    const d = dir();
    for (const v of ["0.1.0", "0.2.0", "0.2.1", "0.10.0"]) fakeInstall(d, v);
    mkdirSync(join(d, "0.3.0.partial"));
    mkdirSync(join(d, "0.4.0"));
    expect(installedVersions(d)).toEqual(["0.10.0", "0.2.1", "0.2.0", "0.1.0"]);
    writeFileSync(join(d, "notes.txt"), "");
    pruneVersions(d, "0.2.1");
    expect(readdirSync(d).sort()).toEqual(["0.10.0", "0.2.0", "0.2.1", "0.3.0.partial", "0.4.0", "notes.txt"]);
    pruneVersions(d, "0.1.0");
    expect(readdirSync(d)).toHaveLength(6);
    expect(installedVersions(join(d, "missing"))).toEqual([]);
  });
});

describe("createUpdater", () => {
  const setup = (busy = { sessions: 0, terminals: 0 }, run: Runner = fakeNpm(), extra: Partial<Parameters<typeof createUpdater>[0]> = {}) => {
    const sent: unknown[] = [];
    const exit = vi.fn();
    const { f, seen } = fakeFetch();
    const u = createUpdater({ current: "0.2.0", dir: dir(), manifestUrl: MANIFEST_URL, fetch: f, run, busy: () => busy, exit, broadcast: (m) => sent.push(m), pollMs: 100, ...extra });
    return { u, sent, exit, busy, seen, f };
  };

  it("announces a newer version once and tells new connections", async () => {
    const { u, sent } = setup();
    await u.check();
    await u.check();
    expect(sent).toEqual([{ type: "update_available", version: "0.2.1", current: "0.2.0" }]);
    expect(u.messages()).toEqual([{ type: "update_available", version: "0.2.1", current: "0.2.0" }]);
  });

  it("checkNow asks the manifest, announces a newer version and replies with it", async () => {
    const { u, sent } = setup();
    expect(await u.checkNow()).toEqual({ current: "0.2.0", latest: "0.2.1" });
    expect(sent).toEqual([{ type: "update_available", version: "0.2.1", current: "0.2.0" }]);
    // Asked again (the user dismissed the notice): same answer, no second broadcast.
    expect(await u.checkNow()).toEqual({ current: "0.2.0", latest: "0.2.1" });
    expect(sent).toHaveLength(1);
  });

  it("checkNow says up to date without a newer version, and fails loudly when the manifest does not answer or is invalid", async () => {
    const base = { current: "0.2.1", dir: dir(), run: fakeNpm(), busy: () => ({ sessions: 0, terminals: 0 }), exit: vi.fn(), broadcast: vi.fn() };
    expect(await createUpdater({ ...base, manifestUrl: MANIFEST_URL, fetch: fakeFetch({ manifest: manifest({ version: "0.2.1" }) }).f }).checkNow()).toEqual({ current: "0.2.1" });
    await expect(createUpdater({ ...base, manifestUrl: MANIFEST_URL, fetch: fakeFetch({ manifestOk: false }).f }).checkNow()).rejects.toThrow(/manifest answered 503/);
    await expect(createUpdater({ ...base, manifestUrl: MANIFEST_URL, fetch: fakeFetch({ manifest: manifest({ version: "next" }) }).f }).checkNow()).rejects.toThrow(/X\.Y\.Z/);
    await expect(createUpdater({ ...base, manifestUrl: MANIFEST_URL, fetch: fakeFetch({ offline: true }).f }).checkNow()).rejects.toThrow(/offline/);
    expect(base.broadcast).not.toHaveBeenCalled();
  });

  it("installs from the manifest, then restarts at once when nothing runs", async () => {
    const { u, sent, exit, seen } = setup();
    await u.check();
    expect(await u.install()).toBe("0.2.1");
    expect(sent).toContainEqual({ type: "update_state", phase: "installing" });
    // check + install's manifest fetch + the tarball download
    expect(seen.filter((s) => s.url === MANIFEST_URL)).toHaveLength(2);
    expect(u.restart()).toEqual({ waitingFor: 0 });
    expect(sent.at(-1)).toEqual({ type: "update_state", phase: "restarting" });
    expect(exit).toHaveBeenCalledWith(RESTART_CODE);
  });

  it("waits for a running turn; now: true exits at once", async () => {
    vi.useFakeTimers();
    const { u, sent, exit, busy } = setup({ sessions: 1, terminals: 2 });
    await u.check();
    await u.install();
    expect(u.restart()).toEqual({ waitingFor: 1, terminals: 2 });
    expect(sent.at(-1)).toEqual({ type: "update_state", phase: "waiting", waitingFor: 1, terminals: 2 });
    expect(u.messages().at(-1)).toEqual({ type: "update_state", phase: "waiting", waitingFor: 1, terminals: 2 });
    vi.advanceTimersByTime(1000);
    expect(exit).not.toHaveBeenCalled();
    busy.sessions = 0;
    vi.advanceTimersByTime(5000);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(exit).toHaveBeenCalledWith(RESTART_CODE);

    const b = setup({ sessions: 3, terminals: 0 });
    await b.u.check();
    await b.u.install();
    expect(b.u.restart()).toEqual({ waitingFor: 3 });
    expect(b.exit).not.toHaveBeenCalled();
    expect(b.u.restart(true)).toEqual({ waitingFor: 0 });
    expect(b.exit).toHaveBeenCalledWith(RESTART_CODE);
  });

  it("waits 5 s after the last busy session went idle; a session busy again in that time starts the grace period over", async () => {
    vi.useFakeTimers();
    const { u, sent, exit, busy } = setup({ sessions: 1, terminals: 0 });
    await u.check();
    await u.install();
    u.restart();
    vi.advanceTimersByTime(100);
    busy.sessions = 0;
    vi.advanceTimersByTime(3000);
    // Claude starts a turn on a finished background task.
    busy.sessions = 1;
    vi.advanceTimersByTime(100);
    busy.sessions = 0;
    vi.advanceTimersByTime(4900);
    expect(exit).not.toHaveBeenCalled();
    expect(sent.at(-1)).toMatchObject({ type: "update_state", phase: "waiting", waitingFor: 1 });
    vi.advanceTimersByTime(200);
    expect(exit).toHaveBeenCalledWith(RESTART_CODE);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("the idle grace period is measured with the injected clock", async () => {
    vi.useFakeTimers();
    let t = 1_000;
    const { u, exit, busy } = setup({ sessions: 1, terminals: 0 }, undefined, { now: () => t });
    await u.check();
    await u.install();
    u.restart();
    busy.sessions = 0;
    vi.advanceTimersByTime(100);
    t = 5_999;
    vi.advanceTimersByTime(100);
    expect(exit).not.toHaveBeenCalled();
    t = 6_000;
    vi.advanceTimersByTime(100);
    expect(exit).toHaveBeenCalledWith(RESTART_CODE);
  });

  it("nothing busy but open terminals: waits for Restart now, naming the terminals", async () => {
    vi.useFakeTimers();
    const { u, sent, exit } = setup({ sessions: 0, terminals: 2 });
    await u.check();
    await u.install();
    expect(u.restart()).toEqual({ waitingFor: 0, terminals: 2 });
    expect(sent.at(-1)).toEqual({ type: "update_state", phase: "waiting", waitingFor: 0, terminals: 2 });
    vi.advanceTimersByTime(60_000);
    expect(exit).not.toHaveBeenCalled();
    u.restart(true);
    expect(exit).toHaveBeenCalledWith(RESTART_CODE);
  });

  it("only terminals: closing one updates the notice; closing the last restarts", async () => {
    vi.useFakeTimers();
    const { u, sent, exit, busy } = setup({ sessions: 0, terminals: 2 });
    await u.check();
    await u.install();
    u.restart();
    busy.terminals = 1;
    vi.advanceTimersByTime(100);
    expect(sent.at(-1)).toEqual({ type: "update_state", phase: "waiting", waitingFor: 0, terminals: 1 });
    expect(exit).not.toHaveBeenCalled();
    busy.terminals = 0;
    vi.advanceTimersByTime(100);
    expect(exit).toHaveBeenCalledWith(RESTART_CODE);
  });

  it("an install failure rejects with npm's lines, keeps the daemon and announces the version again", async () => {
    const { u, sent, exit } = setup(undefined, async () => ({ code: 1, output: "npm ERR! EACCES" }));
    await u.check();
    await expect(u.install()).rejects.toThrow("npm ERR! EACCES");
    expect(sent.at(-1)).toEqual({ type: "update_available", version: "0.2.1", current: "0.2.0" });
    expect(() => u.restart()).toThrow("no update installed");
    expect(exit).not.toHaveBeenCalled();
  });

  it("a failed install (nothing newer) does not stay: a later call asks the manifest again", async () => {
    let version = "0.2.0";
    const f = (async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => manifest({ version }),
      arrayBuffer: async () => TARBALL,
    })) as unknown as typeof fetch;
    const u = createUpdater({ current: "0.2.0", dir: dir(), manifestUrl: MANIFEST_URL, fetch: f, run: fakeNpm(), busy: () => ({ sessions: 0, terminals: 0 }), exit: vi.fn(), broadcast: () => {} });
    await expect(u.install()).rejects.toThrow("no update available");
    version = "0.2.1";
    expect(await u.install()).toBe("0.2.1");
  });

  describe("manual restart (systemd or a direct non-launcher start)", () => {
    const manual = "systemctl --user restart agent-deck.service";
    const withManual = (busy = { sessions: 2, terminals: 1 }) => {
      const sent: unknown[] = [];
      const exit = vi.fn();
      const run = fakeNpm();
      const u = createUpdater({ current: "0.2.0", dir: dir(), manifestUrl: MANIFEST_URL, fetch: fakeFetch().f, run, busy: () => busy, exit, broadcast: (m) => sent.push(m), pollMs: 100, manual });
      return { u, sent, exit, run };
    };
    it("installs, then returns the manual hint without waiting or exiting; clients show the restart command", async () => {
      const { u, sent, exit, run } = withManual();
      expect(await u.install()).toBe("0.2.1");
      expect(run.calls).toHaveLength(1);
      expect(sent).toContainEqual({ type: "update_state", phase: "installing" });
      expect(u.restart()).toEqual({ waitingFor: 0, manual });
      // The browser cannot read the reply: an update_state names the manual restart command instead of leaving it "installing".
      expect(sent.at(-1)).toEqual({ type: "update_state", phase: "manual", command: manual });
      expect(u.messages()).toEqual([
        { type: "update_available", version: "0.2.1", current: "0.2.0" },
        { type: "update_state", phase: "manual", command: manual },
      ]);
      expect(exit).not.toHaveBeenCalled();
    });
    it("still requires an installed update before handing back the hint", () => {
      const { u, exit } = withManual();
      expect(() => u.restart()).toThrow("no update installed");
      expect(exit).not.toHaveBeenCalled();
    });
  });

  describe("retire (an attach-started Hub)", () => {
    const retiring = (busy = { sessions: 0, terminals: 0 }) => {
      const order: string[] = [];
      const exit = vi.fn((c: number) => void order.push(`exit ${c}`));
      const run = vi.fn(fakeNpm());
      const { f } = fakeFetch();
      const u = createUpdater({ current: "0.2.0", dir: dir(), manifestUrl: MANIFEST_URL, fetch: f, run, busy: () => busy, exit, broadcast: () => {}, pollMs: 100, retire: { onRetire: () => void order.push("retire") } });
      return { u, exit, busy, order, run };
    };
    it("checkNow refuses: it updates with the Hub that attached", async () => {
      await expect(retiring().u.checkNow()).rejects.toMatchObject({ code: "update_unavailable" });
    });
    it("install resolves current at once, nothing is installed", async () => {
      const { u, run } = retiring();
      expect(await u.install()).toBe("0.2.0");
      expect(run).not.toHaveBeenCalled();
    });
    it.each([0, 3])("restart exits 0 at once when no session works (%i open terminals do not hold it); retire is called first", (terminals) => {
      const { u, order } = retiring({ sessions: 0, terminals });
      expect(u.restart()).toEqual({ waitingFor: 0 });
      expect(order).toEqual(["retire", "exit 0"]);
    });
    it("a running session holds it until idle; retire is called before the wait", () => {
      vi.useFakeTimers();
      const { u, exit, busy, order } = retiring({ sessions: 2, terminals: 1 });
      expect(u.restart()).toEqual({ waitingFor: 2 });
      expect(order).toEqual(["retire"]);
      vi.advanceTimersByTime(500);
      expect(exit).not.toHaveBeenCalled();
      busy.sessions = 0;
      vi.advanceTimersByTime(200);
      expect(exit).toHaveBeenCalledWith(0);
    });
  });
});

describe("winQuote", () => {
  it("wraps in double quotes and doubles trailing backslashes so they cannot escape the closing quote", () => {
    expect(winQuote("--loglevel=error")).toBe('"--loglevel=error"');
    expect(winQuote("C:\\a b\\c")).toBe('"C:\\a b\\c"');
    expect(winQuote("C:\\agent-deck\\")).toBe('"C:\\agent-deck\\\\"');
    expect(winQuote("C:\\x\\\\")).toBe('"C:\\x\\\\\\\\"');
  });
  it.skipIf(process.platform !== "win32")("npm pack of a folder path with a trailing backslash works through runCommand", async () => {
    const d = mkdtempSync(join(tmpdir(), "pack-quote-"));
    writeFileSync(join(d, "package.json"), JSON.stringify({ name: "tiny", version: "1.0.0" }));
    const r = await runCommand("npm", ["pack", `${d}\\`, "--dry-run", "--ignore-scripts"]);
    expect(r.output).not.toMatch(/ENOENT/);
    expect(r.code).toBe(0);
  }, 60_000);
});
