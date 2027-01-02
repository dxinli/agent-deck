// @module-tag contract
import { describe, expect, it } from "vitest";
import { DEFAULT_PULL_REQUEST_TEMPLATE, PULL_REQUEST_TEMPLATE_MAX, isRemoteOf, jiraKeyInBranch, pullRequestOf, pullRequestPageOf, remoteRepoOf } from "../src/pull-request.ts";

describe("pullRequestOf", () => {
  it("Bitbucket Server: overview, commits and diff pages, any context path, personal repos", () => {
    const bb = "https://bitbucket.example.com/projects";
    expect(pullRequestOf(`${bb}/PROJ/repos/web-app/pull-requests/318/overview`)).toEqual({ host: "bitbucket.example.com", repo: "proj/web-app", number: 318, refs: ["refs/pull-requests/318/from"] });
    expect(pullRequestOf(`${bb}/TEAM/repos/core-lib/pull-requests/439/commits`)?.repo).toBe("team/core-lib");
    expect(pullRequestOf(`${bb}/TEAM/repos/core-lib/pull-requests/439/diff#corelib%2Fsrc%2FX.java`)?.number).toBe(439);
    expect(pullRequestOf("https://host.example/bitbucket/projects/P/repos/r/pull-requests/7")?.repo).toBe("p/r");
    expect(pullRequestOf("https://host.example/users/ann/repos/dots/pull-requests/2/overview")?.repo).toBe("~ann/dots");
  });
  it("GitHub, GitLab (subgroups), Bitbucket Cloud (no refs)", () => {
    expect(pullRequestOf("https://github.com/dxinli/agent-deck/pull/160/files")).toEqual({ host: "github.com", repo: "dxinli/agent-deck", number: 160, refs: ["refs/pull/160/head"] });
    expect(pullRequestOf("https://gitlab.example.com/grp/sub/app/-/merge_requests/12/diffs")).toEqual({ host: "gitlab.example.com", repo: "grp/sub/app", number: 12, refs: ["refs/merge-requests/12/head"] });
    expect(pullRequestOf("https://bitbucket.org/ws/app/pull-requests/3")).toEqual({ host: "bitbucket.org", repo: "ws/app", number: 3, refs: [] });
  });
  it("other text is no link", () => {
    for (const t of ["PRJ-1", "fix login", "https://jira.example.com/browse/PRJ-1", "https://github.com/o/r/issues/4", "https://github.com/o/r/pull/x", "ftp://github.com/o/r/pull/1"]) expect(pullRequestOf(t)).toBeUndefined();
  });
});

describe("remoteRepoOf / isRemoteOf", () => {
  it("https, ssh:// with port, scp-like; Bitbucket scm/ and ~user", () => {
    expect(remoteRepoOf("https://github.com/Dxinli/Agent-Deck.git")).toEqual({ host: "github.com", path: "dxinli/agent-deck" });
    expect(remoteRepoOf("git@github.com:o/r.git")).toEqual({ host: "github.com", path: "o/r" });
    expect(remoteRepoOf("ssh://git@bitbucket.example.com:7999/proj/web-app.git")).toEqual({ host: "bitbucket.example.com", path: "proj/web-app" });
    expect(remoteRepoOf("https://ann@bitbucket.example.com/scm/team/core-lib.git")).toEqual({ host: "bitbucket.example.com", path: "team/core-lib" });
    expect(remoteRepoOf("https://host.example/bitbucket/scm/~ann/dots.git")).toEqual({ host: "host.example", path: "~ann/dots" });
    expect(remoteRepoOf("/srv/git/o.git")).toBeUndefined();
  });
  it("same host and repository only", () => {
    const pr = pullRequestOf("https://bitbucket.example.com/projects/TEAM/repos/core-lib/pull-requests/439/overview")!;
    expect(isRemoteOf(pr, "ssh://git@bitbucket.example.com:7999/team/core-lib.git")).toBe(true);
    expect(isRemoteOf(pr, "https://bitbucket.example.com/scm/TEAM/core-lib.git")).toBe(true);
    expect(isRemoteOf(pr, "ssh://git@bitbucket.example.com:7999/team/other-repo.git")).toBe(false);
    expect(isRemoteOf(pr, "https://other.example/scm/team/core-lib.git")).toBe(false);
  });
});

