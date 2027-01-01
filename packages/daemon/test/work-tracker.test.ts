// @module-tag user-visible
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  claimGithubTicket,
  closeGithubTicket,
  detectTracker,
  editGithubTicket,
  ghFailureStderr,
  listGithubSpecs,
  listGithubTickets,
  listGithubWork,
  runGh,
  readGithubTicket,
  repoFromUrl,
  setGithubTicketStatus,
  type GhRunner,
} from "../src/work-tracker.ts";

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-deck-tracker-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const fakeGh = (handler: (args: string[]) => { ok: boolean; stdout: string; stderr: string }): GhRunner => async (args) => {
  const r = handler(args);
  return { ...r, code: r.ok ? 0 : 1 };
};

describe("work-tracker detection", () => {
  it("detects GitHub and local Markdown trackers from docs/agents/issue-tracker.md", () => {
    const cwd = temp();
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use the `gh` CLI. `gh issue list`");
    expect(detectTracker(cwd)).toBe("github");
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Issues live as markdown files in `.scratch/`.");
    expect(detectTracker(cwd)).toBe("local");
    rmSync(join(cwd, "docs"), { recursive: true, force: true });
    expect(detectTracker(cwd)).toBe("none");
  });

  it("parses owner/repo from GitHub HTTPS, SSH and scp-like remotes, and ignores other hosts", () => {
    expect(repoFromUrl("https://github.com/acme/widgets.git")).toBe("acme/widgets");
    expect(repoFromUrl("https://github.com/acme/widgets/")).toBe("acme/widgets");
    expect(repoFromUrl("git@github.com:acme/widgets.git")).toBe("acme/widgets");
    expect(repoFromUrl("ssh://git@github.com/acme/widgets")).toBe("acme/widgets");
    expect(repoFromUrl("git://github.com/acme/widgets.git")).toBe("acme/widgets");
    expect(repoFromUrl("https://example.com/not/github")).toBeUndefined();
    expect(repoFromUrl("git@gitlab.com:acme/widgets.git")).toBeUndefined();
  });

  it("resolves the origin repository from the checkout, never hardcoded", async () => {
    const cwd = temp();
    const listed = await listGithubTickets(cwd, fakeGh(() => ({ ok: true, stdout: "[]", stderr: "" })), async () => "acme/widgets");
    expect(listed).toMatchObject({ ok: true, repo: "acme/widgets" });
    const none = await listGithubTickets(cwd, fakeGh(() => ({ ok: true, stdout: "[]", stderr: "" })), async () => undefined);
    expect(none).toMatchObject({ ok: false, reason: expect.stringContaining("origin") });
  });
});

