// Replaces useRepos (repos-react.ts).
import { LOCAL_SIDE, type GitRepo, type GitReposResult } from "@agent-deck/protocol";
import type { connect, RequestError } from "@web/client.ts";

type Client = ReturnType<typeof connect>;

/**
 * `git.repos` of `cwd`. undefined while unknown; null when the daemon cannot answer with a list (an older daemon replies without
 * `repos`, or the request fails); else the list. Asks again when `cwd`, the connection, `seq`, `fresh` or the open files change.
 */
export function repos(client: () => Client | undefined, cwd: () => string | undefined, o: () => { connected: boolean; openFiles: string[]; seq: number; fresh: number; side?: string }): { readonly repos: GitRepo[] | null | undefined; readonly truncated: GitReposResult["truncated"] | undefined } {
  let state = $state.raw<{ cwd?: string; side?: string; repos: GitRepo[] | null; truncated?: GitReposResult["truncated"] }>({ repos: null });
  const filesKey = $derived([...o().openFiles].sort().join("\0"));
  // Deriveds: a new `openFiles` array with the same files must not ask again (only `filesKey` counts).
  const connected = $derived(o().connected);
  const seq = $derived(o().seq);
  const freshStamp = $derived(o().fresh);
  const side = $derived(o().side ?? LOCAL_SIDE);
  let lastFresh = o().fresh;
  $effect(() => {
    const c = client();
    const dir = cwd();
    const sd = side;
    void seq;
    const key = filesKey;
    if (!c || !dir || !connected) return;
    let live = true;
    const fresh = freshStamp !== lastFresh;
    lastFresh = freshStamp;
    const files = key ? key.split("\0").slice(0, 50) : [];
    c.request<GitReposResult>({ type: "git.repos", cwd: dir, ...(sd !== LOCAL_SIDE && { side: sd }), ...(files.length && { openFiles: files }), ...(fresh && { fresh: true as const }) }).then(
      (r) => live && (state = { cwd: dir, side: sd, repos: Array.isArray(r?.repos) ? r.repos : null, ...(r?.truncated && { truncated: r.truncated }) }),
      (e: RequestError) => live && (state = { cwd: dir, side: sd, repos: e.code === "cwd_not_allowed" ? [] : null }),
    );
    return () => void (live = false);
  });
  const same = (dir: string) => state.cwd === dir && (state.side ?? LOCAL_SIDE) === side;
  return {
    get repos() {
      const dir = cwd();
      return !dir ? undefined : same(dir) ? state.repos : undefined;
    },
    get truncated() {
      const dir = cwd();
      return dir && same(dir) ? state.truncated : undefined;
    },
  };
}