describe("pullRequestPageOf", () => {
  it("GitHub: compare page prefilled with base...head; without a base the head only; https, ssh and scp-like remotes", () => {
    expect(pullRequestPageOf("https://github.com/acme/web.git", "feature/x", "main")).toEqual({ kind: "pull", url: "https://github.com/acme/web/compare/main...feature/x?expand=1" });
    expect(pullRequestPageOf("git@github.com:acme/web.git", "feature", "main")).toEqual({ kind: "pull", url: "https://github.com/acme/web/compare/main...feature?expand=1" });
    expect(pullRequestPageOf("ssh://git@github.com/acme/web.git", "feature")).toEqual({ kind: "pull", url: "https://github.com/acme/web/compare/feature?expand=1" });
    // Userinfo never reaches the page URL.
    expect(pullRequestPageOf("https://ann:xyz@github.com/acme/web.git", "feature", "main")?.url).toBe("https://github.com/acme/web/compare/main...feature?expand=1");
  });
  it("GitLab: merge request page with source and target branch; subgroups kept", () => {
    expect(pullRequestPageOf("git@gitlab.com:grp/sub/app.git", "feat/x", "main")).toEqual({
      kind: "merge",
      url: "https://gitlab.com/grp/sub/app/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat%2Fx&merge_request%5Btarget_branch%5D=main",
    });
    expect(pullRequestPageOf("https://gitlab.com/grp/app", "feat")?.url).toBe("https://gitlab.com/grp/app/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat");
  });
  it("Bitbucket Cloud: new pull request with source and dest", () => {
    expect(pullRequestPageOf("git@bitbucket.org:ws/app.git", "feat", "main")).toEqual({ kind: "pull", url: "https://bitbucket.org/ws/app/pull-requests/new?source=feat&dest=main" });
    expect(pullRequestPageOf("https://bitbucket.org/ws/app.git", "feat")?.url).toBe("https://bitbucket.org/ws/app/pull-requests/new?source=feat");
  });
  it("Bitbucket Server: create page with refs, context path and personal repos; ssh remotes on port 7999", () => {
    expect(pullRequestPageOf("https://ann@bitbucket.example.com/scm/TEAM/core-lib.git", "feat/x", "main")).toEqual({
      kind: "pull",
      url: "https://bitbucket.example.com/projects/TEAM/repos/core-lib/pull-requests?create&sourceBranch=refs%2Fheads%2Ffeat%2Fx&targetBranch=refs%2Fheads%2Fmain",
    });
    expect(pullRequestPageOf("https://host.example/bitbucket/scm/~ann/dots.git", "topic", "main")?.url).toBe(
      "https://host.example/bitbucket/users/ann/repos/dots/pull-requests?create&sourceBranch=refs%2Fheads%2Ftopic&targetBranch=refs%2Fheads%2Fmain",
    );
    expect(pullRequestPageOf("ssh://git@bitbucket.example.com:7999/proj/web-app.git", "topic")?.url).toBe("https://bitbucket.example.com/projects/proj/repos/web-app/pull-requests?create&sourceBranch=refs%2Fheads%2Ftopic");
  });
  it("unsupported hosts, local remotes and missing repository parts are undefined", () => {
    for (const remote of ["/srv/git/o.git", "https://git.example.com/o/r.git", "https://github.com/onlyone", "file:///tmp/r.git"]) expect(pullRequestPageOf(remote, "feat", "main")).toBeUndefined();
  });
  it("a template body becomes the create page description (GitHub body; GitLab/Bitbucket description; blank adds none)", () => {
    const body = "## Summary\n\n- [ ] Tested";
    const gh = new URL(pullRequestPageOf("git@github.com:acme/web.git", "feat", "main", body)!.url);
    expect(gh.searchParams.get("expand")).toBe("1");
    expect(gh.searchParams.get("body")).toBe(body);
    const gl = new URL(pullRequestPageOf("git@gitlab.com:grp/app.git", "feat", "main", body)!.url);
    expect(gl.searchParams.get("merge_request[source_branch]")).toBe("feat");
    expect(gl.searchParams.get("merge_request[target_branch]")).toBe("main");
    expect(gl.searchParams.get("merge_request[description]")).toBe(body);
    const bb = new URL(pullRequestPageOf("https://bitbucket.org/ws/app.git", "feat", "main", body)!.url);
    expect(bb.searchParams.get("source")).toBe("feat");
    expect(bb.searchParams.get("description")).toBe(body);
    const server = new URL(pullRequestPageOf("https://bitbucket.example.com/scm/TEAM/core-lib.git", "feat", "main", body)!.url);
    expect(server.searchParams.get("description")).toBe(body);
    expect(pullRequestPageOf("https://github.com/acme/web", "feat", "main", "  ")?.url).toBe("https://github.com/acme/web/compare/main...feat?expand=1");
  });
});

it("the built-in PR template follows the mattpocock pr body shape", () => {
  expect(DEFAULT_PULL_REQUEST_TEMPLATE).toMatch(/^## Summary\n/);
  expect(DEFAULT_PULL_REQUEST_TEMPLATE).toContain("## Evidence");
  expect(DEFAULT_PULL_REQUEST_TEMPLATE).toContain("**Door:**");
  expect(DEFAULT_PULL_REQUEST_TEMPLATE).toContain("**Blast Radius:**");
  expect(DEFAULT_PULL_REQUEST_TEMPLATE.length).toBeLessThanOrEqual(PULL_REQUEST_TEMPLATE_MAX);
});

it("jiraKeyInBranch: a whole-word key, upper case", () => {
  expect(jiraKeyInBranch("feature/esaca-138-trim-ticket")).toBe("ESACA-138");
  expect(jiraKeyInBranch("bugfix/PRJ-12")).toBe("PRJ-12");
  expect(jiraKeyInBranch("main")).toBeUndefined();
  expect(jiraKeyInBranch("release-0.7.1")).toBeUndefined();
});
