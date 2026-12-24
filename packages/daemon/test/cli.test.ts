// @module-tag user-visible
import { delimiter } from "node:path";
import { describe, expect, it } from "vitest";
import { HELP, PHONE_HINT, USAGE_HINT, isDaemonRun, parseCli, autoOpen, RESTARTED_ENV } from "../src/cli.ts";

describe("parseCli", () => {
  it("side --attach [--start]: the bridge to an SSH Side Daemon; side alone is an error and is no daemon start", () => {
    expect(parseCli(["side", "--attach"], {}, "/h")).toEqual({ kind: "attach", start: false });
    expect(parseCli(["side", "--attach", "--start"], {}, "/h")).toEqual({ kind: "attach", start: true });
    expect(parseCli(["side"], {}, "/h")).toMatchObject({ kind: "error" });
    expect(parseCli(["--side"], {}, "/h")).toMatchObject({ kind: "error" });
    expect(isDaemonRun(["side", "--attach"])).toBe(false);
  });
  it("defaults: port 4280, home root, no hostname", () => {
    const r = parseCli([], {}, "/home/u");
    expect(r).toEqual({ kind: "run", port: 4280, roots: ["/home/u"], hostname: undefined, lan: false });
  });
  it("env vars keep working", () => {
    const env = { PORT: "5000", AGENT_DECK_ROOTS: ["/a", "/b"].join(delimiter), AGENT_DECK_HOSTNAME: "m.ts.net" };
    expect(parseCli([], env, "/h")).toEqual({ kind: "run", port: 5000, roots: ["/a", "/b"], hostname: "m.ts.net", lan: false });
  });
  it("flags override env", () => {
    const r = parseCli(["--port", "6000", "--roots", "/x", "--hostname", "h", "--lan"], { PORT: "5000", AGENT_DECK_ROOTS: "/a" }, "/h");
    expect(r).toEqual({ kind: "run", port: 6000, roots: ["/x"], hostname: "h", lan: true });
    expect(parseCli([], { AGENT_DECK_LAN: "1" }, "/h")).toMatchObject({ lan: true });
  });
  it("--tailscale and its env var; conflict with a hostname", () => {
    expect(parseCli(["--tailscale"], {}, "/h")).toMatchObject({ kind: "run", tailscale: true });
    expect(parseCli([], { AGENT_DECK_TAILSCALE: "1" }, "/h")).toMatchObject({ tailscale: true });
    expect(parseCli([], {}, "/h")).not.toHaveProperty("tailscale");
    expect(parseCli(["--tailscale", "--hostname", "x"], {}, "/h")).toMatchObject({ kind: "error", message: expect.stringContaining("--tailscale sets the hostname") });
    expect(parseCli(["--tailscale"], { AGENT_DECK_HOSTNAME: "x" }, "/h").kind).toBe("error");
    expect(HELP).toContain("--tailscale");
  });
  it("says app install needs HTTPS: --lan help, and a phone hint for an HTTPS start", () => {
    expect(HELP).toMatch(/--lan[^]*app install/);
    expect(PHONE_HINT).toContain("Add to Home Screen");
    expect(PHONE_HINT).toContain("Install app");
  });
  it("help and version short-circuit; update subcommand and --no-update-check; invalid port, unknown flag and stray argument are errors", () => {
    {
      expect(parseCli(["--help"], {}, "/h").kind).toBe("help");
      expect(parseCli(["-h"], {}, "/h").kind).toBe("help");
      expect(parseCli(["--version"], {}, "/h").kind).toBe("version");
      expect(parseCli(["-v"], {}, "/h").kind).toBe("version");
    }
    {
      expect(parseCli(["update"], {}, "/h")).toEqual({ kind: "update" });
      expect(parseCli(["update", "x"], {}, "/h").kind).toBe("error");
      expect(parseCli(["--no-update-check"], {}, "/h")).toMatchObject({ kind: "run", updateCheck: false });
      expect(parseCli([], { AGENT_DECK_UPDATE_CHECK: "0" }, "/h")).toMatchObject({ updateCheck: false });
      expect(parseCli([], {}, "/h")).not.toHaveProperty("updateCheck");
    }
    {
      for (const argv of [["--port", "abc"], ["--port", "70000"], ["--nope"], ["extra"]]) expect(parseCli(argv, {}, "/h").kind).toBe("error");
      expect(parseCli([], { PORT: "x" }, "/h").kind).toBe("error");
    }
  });

  it("--no-os-notify / AGENT_DECK_OS_NOTIFY=0 turn the desktop notification off; --no-open / AGENT_DECK_OPEN=0 turn opening the browser at start off", () => {
    {
      expect(parseCli(["--no-open"], {}, "/h")).toMatchObject({ kind: "run", open: false });
      expect(parseCli([], { AGENT_DECK_OPEN: "0" }, "/h")).toMatchObject({ kind: "run", open: false });
      expect(parseCli([], {}, "/h")).not.toHaveProperty("open");
      expect(parseCli(["status", "--no-open"], {}, "/h")).toMatchObject({ kind: "error", message: expect.stringContaining("starts the daemon") });
      expect(HELP).toContain("--no-open");
    }
    {
      expect(parseCli(["--no-os-notify"], {}, "/h")).toMatchObject({ kind: "run", osNotify: false });
      expect(parseCli([], { AGENT_DECK_OS_NOTIFY: "0" }, "/h")).toMatchObject({ kind: "run", osNotify: false });
      expect(parseCli([], {}, "/h")).not.toHaveProperty("osNotify");
      expect(HELP).toContain("--no-os-notify");
    }
  });

  it("autoOpen: not after an update restart, over SSH or on a Linux without a display", () => {
    expect(autoOpen({}, "win32", false)).toBe(true);
    expect(autoOpen({}, "darwin", false)).toBe(true);
    expect(autoOpen({ DISPLAY: ":0" }, "linux", false)).toBe(true);
    expect(autoOpen({ WAYLAND_DISPLAY: "wayland-0" }, "linux", false)).toBe(true);
    expect(autoOpen({}, "linux", true)).toBe(true);
    expect(autoOpen({}, "linux", false)).toBe(false);
    expect(autoOpen({ [RESTARTED_ENV]: "1" }, "win32", false)).toBe(false);
    expect(autoOpen({ SSH_CONNECTION: "1.2.3.4 5 6.7.8.9 22", DISPLAY: ":0" }, "linux", false)).toBe(false);
    expect(autoOpen({ SSH_TTY: "/dev/pts/0" }, "darwin", false)).toBe(false);
  });



  describe("client commands (GH-147)", () => {
    it("parses each command with its flags", () => {
      expect(parseCli(["status"], {}, "/h")).toEqual({ kind: "client", cmd: "status", json: false });
      expect(parseCli(["status", "--json", "--port", "5000", "--token-file", "/t"], {}, "/h")).toEqual({ kind: "client", cmd: "status", json: true, port: 5000, tokenFile: "/t" });
      expect(parseCli(["open", "--print"], {}, "/h")).toEqual({ kind: "client", cmd: "open", json: false, print: true });
      expect(parseCli(["open", "abc"], {}, "/h")).toMatchObject({ cmd: "open", target: "abc" });
      expect(parseCli(["sessions", "--project", "/p", "--state", "needs_input"], {}, "/h")).toMatchObject({ cmd: "sessions", project: "/p", state: "needs_input" });
      expect(parseCli(["ls"], {}, "/h")).toMatchObject({ cmd: "sessions" });
      expect(parseCli(["projects"], {}, "/h")).toMatchObject({ cmd: "projects" });
      expect(parseCli(["addon", "dev", "./x"], {}, "/h")).toMatchObject({ kind: "client", cmd: "addon", addonPath: "./x" });
    });
    it.each([
      ["bogus"],
      ["new"],
      ["send"],
      ["tail"],
      ["interrupt"],
      ["doctor"],
      ["logs"],
      ["status", "x"],
      ["sessions", "x"],
      ["sessions", "--state", "nope"],
      ["status", "--port", "abc"],
      ["projects", "--archived"],
      ["sessions", "--archived"],
      ["status", "--project", "/p"],
      ["addon"],
      ["addon", "dev"],
      ["addon", "install", "/x"],
      ["addon", "dev", "/a", "/b"],
    ])("rejects %j", (...bad) => expect(parseCli(bad, {}, "/h").kind).toBe("error"));
    it("reports a reserved name as not implemented", () => {
      expect(parseCli(["new"], {}, "/h")).toMatchObject({ message: expect.stringContaining("not implemented") });
    });
    it("bare and daemon flags still start the daemon; --token-file and --json are client only", () => {
      expect(parseCli([], {}, "/h").kind).toBe("run");
      expect(parseCli(["--port", "1"], {}, "/h").kind).toBe("run");
      expect(parseCli(["--json"], {}, "/h").kind).toBe("error");
      expect(parseCli(["--token-file", "/t"], {}, "/h").kind).toBe("error");
      expect(parseCli(["update"], {}, "/h").kind).toBe("update");
    });
    it("isDaemonRun: bare start and daemon flags are daemon starts", () => {
      expect(isDaemonRun([])).toBe(true);
      expect(isDaemonRun(["--port", "5000", "--lan"])).toBe(true);
    });
    it.each([
      ["status"],
      ["update"],
      ["start"],
      ["stop"],
      ["restart"],
      ["--port", "5000", "start"],
      ["--json", "stop"],
      ["-h"],
      ["-v"],
      ["--help"],
      ["--port", "5000", "--version"],
      ["new"],
      ["ls"],
      ["--port", "4000", "status"],
      ["--json", "status"],
      ["--token-file", "f", "sessions"],
      ["--port=4000", "status"],
      ["--future-flag", "status"],
      ["--port", "4000", "--json", "open", "--print"],
    ])("isDaemonRun: %j is not a daemon start", (...a) => expect(isDaemonRun(a), a.join(" ")).toBe(false));
    // Not strict: a flag of a newer release still counts as a daemon start (an old launcher runs a newer daemon).
    it.each([["--future-flag"], ["--port", "5000", "--future-flag"], ["--port", "x"]])("isDaemonRun: %j is a daemon start", (...a) =>
      expect(isDaemonRun(a), a.join(" ")).toBe(true),
    );
    it("a command rejects daemon-only flags", () => {
      for (const f of [["--lan"], ["--roots", "/x"], ["--hostname", "h"], ["--tailscale"], ["--no-update-check"], ["--no-os-notify"]]) expect(parseCli(["status", ...f], {}, "/h"), f[0]).toMatchObject({ kind: "error", message: expect.stringContaining("starts the daemon") });
    });
  });
});

