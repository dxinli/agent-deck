// @module-tag user-visible
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ROUTES, routeOf } from "./side-routes.ts";

/** The `type` literals of the `ClientMessage` union in wire.ts (comments stripped; one member may name several types). */
function clientTypes(): string[] {
  const src = readFileSync(new URL("../../protocol/src/wire.ts", import.meta.url), "utf8");
  const start = src.indexOf("export type ClientMessage =");
  const body = src.slice(start, src.indexOf("\n);", start)).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return [...body.matchAll(/\{\s*type:\s*((?:"[^"]+"\s*\|?\s*)+)[;}]/g)].flatMap((m) => [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!));
}

describe("Hub routing table", () => {
  it("every ClientMessage type has a routing class", () => {
    expect(clientTypes().sort()).toEqual(Object.keys(ROUTES).sort());
  });
  it("mcp.cancelAuth routes to the project's Side like the other MCP dialog messages", () => {
    expect(routeOf("mcp.cancelAuth")).toEqual({ by: "path" });
  });
  it("fs.outside stays on the Hub: a forwarded request would look local to a Side (GH-1112)", () => {
    expect(routeOf("fs.outside")).toEqual({ by: "hub" });
  });
  it("workflow.action stays on the Hub: Workflow runs create/reuse Hub TUI Sessions", () => {
    expect(routeOf("workflow.action")).toEqual({ by: "hub" });
  });
  it("daemon.stop and daemon.restart stay on the Hub that owns the daemon", () => {
    expect(routeOf("daemon.stop")).toEqual({ by: "hub" });
    expect(routeOf("daemon.restart")).toEqual({ by: "hub" });
  });
  it("databases.list, databases.connection and databases.forget follow the target side; absent/local is the Hub", { tags: ["contract"] }, () => {
    for (const t of ["databases.list", "databases.connection", "databases.forget"]) expect(routeOf(t)).toEqual({ by: "named" });
  });
  it("session.list pulls one target: routed by its optional side, never fanned out", { tags: ["contract"] }, () => {
    expect(routeOf("session.list")).toEqual({ by: "named" });
  });
  it("TUI routes follow their owning Side: create by path, session actions by owner, transcript reads by session or path", { tags: ["contract"] }, () => {
    expect(routeOf("tui.create")).toEqual({ by: "path" });
    for (const t of ["tui.handoff", "tui.handoffs", "tui.handoffDeliver", "tui.handoffDismiss"]) expect(routeOf(t), t).toEqual({ by: "session" });
    for (const t of ["tui.attach", "tui.detach", "tui.restart", "tui.close", "tui.rename", "tui.delete", "tui.imagePaste"]) expect(routeOf(t)).toEqual({ by: "session" });
    for (const t of ["tui.transcript", "tui.transcriptPrompts", "tui.context"]) expect(routeOf(t)).toEqual({ by: "sessionOrPath" });
    // Media URLs are re-signed and proxied by the Hub (ADR-0048): the side resolves the image, the hub streams the bytes.
    for (const t of ["tui.image", "tui.transcriptMedia"]) expect(routeOf(t)).toEqual({ by: "sessionOrPath", onSide: "media" });
    // An uploaded session image lives on the machine that owns the session (Side image paste only accepts its own uploads).
    expect(routeOf("fs.upload")).toEqual({ by: "sessionOrPath" });
  });
  it("workbench Files / Git / Work requests route by path (explicit side first), media and preview by their Side hooks", { tags: ["contract"] }, () => {
    for (const t of [
      "fs.list", "fs.search", "fs.grep", "fs.replace", "fs.replaceUndo", "fs.read", "fs.write", "fs.create", "fs.rename", "fs.delete", "fs.walk",
      "fs.readChunk", "fs.writeChunk", "fs.duplicate",
      "history.list", "history.read", "history.restore", "history.rename", "history.delete", "history.create",
      "git.status", "git.refs", "git.repos", "git.log", "git.commit", "git.fileAt", "git.blame", "git.diff", "git.fetch", "git.branch", "git.push",
      "git.commitFiles", "git.rollbackPreview", "git.rollback", "git.rollbackHunk", "git.merge", "git.rebase", "git.continue", "git.abort",
      "git.branchCreate", "git.checkout", "git.stashList", "git.stashPush", "git.stashApply", "git.stashPop", "git.stashDrop", "git.commitMessage",
      "git.commitMessageCancel", "git.pull",
      "worktree.create", "worktree.branches", "worktree.pr", "worktree.status", "worktree.cached", "worktree.cancel", "worktree.remove",
      "work.list", "spec.list", "spec.read", "tickets.list", "tickets.read", "tickets.update", "artifact.list",
    ]) expect(routeOf(t), t).toEqual({ by: "path" });
    expect(routeOf("fs.copy")).toEqual({ by: "named" });
    expect(routeOf("fs.watch")).toEqual({ by: "fanOut" });
    expect(routeOf("fs.media")).toEqual({ by: "path", onSide: "media" });
    expect(routeOf("fs.htmlPreview")).toEqual({ by: "path", onSide: "page" });
    expect(routeOf("fs.openExternal")).toEqual({ by: "path", onSide: "openApp" });
  });
  it("terminal routes follow their owning Side: create/list by folder, terminal actions by ownership (explicit side first)", { tags: ["contract"] }, () => {
    expect(routeOf("terminal.create")).toEqual({ by: "path" });
    expect(routeOf("terminal.list")).toEqual({ by: "path" });
    for (const t of ["terminal.attach", "terminal.detach", "terminal.input", "terminal.resize", "terminal.close"]) expect(routeOf(t)).toEqual({ by: "terminal" });
  });
  it("addons stay on the Hub: list, install and approval are never forwarded to a Side", { tags: ["contract"] }, () => {
    for (const t of ["addons.list", "addons.install", "addons.discover", "addons.approve", "addons.setEnabled", "addons.uninstall", "addons.update"]) expect(routeOf(t)).toEqual({ by: "hub" });
  });
  it("Provider apply preview and apply stay on the Hub and never forward to a Side", { tags: ["contract"] }, () => {
    for (const t of ["provider.preview", "provider.apply"]) expect(routeOf(t)).toEqual({ by: "hub" });
  });
  it("Settings Side discovery and management stay on the Hub, never forwarded to a Side", () => {
    for (const t of ["side.discover", "side.check", "side.list", "side.remove", "side.start", "side.updateRemote", "side.prefs", "ssh.add"]) expect(routeOf(t)).toEqual({ by: "hub" });
  });
  it("an unknown or malformed type is routed by `side` only", () => {
    for (const t of ["nope", undefined, 7, "__proto__", "constructor", "toString"]) expect(routeOf(t)).toEqual({ by: "named" });
  });
});