describe("work-tracker GitHub provider", () => {
  it("uses native blockedBy dependencies and falls back to Blocked by when they are unavailable", async () => {
    const cwd = temp();
    const issues = [
      { number: 1, title: "First", body: "", labels: [{ name: "ready-for-agent" }], assignees: [], state: "OPEN", blockedBy: { nodes: [], totalCount: 0 } },
      { number: 2, title: "Second", body: "**Blocked by:** 3", labels: [], assignees: [], state: "OPEN", blockedBy: { nodes: [], totalCount: 0 } },
      {
        number: 3,
        title: "Third",
        body: "",
        labels: [],
        assignees: [],
        state: "OPEN",
        blockedBy: {
          nodes: [
            { number: 4, state: "OPEN" },
            { number: 5, state: "CLOSED" },
          ],
          totalCount: 2,
        },
      },
    ];
    const calls: string[][] = [];
    const gh = fakeGh((args) => {
      calls.push(args);
      return { ok: true, stdout: JSON.stringify(issues), stderr: "" };
    });
    const res = await listGithubTickets(cwd, gh, async () => "acme/widgets");
    expect(calls).toHaveLength(1);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.tickets[0]).toMatchObject({ id: "1", frontier: true, status: "ready-for-agent", blockers: [], blocked: false });
    expect(res.tickets[1]).toMatchObject({ id: "2", blockers: ["3"], blocked: true });
    expect(res.tickets[2]).toMatchObject({ id: "3", blockers: ["4"], blocked: true });
  });

  it("falls back to issue_dependencies_summary when gh rejects blockedBy", async () => {
    const cwd = temp();
    const issues = [
      { number: 1, title: "First", body: "", labels: [], assignees: [], state: "OPEN", issue_dependencies_summary: { blocked_by: 0 } },
      { number: 2, title: "Second", body: "", labels: [], assignees: [], state: "OPEN", issue_dependencies_summary: { blocked_by: 1 } },
    ];
    const gh = fakeGh((args) => {
      if (args.some((a) => a.includes("blockedBy"))) return { ok: false, stdout: "", stderr: "unknown JSON field" };
      return { ok: true, stdout: JSON.stringify(issues), stderr: "" };
    });
    const res = await listGithubTickets(cwd, gh, async () => "acme/widgets");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.tickets[1]).toMatchObject({ id: "2", blockers: ["?"], blocked: true, frontier: false });
  });

  it("reports unavailable when gh fails or the checkout has no origin", async () => {
    const cwd = temp();
    const noOrigin = await listGithubTickets(cwd, fakeGh(() => ({ ok: true, stdout: "[]", stderr: "" })), async () => undefined);
    expect(noOrigin).toMatchObject({ ok: false, reason: expect.stringContaining("origin") });
    const failed = await listGithubTickets(cwd, fakeGh(() => ({ ok: false, stdout: "", stderr: "not logged in" })), async () => "acme/widgets");
    expect(failed).toMatchObject({ ok: false, reason: "not logged in" });
  });

  it("reads a ticket body and checkboxes", async () => {
    const gh = fakeGh(() => ({
      ok: true,
      stdout: JSON.stringify({ number: 7, title: "Seven", body: "- [ ] A\n- [x] B", labels: [], assignees: [], state: "OPEN" }),
      stderr: "",
    }));
    const t = await readGithubTicket("/tmp", "7", gh);
    expect(t).toMatchObject({ id: "7", acceptance: [{ index: 0, text: "A", checked: false }, { index: 1, text: "B", checked: true }] });
  });

  it("reads a ticket with gh's current blockedBy field instead of issue_dependencies_summary", { tags: ["regression"] }, async () => {
    const gh = fakeGh((args) => {
      if (args.some((a) => a.includes("issue_dependencies_summary"))) return { ok: false, stdout: "", stderr: "Unknown JSON field" };
      return {
        ok: true,
        stdout: JSON.stringify({
          number: 7,
          title: "Seven",
          body: "- [ ] A\n- [x] B",
          labels: [],
          assignees: [],
          state: "OPEN",
          blockedBy: { nodes: [], totalCount: 0 },
        }),
        stderr: "",
      };
    });
    const t = await readGithubTicket("/tmp", "7", gh);
    expect(t).toMatchObject({ id: "7", title: "Seven", blockers: [], blocked: false });
    expect(t?.acceptance).toEqual([{ index: 0, text: "A", checked: false }, { index: 1, text: "B", checked: true }]);
  });

  it("sends only claim, close and triage label writes", async () => {
    const calls: string[][] = [];
    const gh = fakeGh((args) => {
      calls.push(args);
      return { ok: true, stdout: "", stderr: "" };
    });
    expect(await claimGithubTicket("/tmp", "7", "acme/widgets", gh)).toEqual({ ok: true });
    expect(await closeGithubTicket("/tmp", "7", "acme/widgets", gh)).toEqual({ ok: true });
    expect(await setGithubTicketStatus("/tmp", "7", "ready-for-agent", "acme/widgets", gh)).toEqual({ ok: true });
    expect(calls[0]).toEqual(["issue", "edit", "7", "--add-assignee", "@me", "--repo", "acme/widgets"]);
    expect(calls[1]).toEqual(["issue", "close", "7", "--repo", "acme/widgets"]);
    expect(calls[2]).toContain("--add-label");
    expect(calls[2]).toContain("ready-for-agent");
    expect(calls[2]).toContain("--remove-label");
  });

  it("edits only the title and body with one gh issue edit call and passes the body on stdin", async () => {
    const calls: string[][] = [];
    const inputs: (string | undefined)[] = [];
    const gh: GhRunner = async (args, opts) => {
      calls.push(args);
      inputs.push(opts.stdin);
      return { ok: true, stdout: "", stderr: "", code: 0 };
    };
    const body = "## What to build\n\nLine one\n- [ ] Item\n";
    expect(await editGithubTicket("/tmp", "7", "New title", body, "acme/widgets", gh)).toEqual({ ok: true });
    expect(calls).toEqual([["issue", "edit", "7", "--title", "New title", "--body-file", "-", "--repo", "acme/widgets"]]);
    expect(inputs).toEqual([body]);
  });

  it("reports a failed gh issue edit", async () => {
    const gh = fakeGh(() => ({ ok: false, stdout: "", stderr: "permission denied\n" }));
    expect(await editGithubTicket("/tmp", "7", "New title", "", "acme/widgets", gh)).toEqual({ ok: false, reason: "permission denied" });
  });

  it("rejects a non-numeric id without calling gh", async () => {
    const never: GhRunner = async () => {
      throw new Error("gh must not be called for a non-numeric id");
    };
    expect(await editGithubTicket("/tmp", "../7", "New title", "Body", "acme/widgets", never)).toEqual({
      ok: false,
      reason: "not a GitHub issue number",
    });
  });

  it("falls back to a temporary body file and removes it when stdin is unavailable", async () => {
    const body = "## What to build\n\nLine one\n- [ ] Item\n";
    const calls: string[][] = [];
    const inputs: (string | undefined)[] = [];
    let tempPath: string | undefined;
    let contents: string | undefined;
    const gh: GhRunner = async (args, opts) => {
      calls.push(args);
      inputs.push(opts.stdin);
      if (opts.stdin !== undefined) throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      const i = args.indexOf("--body-file");
      tempPath = args[i + 1];
      contents = tempPath ? readFileSync(tempPath, "utf8") : undefined;
      return { ok: true, stdout: "", stderr: "", code: 0 };
    };
    expect(await editGithubTicket("/tmp", "7", "New title", body, "acme/widgets", gh)).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(["issue", "edit", "7", "--title", "New title", "--body-file", "-", "--repo", "acme/widgets"]);
    expect(calls[1]).toEqual(["issue", "edit", "7", "--title", "New title", "--body-file", tempPath, "--repo", "acme/widgets"]);
    expect(inputs).toEqual([body, undefined]);
    expect(contents).toBe(body);
    expect(existsSync(tempPath!)).toBe(false);
  });
});

