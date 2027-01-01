// @module-tag user-visible
// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { SideInfo } from "@agent-deck/protocol";
import { defaultTarget, fromMnt, fromWslUnc, kindsOf, loadSidebarSide, localHostname, localIsWindows, machineSideOf, SIDEBAR_SIDE_KEY, saveSidebarSide, sideKind, sideLookup, sideName, sideNameOf, sideStatus, sideTitle, usableSides } from "./side-info.ts";

it("reads a WSL path written the Windows way as its distro's POSIX path", () => {
  expect(fromWslUnc("\\\\wsl.localhost\\Ubuntu\\home\\me")).toEqual({ side: "wsl:Ubuntu", path: "/home/me" });
  expect(fromWslUnc("\\\\wsl$\\Debian")).toEqual({ side: "wsl:Debian", path: "/" });
  expect(fromWslUnc("C:\\Users")).toBeUndefined();
});

it("maps a /mnt drive folder to its Windows path", () => {
  expect(fromMnt("/mnt/c/Users/me/proj")).toBe("C:\\Users\\me\\proj");
  expect(fromMnt("/mnt/d")).toBe("D:\\");
  expect(fromMnt("/mnt/data/x")).toBeUndefined();
  expect(fromMnt("/home/me")).toBeUndefined();
});

it("labels cwds only when there is more than one side", () => {
  const sides = [{ id: "local", label: "Windows", state: "ready" as const }, { id: "wsl:Ubuntu", label: "WSL: Ubuntu", state: "ready" as const }];
  const l = sideLookup(sides, { "/home/me/p": "wsl:Ubuntu" });
  expect([l.label("/home/me/p"), l.label("C:\\p")]).toEqual(["WSL: Ubuntu", "This machine (Hub)"]);
  expect([l.badge("/home/me/p")?.short, l.badge("C:\\p")?.short]).toEqual(["WSL", "Hub"]);
  const two = sideLookup([...sides, { id: "wsl:Debian", label: "WSL: Debian", state: "off" }], { "/home/me/p": "wsl:Ubuntu" });
  expect(two.badge("/home/me/p")).toEqual({ label: "WSL: Ubuntu", short: "Ubuntu" });
  expect(sideLookup(undefined).label("C:\\p")).toBeUndefined();
  expect(sideLookup([sides[0]!]).label("C:\\p")).toBeUndefined();
});

it("short badges: Docker or the container name, WSL counted on its own, local by its label", () => {
  const local = { id: "local", label: "Windows", state: "ready" as const };
  const wsl = { id: "wsl:Ubuntu", label: "WSL: Ubuntu", state: "ready" as const };
  const dev = { id: "docker:dev", label: "Docker: dev", state: "ready" as const };
  const cwds = { "/a": "wsl:Ubuntu", "/b": "docker:dev", "/c": "docker:api" };
  const one = sideLookup([local, wsl, dev], cwds);
  expect([one.badge("C:\\p")?.short, one.badge("/a")?.short, one.badge("/b")?.short]).toEqual(["Hub", "WSL", "Docker"]);
  const two = sideLookup([local, wsl, dev, { id: "docker:api", label: "Docker: api", state: "off" as const }], cwds);
  expect([two.badge("/b")?.short, two.badge("/c")?.short, two.badge("/a")?.short]).toEqual(["dev", "api", "WSL"]);
  const linux = [{ id: "local", label: "Linux", state: "ready" as const }, dev];
  expect(sideLookup(linux, cwds).badge("/home/me")?.short).toBe("Hub");
  expect([localIsWindows([local, wsl]), localIsWindows(linux)]).toEqual([true, false]);
});

const S = (id: string, label: string, state: SideInfo["state"] = "ready"): SideInfo => ({ id, label, state });

