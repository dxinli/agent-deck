// Pasted pull request links in the Create worktree modal: which repository and number a link names,
// the git refs its host publishes for it, and whether a remote URL is that repository.

/** A pull request link: `repo` lower case (`owner/repo`, `group/sub/repo`, Bitbucket Server `project/repo` or `~user/repo`). */
export type PullRequestLink = { host: string; repo: string; number: number; /** Refs on the remote that hold its head; empty: the host publishes none. */ refs: string[] };

const num = (s: string | undefined) => (s && /^\d{1,9}$/.test(s) ? Number(s) : undefined);

/** The pull request a pasted link names: GitHub, GitLab, Bitbucket Server or Data Center, Bitbucket Cloud; undefined for any other text. */
export function pullRequestOf(text: string): PullRequestLink | undefined {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  const host = url.hostname.toLowerCase();
  let parts: string[];
  try {
    parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return undefined;
  }
  // Bitbucket Server / Data Center, any context path: …/projects/P/repos/R/pull-requests/N or …/users/U/repos/R/pull-requests/N.
  for (let i = 0; i + 5 < parts.length; i++) {
    const n = num(parts[i + 5]);
    if ((parts[i] === "projects" || parts[i] === "users") && parts[i + 2] === "repos" && parts[i + 4] === "pull-requests" && n !== undefined) {
      const owner = parts[i] === "users" ? `~${parts[i + 1]}` : parts[i + 1]!;
      return { host, repo: `${owner}/${parts[i + 3]}`.toLowerCase(), number: n, refs: [`refs/pull-requests/${n}/from`] };
    }
  }
  // GitLab: group/…/repo/-/merge_requests/N.
  const dash = parts.indexOf("-");
  if (dash >= 2 && parts[dash + 1] === "merge_requests") {
    const n = num(parts[dash + 2]);
    if (n !== undefined) return { host, repo: parts.slice(0, dash).join("/").toLowerCase(), number: n, refs: [`refs/merge-requests/${n}/head`] };
  }
  // GitHub: owner/repo/pull/N.
  if (parts.length >= 4 && parts[2] === "pull") {
    const n = num(parts[3]);
    if (n !== undefined) return { host, repo: `${parts[0]}/${parts[1]}`.toLowerCase(), number: n, refs: [`refs/pull/${n}/head`] };
  }
  // Bitbucket Cloud: workspace/repo/pull-requests/N; it publishes no pull request refs.
  if (host === "bitbucket.org" && parts.length >= 4 && parts[2] === "pull-requests") {
    const n = num(parts[3]);
    if (n !== undefined) return { host, repo: `${parts[0]}/${parts[1]}`.toLowerCase(), number: n, refs: [] };
  }
  return undefined;
}

/** Host and repository path (lower case, no `.git`, no Bitbucket `scm/`) of a remote URL: https, ssh:// or scp-like `git@host:path`. */
export function remoteRepoOf(remote: string): { host: string; path: string } | undefined {
  const r = remote.trim();
  let host: string;
  let path: string;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(r);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(r)) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    try {
      const u = new URL(r);
      host = u.hostname;
      path = decodeURIComponent(u.pathname);
    } catch {
      return undefined;
    }
  }
  let segs = path.split("/").filter(Boolean);
  const scm = segs.indexOf("scm");
  if (scm >= 0 && segs.length - scm >= 3) segs = segs.slice(scm + 1);
  const joined = segs.join("/").replace(/\.git$/i, "").toLowerCase();
  return host && joined ? { host: host.toLowerCase(), path: joined } : undefined;
}

/** The remote is the link's repository: same host, and its path is the link's repo (after a context path, if any). */
export function isRemoteOf(link: PullRequestLink, remote: string): boolean {
  const r = remoteRepoOf(remote);
  return !!r && r.host === link.host && (r.path === link.repo || r.path.endsWith(`/${link.repo}`));
}

/** Repository locations of a single pull request template, in preference order (GitHub's standard discovery). */
export const PULL_REQUEST_TEMPLATE_PATHS = [
  ".github/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
  "docs/pull_request_template.md",
  "docs/PULL_REQUEST_TEMPLATE.md",
] as const;
/** Longer PR templates are ignored/refused: the description travels in the create-page URL. */
export const PULL_REQUEST_TEMPLATE_MAX = 4000;
/** Built-in fallback when a repository has no PR template and the setting is empty. */
export const DEFAULT_PULL_REQUEST_TEMPLATE = `## Summary

<!-- Diagram, diff sketch, or tree showing the change. -->

## Evidence

- **Before:** <!-- screenshot, output, or failing test run -->
  **After:** <!-- screenshot, output, or passing test run -->

## Merge Danger

**Door:** <!-- one-way or two-way -->

<!-- Optional: description -->

**Blast Radius:** <!-- one-word description -->

<!-- Optional: potential ramifications of merge -->`;

/** The host's create page of a pull request (or merge request on GitLab) for a branch, and its head branch. */
export type PullRequestPage = { kind: "pull" | "merge"; url: string };