describe("lifecycle commands (start|stop|restart)", () => {
  it("start forwards the raw daemon flags, drops --json and appends --no-open once", () => {
    expect(parseCli(["start"], {}, "/h")).toEqual({ kind: "lifecycle", cmd: "start", json: false, daemonArgs: ["--no-open"] });
    expect(parseCli(["start", "--port", "5000", "--lan", "--json"], {}, "/h")).toEqual({
      kind: "lifecycle",
      cmd: "start",
      json: true,
      daemonArgs: ["--port", "5000", "--lan", "--no-open"],
    });
    expect(parseCli(["start", "--no-open", "--roots", "/a", "--hostname", "h.example.com", "--no-update-check", "--no-os-notify"], {}, "/h")).toEqual({
      kind: "lifecycle",
      cmd: "start",
      json: false,
      daemonArgs: ["--no-open", "--roots", "/a", "--hostname", "h.example.com", "--no-update-check", "--no-os-notify"],
    });
    // Flags before the command word keep working and stay in the daemon args.
    expect(parseCli(["--port", "5000", "start", "--json"], {}, "/h")).toEqual({ kind: "lifecycle", cmd: "start", json: true, daemonArgs: ["--port", "5000", "--no-open"] });
    // `--tailscale` without a hostname is fine for a background start; `--flag=value` stays as written.
    expect(parseCli(["start", "--tailscale"], {}, "/h")).toMatchObject({ kind: "lifecycle", cmd: "start", daemonArgs: ["--tailscale", "--no-open"] });
    expect(parseCli(["start", "--port=5000"], {}, "/h")).toMatchObject({ kind: "lifecycle", cmd: "start", daemonArgs: ["--port=5000", "--no-open"] });
  });

  it("start validates the daemon flags with env and saved Settings › Launcher", () => {
    expect(parseCli(["start", "--port", "abc"], {}, "/h")).toMatchObject({ kind: "error", message: expect.stringContaining("invalid port") });
    expect(parseCli(["start", "--port", "70000"], {}, "/h").kind).toBe("error");
    expect(parseCli(["start", "--tailscale", "--hostname", "x"], {}, "/h")).toMatchObject({ kind: "error", message: expect.stringContaining("--tailscale sets the hostname") });
    expect(parseCli(["start", "--hostname", "x"], { AGENT_DECK_TAILSCALE: "1" }, "/h").kind).toBe("error");
    // Saved launcher settings take part in the daemon parse, but are not expanded into the raw args.
    const saved = { port: 70000, roots: [], tailscale: false, lan: false, updateCheck: true, osNotify: true, open: true };
    expect(parseCli(["start"], {}, "/h", saved)).toMatchObject({ kind: "error", message: expect.stringContaining("invalid port") });
    const ok = { ...saved, port: 4999, tailscale: true };
    expect(parseCli(["start", "--hostname", "x.example.com"], {}, "/h", ok)).toEqual({ kind: "lifecycle", cmd: "start", json: false, daemonArgs: ["--hostname", "x.example.com", "--no-open"] });
  });

  it.each([["--force"], ["--token-file", "/t"], ["--now"], ["--print"], ["--project", "/p"], ["--state", "idle"]])(
    "start rejects the other command flag %s",
    (...f) => expect(parseCli(["start", ...f], {}, "/h"), f.join(" ")).toMatchObject({ kind: "error", message: expect.stringContaining("does not apply to 'start'") }),
  );
  it("start rejects an extra argument", () => {
    expect(parseCli(["start", "extra"], {}, "/h")).toMatchObject({ kind: "error", message: expect.stringContaining("unexpected argument") });
  });

  it("stop and restart take port, token-file, json and force", () => {
    expect(parseCli(["stop"], {}, "/h")).toEqual({ kind: "lifecycle", cmd: "stop", json: false });
    expect(parseCli(["restart"], {}, "/h")).toEqual({ kind: "lifecycle", cmd: "restart", json: false });
    expect(parseCli(["stop", "--port", "5000", "--token-file", "/t", "--json", "--force"], {}, "/h")).toEqual({
      kind: "lifecycle",
      cmd: "stop",
      json: true,
      force: true,
      port: 5000,
      tokenFile: "/t",
    });
    expect(parseCli(["restart", "--force"], {}, "/h")).toEqual({ kind: "lifecycle", cmd: "restart", json: false, force: true });
    expect(parseCli(["stop", "--port", "abc"], {}, "/h").kind).toBe("error");
    expect(parseCli(["restart", "extra"], {}, "/h")).toMatchObject({ kind: "error", message: expect.stringContaining("unexpected argument") });
  });
  describe.each(["stop", "restart"])("%s rejects daemon-only flags", (cmd) => {
    it.each([["--lan"], ["--roots", "/x"], ["--hostname", "h"], ["--tailscale"], ["--no-update-check"], ["--no-os-notify"], ["--no-open"]])(
      "%j",
      (...f) => expect(parseCli([cmd, ...f], {}, "/h"), `${cmd} ${f.join(" ")}`).toMatchObject({ kind: "error", message: expect.stringContaining("starts the daemon") }),
    );
  });
  it.each([["--now"], ["--print"], ["--project", "/p"], ["--state", "idle"]])("stop rejects the other command flag %s", (...f) =>
    expect(parseCli(["stop", ...f], {}, "/h"), f.join(" ")).toMatchObject({ kind: "error", message: expect.stringContaining("does not apply to 'stop'") }),
  );

  it("update takes --now only; it is never a daemon run and the help no longer names npm", () => {
    expect(parseCli(["update"], {}, "/h")).toEqual({ kind: "update" });
    expect(parseCli(["update", "--now"], {}, "/h")).toEqual({ kind: "update", now: true });
    expect(isDaemonRun(["update", "--now"])).toBe(false);
    expect(isDaemonRun(["--now"])).toBe(true);
    expect(HELP).toContain("agent-deck update [--now]");
    expect(HELP).not.toContain("check npm");
  });
  it.each([["--json"], ["--force"], ["--port", "5000"], ["--lan"], ["--token-file", "/t"]])("update rejects %s", (...f) =>
    expect(parseCli(["update", ...f], {}, "/h"), f.join(" ")).toMatchObject({ kind: "error", message: expect.stringContaining("does not apply to 'update'") }),
  );

  it("--force and --now are not daemon flags; --help documents the lifecycle commands", () => {
    expect(parseCli(["--force"], {}, "/h")).toMatchObject({ kind: "error", message: expect.stringContaining("--force") });
    expect(parseCli(["--now"], {}, "/h")).toMatchObject({ kind: "error", message: expect.stringContaining("--now") });
    expect(USAGE_HINT).toContain("start|stop|restart|update");
  });
  it.each(["start", "stop", "restart", "--force", "--now", "daemon.log"])("--help documents %s", (text) => expect(HELP).toContain(text));
});