it("splits sides into kinds and names them without the prefix", () => {
  expect(["local", "wsl:Ubuntu", "docker:cui-node"].map(sideKind)).toEqual(["local", "wsl", "docker"]);
  expect([sideName(S("docker:cui-node", "Docker: cui-node")), sideName(S("wsl:Ubuntu", "WSL: Ubuntu")), sideName(S("local", "Windows"))]).toEqual(["cui-node", "Ubuntu", "Windows"]);
  const local = S("local", "Linux");
  expect(kindsOf([local])).toEqual(["local"]);
  expect(kindsOf([local], "down")).toEqual(["local", "docker"]);
  expect(kindsOf([local, S("docker:a", "Docker: a"), S("docker:b", "Docker: b")])).toEqual(["local", "docker"]);
  expect(kindsOf([local, S("docker:a", "Docker: a"), S("wsl:U", "WSL: U")])).toEqual(["local", "wsl", "docker"]);
});

it("picks the side a kind opens on: remembered, else a ready distro; never an unpicked container", () => {
  const sides = [S("local", "Windows"), S("wsl:A", "WSL: A", "off"), S("wsl:B", "WSL: B"), S("docker:x", "Docker: x"), S("docker:y", "Docker: y", "off")];
  expect(defaultTarget("wsl", sides, "wsl:A")?.id).toBe("wsl:A");
  expect(defaultTarget("wsl", sides, "wsl:gone")?.id).toBe("wsl:B");
  expect(defaultTarget("wsl", [S("local", "Windows"), S("wsl:A", "WSL: A", "off")])?.id).toBe("wsl:A");
  expect(defaultTarget("docker", sides)).toBeUndefined();
  expect(defaultTarget("docker", sides, "docker:y")?.id).toBe("docker:y");
  expect(defaultTarget("docker", sides, "docker:gone")).toBeUndefined();
});

describe("sideStatus", () => {
  const side = (o: object): SideInfo => ({ id: "wsl:U", label: "WSL: U", state: "off", ...o }) as SideInfo;
  it("says what a side that is not ready does, with its action", () => {
    expect(sideStatus(undefined)).toBeUndefined();
    expect(sideStatus(side({ state: "ready" }))).toBeUndefined();
    expect(sideStatus({ id: "local", label: "Windows", state: "ready" })).toBeUndefined();
    expect(sideStatus(side({ state: "starting" }))).toEqual({ text: "Starting…" });
    expect(sideStatus(side({ state: "reconnecting" }))).toEqual({ text: "Reconnecting…" });
    expect(sideStatus(side({ state: "error", message: "WSL: U stopped (exit code 1). Retry to start it again." }))).toEqual({ text: "WSL: U stopped (exit code 1). Retry to start it again.", action: "retry" });
    expect(sideStatus(side({ state: "off", update: true }))).toEqual({ text: "Needs an update", action: "update" });
    expect(sideStatus(side({ state: "off" }))).toEqual({ text: "Not running", action: "retry" });
    expect(sideStatus(side({ state: "off", message: "The remote Hub has ended." }))).toEqual({ text: "The remote Hub has ended.", action: "retry" });
  });
  it("an SSH Side whose remote Daemon runs another build says update pending, with no action; a Side with a message shows it with Retry", () => {
    expect(sideStatus(side({ id: "ssh:box", state: "ready", updatePending: true }))).toEqual({ text: "Update pending: updates when nothing runs" });
    expect(sideStatus(side({ id: "ssh:box", state: "ready" }))).toBeUndefined();
    const msg = "SSH: box stopped. Retry to start it again.";
    expect(sideStatus(side({ id: "ssh:box", state: "off", message: msg }))).toEqual({ text: msg, action: "retry" });
  });
  it("a version mismatch says so: Update action when the remote is older, none when this Hub is older", () => {
    const m = (remoteOlder: boolean) => side({ id: "ssh:box", state: "error", mismatch: { local: "2.0.0", remote: "1.0.0", localSchema: [2, 2] as [number, number], remoteOlder } });
    expect(sideStatus(m(true))).toEqual({ text: "Agent Deck 1.0.0 there, 2.0.0 here: they cannot work together.", action: "updateRemote" });
    const newer = sideStatus(m(false));
    expect(newer?.action).toBeUndefined();
    expect(newer?.text).not.toBe(sideStatus(m(true))?.text);
  });
});

