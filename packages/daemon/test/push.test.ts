// @module-tag user-visible
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createPush, fitPayload, MAX_PAYLOAD_BYTES, osNotify, osNotifyCommand, type Run } from "../src/push.ts";

// File modes are POSIX: on Windows chmod only sets the read-only flag.
const posix = process.platform !== "win32";

describe("fitPayload", () => {
  it("keeps the full text when it fits and truncates to ~4 KB otherwise", () => {
    expect(fitPayload({ sessionId: "s", title: "t", body: "short" }).body).toBe("short");
    const big = fitPayload({ sessionId: "s", title: "t".repeat(500), body: "é".repeat(10_000) });
    expect(Buffer.byteLength(JSON.stringify(big))).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
    expect(big.body.endsWith("…")).toBe(true);
  });
});

describe("createPush", () => {
  const sub = (endpoint = "https://push.example/abc") => ({ endpoint, keys: { p256dh: "p", auth: "a" } });

  it("generates VAPID keys once, owner-only, and reuses them", () => {
    const dir = mkdtempSync(join(tmpdir(), "push-"));
    const a = createPush({ dir });
    expect(a.publicKey).toMatch(/^[A-Za-z0-9_-]{80,}$/);
    if (posix) expect(statSync(join(dir, "vapid.json")).mode & 0o777).toBe(0o600);
    expect(createPush({ dir }).publicKey).toBe(a.publicKey);
  });

  it("stores subscriptions by endpoint across restarts and rejects malformed ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "push-"));
    const p = createPush({ dir });
    expect(p.subscribe(sub())).toBe(true);
    expect(p.subscribe(sub())).toBe(true);
    expect(p.subscribe({ endpoint: "http://insecure/x", keys: { p256dh: "p", auth: "a" } })).toBe(false);
    expect(p.subscribe({ endpoint: "https://x" })).toBe(false);
    expect(p.subscribe(null)).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "push-subscriptions.json"), "utf8"))).toEqual([sub()]);
    if (posix) expect(statSync(join(dir, "push-subscriptions.json")).mode & 0o777).toBe(0o600);
  });

  it("sends the encrypted payload to every subscription with VAPID and drops gone ones (404/410)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "push-"));
    const sent: { endpoint: string; payload: string; vapid: unknown }[] = [];
    const send = vi.fn(async (s: { endpoint: string }, payload: string, o: { vapidDetails: unknown }) => {
      sent.push({ endpoint: s.endpoint, payload, vapid: o.vapidDetails });
      if (s.endpoint.endsWith("gone")) throw Object.assign(new Error("gone"), { statusCode: 410 });
      return {};
    });
    const p = createPush({ dir, send: send as never });
    p.subscribe(sub("https://push.example/ok"));
    p.subscribe(sub("https://push.example/gone"));
    await p.send({ sessionId: "s1", title: "My session", body: "Needs input · Bash: ls" });
    expect(sent.map((s) => s.endpoint)).toEqual(["https://push.example/ok", "https://push.example/gone"]);
    expect(JSON.parse(sent[0]!.payload)).toEqual({ sessionId: "s1", title: "My session", body: "Needs input · Bash: ls" });
    expect(sent[0]!.vapid).toMatchObject({ publicKey: p.publicKey });
    expect(JSON.parse(readFileSync(join(dir, "push-subscriptions.json"), "utf8"))).toEqual([sub("https://push.example/ok")]);
  });
});