describe("work-tracker GitHub Specs", () => {
  const SPEC_BODY = "## Problem Statement\n\nProblem.\n\n## Solution\n\nFix.\n\n## User Stories\n\n- Story.\n";

  it.each([
    ["all three headings", SPEC_BODY, true],
    ["headings with trailing whitespace", "## Problem Statement  \n## Solution\t\n## User Stories   \n", true],
    ["CRLF line endings", "## Problem Statement\r\n## Solution\r\n## User Stories\r\n", true],
    ["missing Problem Statement", "## Solution\n## User Stories\n", false],
    ["missing Solution", "## Problem Statement\n## User Stories\n", false],
    ["missing User Stories", "## Problem Statement\n## Solution\n", false],
    ["ticket template", "## What to build\n\n## Acceptance criteria\n", false],
    ["ordinary issue", "A plain bug report.\n", false],
    ["indented headings", "  ## Problem Statement\n  ## Solution\n  ## User Stories\n", false],
    ["headings with extra text", "## Problem Statement extra\n## Solution\n## User Stories\n", false],
  ])("filters GitHub Spec issues by the /to-spec headings: %s", async (_name, body, isSpec) => {
    const cwd = temp();
    const gh = fakeGh(() => ({
      ok: true,
      stdout: JSON.stringify([[{ number: 1, title: "Issue", body, state: "OPEN" }]]),
      stderr: "",
    }));
    const res = await listGithubSpecs(cwd, gh, async () => "acme/widgets");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.specs).toHaveLength(isSpec ? 1 : 0);
    if (isSpec) expect(res.specs[0]).toMatchObject({ source: "github", id: "1", title: "Issue", status: "open" });
  });

  it("lists open GitHub Spec issues before closed ones, newest issue number first", async () => {
    const cwd = temp();
    const issues = [
      { number: 3, title: "Old closed", body: SPEC_BODY, state: "CLOSED" },
      { number: 5, title: "Open newer", body: SPEC_BODY, state: "OPEN" },
      { number: 12, title: "Open newest", body: SPEC_BODY, state: "OPEN" },
      { number: 8, title: "Ticket", body: "## What to build\n", state: "OPEN" },
      { number: 9, title: "Old closed newer", body: SPEC_BODY, state: "CLOSED" },
    ];
    const gh = fakeGh(() => ({ ok: true, stdout: JSON.stringify([issues]), stderr: "" }));
    const res = await listGithubSpecs(cwd, gh, async () => "acme/widgets");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.specs.map((s) => [s.id, s.status])).toEqual([
      ["12", "open"],
      ["5", "open"],
      ["9", "closed"],
      ["3", "closed"],
    ]);
  });

  it("lists GitHub Spec issues across every REST page and ignores pull requests", async () => {
    const cwd = temp();
    const pages = [
      [
        { number: 12, title: "Open newest", body: SPEC_BODY, state: "open" },
        { number: 11, title: "Pull request", body: SPEC_BODY, state: "open", pull_request: { url: "https://example.com/pr/11" } },
      ],
      [
        { number: 5, title: "Open older", body: SPEC_BODY, state: "open" },
        { number: 3, title: "Closed older", body: SPEC_BODY, state: "closed" },
      ],
      [{ number: 9, title: "Closed newer", body: SPEC_BODY, state: "closed" }],
    ];
    const gh = fakeGh(() => ({ ok: true, stdout: JSON.stringify(pages), stderr: "" }));
    const res = await listGithubSpecs(cwd, gh, async () => "acme/widgets");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.specs.map((s) => [s.id, s.status, s.title])).toEqual([
      ["12", "open", "Open newest"],
      ["5", "open", "Open older"],
      ["9", "closed", "Closed newer"],
      ["3", "closed", "Closed older"],
    ]);
  });

  it("reports gh failure, invalid JSON and a missing origin for GitHub Specs", async () => {
    const cwd = temp();
    const noOrigin = await listGithubSpecs(cwd, fakeGh(() => ({ ok: true, stdout: "[]", stderr: "" })), async () => undefined);
    expect(noOrigin).toMatchObject({ ok: false, reason: expect.stringContaining("origin") });
    const failed = await listGithubSpecs(cwd, fakeGh(() => ({ ok: false, stdout: "", stderr: "not logged in" })), async () => "acme/widgets");
    expect(failed).toMatchObject({ ok: false, reason: "not logged in" });
    const invalid = await listGithubSpecs(cwd, fakeGh(() => ({ ok: true, stdout: "not json", stderr: "" })), async () => "acme/widgets");
    expect(invalid).toMatchObject({ ok: false, reason: "gh returned invalid JSON" });
  });
});