describe("saved launcher options (Settings › Launcher)", () => {
  const saved = { port: 4999, roots: ["/a", "/b"], tailscale: true, lan: true, updateCheck: false, osNotify: false, open: false };
  it("saved launcher options apply with no flag or env; empty saved roots mean the home directory; client commands ignore saved options", () => {
    {
      expect(parseCli([], {}, "/h", saved)).toEqual({ kind: "run", port: 4999, roots: ["/a", "/b"], hostname: undefined, lan: true, tailscale: true, updateCheck: false, osNotify: false, open: false });
    }
    {
      expect(parseCli([], {}, "/h", { ...saved, roots: [] })).toMatchObject({ roots: ["/h"] });
    }
    {
      expect(parseCli(["status"], {}, "/h", saved)).toEqual(parseCli(["status"], {}, "/h"));
    }
  });
  it("an env var wins over a saved option", () => {
    const r = parseCli([], { PORT: "5000", AGENT_DECK_LAN: "0", AGENT_DECK_UPDATE_CHECK: "1", AGENT_DECK_ROOTS: "/e" }, "/h", saved);
    expect(r).toMatchObject({ kind: "run", port: 5000, lan: false, roots: ["/e"] });
    expect(r).not.toHaveProperty("updateCheck");
  });
  it("a flag wins over env and saved", () => {
    const r = parseCli(["--port", "6000", "--no-open", "--lan"], { AGENT_DECK_OPEN: "1" }, "/h", { ...saved, lan: false });
    expect(r).toMatchObject({ kind: "run", port: 6000, open: false, lan: true });
  });
  it("saved tailscale yields to a hostname from env; a flag tailscale still errors", () => {
    const r = parseCli([], { AGENT_DECK_HOSTNAME: "x.example.com" }, "/h", saved);
    expect(r).toMatchObject({ kind: "run", hostname: "x.example.com" });
    expect(r).not.toHaveProperty("tailscale");
    expect(parseCli(["--tailscale"], { AGENT_DECK_HOSTNAME: "x.example.com" }, "/h", saved)).toMatchObject({ kind: "error" });
  });
  it("the LAN hint of Settings › Launcher matches --help", async () => {
    const { default: en } = await import("../../web/src/i18n/en/settings.ts");
    const help = HELP.replace(/\s+/g, " ");
    for (const [key, flag] of [["lan", "--lan"]] as const) {
      const hint = (en as unknown as Record<string, string>)[`settings.row.launcher.${key}.hint`]!.replace(` (${flag}).`, "");
      expect(help).toContain(hint[0]!.toLowerCase() + hint.slice(1));
    }
  });
});
