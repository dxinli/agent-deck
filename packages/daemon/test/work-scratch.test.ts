// @module-tag user-visible
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  listScratchTicketFiles,
  listSpecs,
  parseAcceptance,
  parseBlockedBy,
  readSpec,
  scratchRootOf,
  scratchTicketDetail,
  scratchTicketSummaries,
  setTicketCheckbox,
  setTicketStatus,
} from "../src/work-scratch.ts";

const dirs: string[] = [];
const tempProject = () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-deck-work-"));
  dirs.push(dir);
  mkdirSync(join(dir, ".scratch", "login-flow", "issues"), { recursive: true });
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const TICKET = `# 01: Add the login form

**What to build:** One vertical slice.

**Blocked by:** 02

**Status:** ready-for-agent

- [ ] Email field
- [x] Password field
`;

describe("work-scratch specs", () => {
  it("lists and reads .scratch/<slug>/spec.md", () => {
    const cwd = tempProject();
    writeFileSync(join(cwd, ".scratch", "login-flow", "spec.md"), "# Login flow\n\nBody.\n");
    const root = scratchRootOf(cwd)!;
    const specs = listSpecs(root);
    expect(specs).toHaveLength(1);
    const spec = specs[0]!;
    expect(spec).toMatchObject({ source: "scratch", slug: "login-flow", title: "Login flow" });
    if (spec.source !== "scratch") return;
    expect(readSpec(root, spec.path)).toMatchObject({ source: "scratch", markdown: "# Login flow\n\nBody.\n" });
  });

  it("refuses a .scratch that is a symlink", () => {
    const cwd = tempProject();
    const outside = mkdtempSync(join(tmpdir(), "agent-deck-work-out-"));
    dirs.push(outside);
    rmSync(join(cwd, ".scratch"), { recursive: true, force: true });
    symlinkSync(outside, join(cwd, ".scratch"));
    expect(scratchRootOf(cwd)).toBeUndefined();
  });
});

describe("work-scratch tickets", () => {
  it("parses status, blockers, acceptance and frontier", () => {
    const cwd = tempProject();
    writeFileSync(join(cwd, ".scratch", "login-flow", "issues", "01-login-form.md"), TICKET);
    writeFileSync(join(cwd, ".scratch", "login-flow", "issues", "02-api.md"), "# 02: API\n\n**Status:** resolved\n\n- [x] Done\n");
    const tickets = scratchTicketSummaries(scratchRootOf(cwd)!);
    const one = tickets.find((t) => t.id === "login-flow/01")!;
    const two = tickets.find((t) => t.id === "login-flow/02")!;
    expect(parseBlockedBy(TICKET)).toEqual(["02"]);
    expect(parseAcceptance(TICKET)).toEqual([
      { index: 0, text: "Email field", checked: false },
      { index: 1, text: "Password field", checked: true },
    ]);
    expect(one).toMatchObject({ title: "Add the login form", status: "ready-for-agent", blocked: false, frontier: true });
    expect(two).toMatchObject({ status: "resolved", completed: true, frontier: false });
    expect(scratchTicketDetail(scratchRootOf(cwd)!, "login-flow/01")?.acceptance).toHaveLength(2);
  });

  it("marks a ticket blocked while its blocker is open and unclaimed while claimed", () => {
    const cwd = tempProject();
    writeFileSync(join(cwd, ".scratch", "login-flow", "issues", "01-blocks.md"), "# 01: Blocks\n\n**Status:** ready-for-agent\n");
    writeFileSync(join(cwd, ".scratch", "login-flow", "issues", "02-blocked.md"), TICKET.replace("**Status:** ready-for-agent", "**Status:** claimed"));
    const tickets = scratchTicketSummaries(scratchRootOf(cwd)!);
    const two = tickets.find((t) => t.id === "login-flow/02")!;
    expect(two.blocked).toBe(true);
    expect(two.claimed).toBe(true);
    expect(two.frontier).toBe(false);
  });

  it("writes status and acceptance checkboxes without replacing the body", () => {
    expect(setTicketStatus(TICKET, "claimed")).toContain("**Status:** claimed");
    expect(setTicketStatus("# 01: New\n\nBody\n", "claimed")).toContain("# 01: New\n\nStatus: claimed");
    const toggled = setTicketCheckbox(TICKET, 0, true)!;
    expect(toggled).toContain("- [x] Email field");
    expect(toggled).toContain("- [x] Password field");
    expect(setTicketCheckbox(TICKET, 9, true)).toBeUndefined();
  });

  it("lists one file per ticket, sorted by number", () => {
    const cwd = tempProject();
    writeFileSync(join(cwd, ".scratch", "login-flow", "issues", "02-api.md"), "# 02: API\n");
    writeFileSync(join(cwd, ".scratch", "login-flow", "issues", "01-login.md"), "# 01: Login\n");
    const files = listScratchTicketFiles(scratchRootOf(cwd)!);
    expect(files.map((f) => f.id)).toEqual(["01", "02"]);
  });
});
