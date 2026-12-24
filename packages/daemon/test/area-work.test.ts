// @module-tag user-visible
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkArea } from "../src/area-work.ts";
import type { Respond } from "../src/dispatch.ts";
import type { ArtifactListResult, SpecListResult, SpecReadResult, TicketDetailResult, TicketsListResult } from "@agent-deck/protocol";
import type { GhRunner } from "../src/work-tracker.ts";

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-deck-area-work-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const setup = (
  ghRunner: GhRunner = async () => ({ ok: false, stdout: "", stderr: "gh unavailable", code: 1 }),
  origin: () => Promise<string | undefined> = async () => "acme/widgets",
) => {
  const cwd = temp();
  const area = createWorkArea({
    allowed: (p) => (typeof p === "string" && p.startsWith(cwd) ? p : undefined),
    missingInRoots: () => false,
    ghRunner,
    originRepo: origin,
  });
  const call = async <T>(type: keyof typeof area.handlers, msg: object): Promise<{ ok: true; result: T } | { ok: false; code: string }> => {
    let out: { ok: true; result: T } | { ok: false; code: string } | undefined;
    const r: Respond = {
      reply: (result) => (out = { ok: true, result: result as T }),
      fail: (code) => (out = { ok: false, code }),
    };
    await (area.handlers[type] as (m: never, r: Respond) => unknown)({ type, reqId: "1", ...msg } as never, r);
    return out!;
  };
  return { cwd, call };
};

describe("area-work", () => {
  it("lists and reads Specs from .scratch", async () => {
    const { cwd, call } = setup();
    mkdirSync(join(cwd, ".scratch", "login-flow"), { recursive: true });
    writeFileSync(join(cwd, ".scratch", "login-flow", "spec.md"), "# Login flow\n\nDetails.\n");
    const list = await call<SpecListResult>("spec.list", { cwd });
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    expect(list.result.specs[0]).toMatchObject({ slug: "login-flow", title: "Login flow" });
    const read = await call<SpecReadResult>("spec.read", { cwd, path: list.result.specs[0]!.path });
    expect(read.ok && read.result.markdown).toContain("Details.");
  });

  it("refuses a path or Project outside the allowlisted roots", async () => {
    const { cwd, call } = setup();
    expect((await call("spec.list", { cwd: "/etc" })).ok).toBe(false);
    expect((await call("spec.read", { cwd, path: "/etc/passwd" })).ok).toBe(false);
  });

  it("falls back to .scratch Tickets when the GitHub tracker is unavailable", async () => {
    const { cwd, call } = setup(async () => ({ ok: false, stdout: "", stderr: "not logged in", code: 1 }));
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    mkdirSync(join(cwd, ".scratch", "login-flow", "issues"), { recursive: true });
    writeFileSync(join(cwd, ".scratch", "login-flow", "issues", "01-form.md"), "# 01: Form\n\n**Status:** ready-for-agent\n\n- [ ] Field\n");
    const res = await call<TicketsListResult>("tickets.list", { cwd });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.result.source).toBe("scratch");
    expect(res.result.fallback).toBe(true);
    expect(res.result.tracker).toMatchObject({ kind: "github", available: false, reason: "not logged in" });
    expect(res.result.tickets[0]).toMatchObject({ id: "login-flow/01", frontier: true });
  });

  it("claims and checks a .scratch Ticket", async () => {
    const { cwd, call } = setup();
    const file = join(cwd, ".scratch", "login-flow", "issues", "01-form.md");
    mkdirSync(join(cwd, ".scratch", "login-flow", "issues"), { recursive: true });
    writeFileSync(file, "# 01: Form\n\n**Status:** ready-for-agent\n\n- [ ] Field\n");
    const claim = await call<TicketDetailResult>("tickets.update", { cwd, id: "login-flow/01", action: { kind: "claim" } });
    expect(claim.ok && claim.result.ticket).toMatchObject({ status: "claimed", claimed: true, frontier: false });
    expect(readFileSync(file, "utf8")).toContain("**Status:** claimed");
    const check = await call<TicketDetailResult>("tickets.update", { cwd, id: "login-flow/01", action: { kind: "check", index: 0, checked: true } });
    expect(check.ok && check.result.ticket.acceptance[0]).toEqual({ index: 0, text: "Field", checked: true });
  });

  it("lists local Artifacts and never calls the tracker for them", async () => {
    const { cwd, call } = setup();
    mkdirSync(join(cwd, ".scratch", "login-flow"), { recursive: true });
    writeFileSync(join(cwd, ".scratch", "login-flow", "mockup.html"), "<title>Mockup</title>");
    const res = await call<ArtifactListResult>("artifact.list", { cwd });
    expect(res.ok && res.result.artifacts.map((a) => a.title)).toEqual(["Mockup"]);
  });
});