describe("runGh diagnostics when gh writes no stderr", { tags: ["regression"] }, () => {
  it("explains timeout, spawn failure and signal kill instead of returning an empty string", () => {
    const timeoutErr = Object.assign(new Error("Command failed: gh issue list"), { killed: true, signal: "SIGTERM", code: null });
    expect(ghFailureStderr(timeoutErr, "", 20_000)).toBe("gh timed out after 20s");
    const spawnErr = Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
    expect(ghFailureStderr(spawnErr, "")).toContain("ENOENT");
    expect(ghFailureStderr(Object.assign(new Error("killed"), { signal: "SIGKILL", code: null }), "")).toBe("gh terminated by signal SIGKILL");
    expect(ghFailureStderr(Object.assign(new Error("exit 3"), { code: 3 }), "")).toBe("gh exited with code 3");
    expect(ghFailureStderr(spawnErr, "HTTP 401: Bad credentials\n")).toBe("HTTP 401: Bad credentials\n");
  });

  it("surfaces a real runGh spawn failure through listGithubWork instead of the generic 'gh failed'", async () => {
    const cwd = temp();
    const savedPath = process.env.PATH;
    process.env.PATH = join(cwd, "empty-bin");
    try {
      const raw = await runGh(["issue", "list"], { cwd });
      expect(raw.ok).toBe(false);
      expect(raw.stderr).not.toBe("");
      const listed = await listGithubWork(cwd, "open", runGh, async () => "acme/widgets");
      expect(listed.ok).toBe(false);
      if (!listed.ok) {
        expect(listed.reason).not.toBe("gh failed");
        expect(listed.reason).toContain("ENOENT");
      }
    } finally {
      process.env.PATH = savedPath;
    }
  });
});