it("SSH sides: kind, name, chip order, short badge (alias when several), opens on none until picked", () => {
  expect(sideKind("ssh:box")).toBe("ssh");
  expect(sideName(S("ssh:box", "SSH: box"))).toBe("box");
  const local = S("local", "Linux");
  expect(kindsOf([local, S("ssh:a", "SSH: a"), S("docker:d", "Docker: d"), S("wsl:U", "WSL: U")])).toEqual(["local", "wsl", "docker", "ssh"]);
  expect(kindsOf([local], "ok")).toEqual(["local", "docker"]);
  expect(kindsOf([local], undefined, true)).toEqual(["local", "ssh"]);
  expect(kindsOf([local])).toEqual(["local"]);
  const sides = [local, S("ssh:a", "SSH: a", "off"), S("ssh:b", "SSH: b", "off")];
  expect(defaultTarget("ssh", sides)).toBeUndefined();
  expect(defaultTarget("ssh", sides, "ssh:b")?.id).toBe("ssh:b");
  const cwds = { "/a": "ssh:a" };
  expect(sideLookup([local, S("ssh:a", "SSH: a")], cwds).badge("/a")?.short).toBe("SSH");
  expect(sideLookup(sides, cwds).badge("/a")?.short).toBe("a");
  // GH-515: a custom name and icon apply to an SSH Side like any other.
  const l = sideLookup([local, S("ssh:a", "SSH: a")], cwds, { "ssh:a": { name: "Lab", icon: "🧪" } });
  expect(l.badge("/a")).toEqual({ label: "Lab", short: "Lab", icon: "🧪" });
  expect(sideNameOf(S("ssh:a", "SSH: a"), { "ssh:a": { name: "Lab" } })).toBe("Lab");
  expect(sideNameOf(S("ssh:a", "SSH: a"), {})).toBe("a");
});

it("a custom side name replaces label and short, the icon is returned, the Windows short form stays without a name (GH-515)", () => {
  const sides = [{ id: "local", label: "Windows", state: "ready" as const }, { id: "wsl:Ubuntu", label: "WSL: Ubuntu", state: "ready" as const }];
  const cwds = { "/home/me/p": "wsl:Ubuntu" };
  const l = sideLookup(sides, cwds, { "wsl:Ubuntu": { name: "Dev box", icon: "🐧" }, local: { icon: "💻" } });
  expect(l.badge("/home/me/p")).toEqual({ label: "Dev box", short: "Dev box", icon: "🐧" });
  expect(l.label("/home/me/p")).toBe("Dev box");
  expect(l.badge("C:\\p")).toEqual({ label: "This machine (Hub)", short: "Hub", icon: "💻" });
  expect(sideLookup(sides, cwds).badge("C:\\p")).toEqual({ label: "This machine (Hub)", short: "Hub" });
  expect(sideTitle(sides[1]!, { "wsl:Ubuntu": { name: "Dev box" } })).toBe("Dev box");
  expect(sideTitle(sides[1]!, {})).toBe("WSL: Ubuntu");
  expect(sideNameOf(sides[1]!, { "wsl:Ubuntu": { name: "Dev box" } })).toBe("Dev box");
  expect(sideNameOf(sides[1]!, { "wsl:Ubuntu": { icon: "🐧" } })).toBe("Ubuntu");
});

describe("sideStatus", () => {
  it("sideStatus keeps the details out of the text", { tags: ["regression"] }, () => {
    expect(sideStatus({ id: "ssh:b", label: "SSH: b", state: "error", message: "Failed.\nnpm ERR!" })).toEqual({ text: "Failed.", details: "npm ERR!", action: "retry" });
  });
});