describe("desktop notification", () => {
  const evil = `a "q" 'single' ’curly’ ‘ $(touch /tmp/pwn) \`id\` %PATH% ; | & '@ "@\n- line2 <b>&amp;\u0007`;
  const fakeRun = (calls: [string, string[], object][], err?: Error): Run => (f, a, o, cb) => (calls.push([f, a, o]), cb(err ?? null));
  const sub = { endpoint: "https://push.example/abc", keys: { p256dh: "p", auth: "a" } };
  const mk = () => ({ dir: mkdtempSync(join(tmpdir(), "push-")), send: vi.fn(async () => ({})) as never });
  const pl = { sessionId: "s1", title: "My session", body: "Needs input · Bash: ls" };

  it("no subscription: send runs the command once with title and body as separate arguments", async () => {
    const calls: [string, string[], object][] = [];
    const m = mk();
    await createPush({ ...m, notify: (p) => osNotify(p, "linux", fakeRun(calls)) }).send(pl);
    expect(calls).toEqual([["notify-send", ["--app-name=agent-deck", "--", "My session", "Needs input · Bash: ls"], { timeout: 10_000, windowsHide: true }]]);
    expect(m.send).not.toHaveBeenCalled();
    expect(calls[0]![2]).not.toHaveProperty("shell");
  });

  it("a subscription: web push only, no desktop notification", async () => {
    const calls: [string, string[], object][] = [];
    const m = mk();
    const p = createPush({ ...m, notify: (x) => osNotify(x, "linux", fakeRun(calls)) });
    p.subscribe(sub);
    await p.send(pl);
    expect(m.send).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
  });

  it("createPush: a replace payload with no subscription shows no desktop notification", { tags: ["regression"] }, async () => {
    const calls: [string, string[], object][] = [];
    await createPush({ ...mk(), notify: (x) => osNotify(x, "linux", fakeRun(calls)) }).send({ ...pl, silent: true, replace: true });
    expect(calls).toEqual([]);
  });

  it("the desktop setting off: no desktop notification without a subscription; on: one; notify false still wins; a subscription ignores it (GH-158)", async () => {
    const calls: [string, string[], object][] = [];
    const notify = (x: { title: string; body: string }) => osNotify(x, "linux", fakeRun(calls));
    await createPush({ ...mk(), notify, desktop: () => false }).send(pl);
    expect(calls).toEqual([]);
    await createPush({ ...mk(), notify, desktop: () => true }).send(pl);
    expect(calls).toHaveLength(1);
    await createPush({ ...mk(), notify: false, desktop: () => true }).send(pl);
    expect(calls).toHaveLength(1);
    const m = mk();
    const p = createPush({ ...m, notify, desktop: () => false });
    p.subscribe(sub);
    await p.send(pl);
    expect(m.send).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
  });

  it("linux: text is literal argv after --", () => {
    expect(osNotifyCommand({ title: "-x", body: evil }, "linux")).toEqual(["notify-send", ["--app-name=agent-deck", "--", "-x", evil]]);
  });

  it("macOS: text is on run argv arguments after --, the script is constant", () => {
    expect(osNotifyCommand({ title: "-x", body: evil }, "darwin")).toEqual(["osascript", ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", "--", "-x", evil]]);
  });

  it("Windows: XML-escaped text, base64 inside a constant -EncodedCommand script", () => {
    const parts = (t: string, b: string) => {
      const [file, args] = osNotifyCommand({ title: t, body: b }, "win32");
      const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
      const b64 = /FromBase64String\('([A-Za-z0-9+/=]*)'\)/.exec(script)![1]!;
      return { file, head: args.slice(0, -1), script, b64, xml: Buffer.from(b64, "base64").toString("utf8") };
    };
    const r = parts("-x", evil);
    expect(r.file).toBe("powershell.exe");
    expect(r.head).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    expect(r.xml).toBe(
      "<toast><visual><binding template=\"ToastGeneric\"><text>-x</text><text>a &quot;q&quot; &apos;single&apos; ’curly’ ‘ $(touch /tmp/pwn) `id` %PATH% ; | &amp; &apos;@ &quot;@\n- line2 &lt;b&gt;&amp;amp;</text></binding></visual></toast>",
    );
    const e = parts("", "");
    expect(r.script.replace(r.b64, "")).toBe(e.script.replace(e.b64, ""));
  });

  it.each<[string, () => void]>([
    [
      "long text; the Windows command line stays under 32767 chars",
      () => {
        const x = { title: "t".repeat(500), body: '"'.repeat(10_000) };
        const [, a] = osNotifyCommand(x, "linux");
        expect(a[2]).toHaveLength(100);
        expect(a[3]).toHaveLength(500);
        expect(a[3]!.endsWith("…")).toBe(true);
        expect(osNotifyCommand(x, "win32")[1].join(" ").length).toBeLessThan(32_000);
      },
    ],
    [
      "it cuts by code point: a surrogate pair is never split",
      () => {
        const [, a] = osNotifyCommand({ title: "😀".repeat(200), body: "x".repeat(499) + "😀😀" }, "linux");
        expect(a[2]).toBe("😀".repeat(99) + "…");
        expect(a[3]).toBe("x".repeat(499) + "…");
        expect(osNotifyCommand({ title: "t", body: "x".repeat(498) + "😀😀" }, "linux")[1][3]).toBe("x".repeat(498) + "😀😀");
      },
    ],
  ])("text is clipped: %s", (_name, check) => check());


  it("a missing command (ENOENT) logs one line, is not called again, and send still resolves", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const calls: [string, string[], object][] = [];
    const err = Object.assign(new Error(`spawn notify-send ENOENT ${evil}`), { code: "ENOENT" });
    const p = createPush({ ...mk(), notify: (x) => osNotify(x, "linux", fakeRun(calls, err)) });
    await p.send(pl);
    await p.send(pl);
    expect(calls).toHaveLength(1);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0]![0])).toContain("ENOENT");
    expect(String(spy.mock.calls[0]![0])).not.toContain("touch");
    spy.mockRestore();
  });

  it("another failure logs once but later notifications are still tried", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const calls: [string, string[], object][] = [];
    const p = createPush({ ...mk(), notify: (x) => osNotify(x, "linux", fakeRun(calls, Object.assign(new Error("x"), { code: 1 }))) });
    await p.send(pl);
    await p.send(pl);
    expect(calls).toHaveLength(2);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});