const refPath = (ref: string) => ref.split("/").map(encodeURIComponent).join("/");

/** Parsed remote URL: web origin pieces and the repository path without `.git`. */
function remoteUrlParts(remote: string): { scheme: string; host: string; hostname: string; port?: string; isSsh: boolean; segs: string[] } | undefined {
  const r = remote.trim();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(r);
  let scheme: string;
  let host: string;
  let hostname: string;
  let port: string | undefined;
  let isSsh: boolean;
  let path: string;
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(r)) {
    scheme = "https";
    host = hostname = scp[1]!.toLowerCase();
    isSsh = true;
    path = `/${scp[2]!}`;
  } else {
    let u: URL;
    try {
      u = new URL(r);
    } catch {
      return undefined;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:" && u.protocol !== "ssh:" && u.protocol !== "git:") return undefined;
    isSsh = u.protocol === "ssh:" || u.protocol === "git:";
    scheme = u.protocol === "http:" ? "http" : "https";
    hostname = u.hostname.toLowerCase();
    port = u.port || undefined;
    host = isSsh ? hostname : u.host.toLowerCase();
    try {
      path = decodeURIComponent(u.pathname);
    } catch {
      return undefined;
    }
  }
  const segs = path.split("/").filter(Boolean);
  if (segs.length) segs[segs.length - 1] = segs[segs.length - 1]!.replace(/\.git$/i, "");
  return hostname && segs.length ? { scheme, host, hostname, port, isSsh, segs } : undefined;
}

/**
 * The hosted repository's create page for `head` (and `base`, when known) from a remote URL, with `body` prefilled as the
 * description when given (GitHub `body`, GitLab/Bitbucket `description`); GitHub, GitLab, Bitbucket Cloud, Bitbucket
 * Server / Data Center; undefined for any other remote or host.
 */
export function pullRequestPageOf(remote: string, head: string, base?: string, body?: string): PullRequestPage | undefined {
  if (!head) return undefined;
  const p = remoteUrlParts(remote);
  if (!p) return undefined;
  const { hostname, segs } = p;
  const enc = encodeURIComponent;
  const b = body?.trim();
  const encodedBody = b ? enc(b) : undefined;
  if (hostname === "github.com" && segs.length >= 2) {
    const repo = segs.slice(0, 2).map(enc).join("/");
    const range = base ? `${refPath(base)}...${refPath(head)}` : refPath(head);
    const q = encodedBody ? `expand=1&body=${encodedBody}` : "expand=1";
    return { kind: "pull", url: `https://github.com/${repo}/compare/${range}?${q}` };
  }
  if (hostname === "gitlab.com" && segs.length >= 2) {
    const repo = segs.map(enc).join("/");
    const q = `merge_request%5Bsource_branch%5D=${enc(head)}${base ? `&merge_request%5Btarget_branch%5D=${enc(base)}` : ""}${encodedBody ? `&merge_request%5Bdescription%5D=${encodedBody}` : ""}`;
    return { kind: "merge", url: `https://gitlab.com/${repo}/-/merge_requests/new?${q}` };
  }
  if (hostname === "bitbucket.org" && segs.length >= 2) {
    const repo = segs.slice(0, 2).map(enc).join("/");
    const q = `source=${enc(head)}${base ? `&dest=${enc(base)}` : ""}${encodedBody ? `&description=${encodedBody}` : ""}`;
    return { kind: "pull", url: `https://bitbucket.org/${repo}/pull-requests/new?${q}` };
  }
  // Bitbucket Server / Data Center: `/scm/<project>/<repo>` or an ssh URL on the default port 7999.
  const scm = segs.indexOf("scm");
  let context: string;
  let project: string;
  let repo: string;
  if (scm >= 0 && segs.length - scm >= 3) {
    context = scm ? `/${segs.slice(0, scm).map(enc).join("/")}` : "";
    project = segs[scm + 1]!;
    repo = segs[scm + 2]!;
  } else if (p.isSsh && p.port === "7999" && segs.length >= 2) {
    context = "";
    project = segs[0]!;
    repo = segs[1]!;
  } else return undefined;
  const origin = `${p.scheme}://${p.host}`;
  const where = project.startsWith("~") ? `users/${enc(project.slice(1))}/repos/${enc(repo)}` : `projects/${enc(project)}/repos/${enc(repo)}`;
  const q = `create&sourceBranch=${enc(`refs/heads/${head}`)}${base ? `&targetBranch=${enc(`refs/heads/${base}`)}` : ""}${encodedBody ? `&description=${encodedBody}` : ""}`;
  return { kind: "pull", url: `${origin}${context}/${where}/pull-requests?${q}` };
}

/** The first Jira-like key a branch name holds as a whole word (`feature/ABC-12-x` → `ABC-12`), upper case. */
export function jiraKeyInBranch(name: string): string | undefined {
  const m = /(?:^|[^A-Za-z0-9])([A-Za-z][A-Za-z0-9_]+-[1-9]\d*)(?![0-9.])/.exec(name);
  return m?.[1]!.toUpperCase();
}