it("looks up titles and badges by Side id, including unknown ids", () => {
  const local = S("local", "Linux");
  const wsl = S("wsl:Ubuntu", "WSL: Ubuntu");
  const docker = S("docker:api", "Docker: api");
  const ssh = S("ssh:box", "SSH: box", "off");
  const names = { "wsl:Ubuntu": { name: "Dev box", icon: "🐧" }, "docker:api": { name: "API" }, "ssh:box": { icon: "🔐" } };
  const one = sideLookup([local], {}, names);
  expect(one.labelOf("local")).toBeUndefined();
  expect(one.badgeOf("local")).toBeUndefined();
  expect(one.titleOf("local")).toBe("This machine (Hub)");
  expect(one.titleOf("missing")).toBeUndefined();
  expect(one.ofId("local")?.id).toBe("local");

  const many = sideLookup([local, wsl, docker, ssh, S("docker:web", "Docker: web"), S("ssh:other", "SSH: other"), S("wsl:Debian", "WSL: Debian")], {}, names);
  expect(many.titleOf("wsl:Ubuntu")).toBe("Dev box");
  expect(many.labelOf("wsl:Ubuntu")).toBe("Dev box");
  expect(many.badgeOf("wsl:Ubuntu")).toEqual({ label: "Dev box", short: "Dev box", icon: "🐧" });
  expect(many.badgeOf("docker:api")).toEqual({ label: "API", short: "API" });
  expect(many.badgeOf("ssh:box")).toEqual({ label: "SSH: box", short: "box", icon: "🔐" });
  expect(many.ofId("missing")).toBeUndefined();
  expect(many.labelOf("missing")).toBeUndefined();
  expect(many.badgeOf("missing")).toBeUndefined();
  expect(many.titleOf("missing")).toBeUndefined();
});

describe("normal selector targets (ADR-0048)", () => {
  it("offers this Hub and ready Configured Sides only; blocked, offline and missing Sides stay out; local hostname is a hint", () => {
    const local = { id: "local", label: "Linux", state: "ready" as const, hostname: "hubbox" };
    const sides: SideInfo[] = [
      local,
      { id: "wsl:ready", label: "WSL: ready", state: "ready" },
      { id: "wsl:off", label: "WSL: off", state: "off" },
      { id: "docker:blocked", label: "Docker: blocked", state: "ready", blocked: { reason: "tmux_missing", message: "no tmux" } },
      { id: "ssh:missing", label: "SSH: missing", state: "ready", missing: true },
    ];
    expect(usableSides(sides).map((s) => s.id)).toEqual(["local", "wsl:ready"]);
    expect(usableSides(undefined)).toEqual([]);
    expect(localHostname(sides)).toBe("hubbox");
    expect(localHostname(undefined)).toBeUndefined();
  });
});

it("sideStatus shows a blocked reason with Retry (Settings only)", () => {
  expect(sideStatus({ id: "wsl:U", label: "WSL: U", state: "off", blocked: { reason: "cli_missing", message: "No supported CLI (claude, codex or pi) is installed." } })).toEqual({
    text: "No supported CLI (claude, codex or pi) is installed.",
    action: "retry",
  });
});

describe("machine Side resolution (ADR 0015)", () => {
  it("resolves current Session Side -> new-session project Side -> Hub", () => {
    const sideOf = (cwd: string) => (cwd === "/wsl/proj" ? "wsl:Ubuntu" : "local");
    expect(machineSideOf({ shownCwd: "/wsl/proj", draftCwd: "/other", sideOf })).toBe("wsl:Ubuntu");
    expect(machineSideOf({ draftCwd: "/wsl/proj", sideOf })).toBe("wsl:Ubuntu");
    expect(machineSideOf({ sideOf })).toBe("local");
  });

  it("prefers the active tab's owning side over the cwd lookup (ADR-0048)", () => {
    const sideOf = () => "local";
    expect(machineSideOf({ shownCwd: "/p/local", shownSide: "wsl:Ubuntu", draftCwd: "/p/local", sideOf })).toBe("wsl:Ubuntu");
    expect(machineSideOf({ shownCwd: "/srv/ubuntu", shownSide: "local", sideOf })).toBe("local");
  });
});

describe("sidebar Side selector storage (ADR-0048)", () => {
  it("defaults to this Hub, remembers the choice under its own key and never touches Open Project's side key", () => {
    localStorage.clear();
    localStorage.setItem("agent-deck.side", "ssh:kept");
    expect(loadSidebarSide()).toBe("local");
    saveSidebarSide("wsl:Ubuntu");
    expect(loadSidebarSide()).toBe("wsl:Ubuntu");
    expect(localStorage.getItem(SIDEBAR_SIDE_KEY)).toBe("wsl:Ubuntu");
    expect(localStorage.getItem("agent-deck.side")).toBe("ssh:kept");
    saveSidebarSide("local");
    expect(loadSidebarSide()).toBe("local");
    localStorage.clear();
  });
});
