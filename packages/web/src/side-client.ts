// A per-Side view of the daemon client (ADR-0046): workbench requests from a Side session carry their owning `side` explicitly,
// so the Hub never has to infer it from a path (which is ambiguous when two Sides own the same path). A message that already
// names a Side keeps it (a cross-Side paste reads from the source Side while the pane belongs to the target Side).
import { LOCAL_SIDE } from "@agent-deck/protocol";
import type { connect } from "./client.ts";

type Client = ReturnType<typeof connect>;
type Wrapped = { base: Client; side: string };

const wrapped = new WeakMap<object, Wrapped>();
const cache = new WeakMap<object, Map<string, Client>>();

/** The client for `side`; Hub-local (or absent) is the same object, so local requests stay byte-identical. */
export function withSide(client: Client, side: string | undefined): Client {
  const s = side ?? LOCAL_SIDE;
  if (s === LOCAL_SIDE) return client;
  const meta = wrapped.get(client as unknown as object);
  if (meta) {
    if (meta.side === s) return client;
    client = meta.base;
  }
  let per = cache.get(client as unknown as object);
  if (!per) cache.set(client as unknown as object, (per = new Map()));
  const hit = per.get(s);
  if (hit) return hit;
  const add = (m: { side?: string }) => (m.side !== undefined && m.side !== "" ? m : { ...m, side: s });
  const proxy = new Proxy(client as unknown as object, {
    get(target, prop) {
      // Look each method up on the target at call time: tests and reconnects replace `client.request` in place.
      if (prop === "request")
        return (m: { side?: string }, o?: unknown) => {
          const c = target as Client;
          return o === undefined ? c.request(add(m) as never) : c.request(add(m) as never, o as never);
        };
      if (prop === "stream")
        return (m: { side?: string }, onMessage: unknown, o?: unknown) => {
          const c = target as { stream: (m: unknown, cb: unknown, o?: unknown) => unknown };
          return o === undefined ? c.stream(add(m), onMessage) : c.stream(add(m), onMessage, o);
        };
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as Client;
  wrapped.set(proxy as unknown as object, { base: client, side: s });
  per.set(s, proxy);
  return proxy;
}
