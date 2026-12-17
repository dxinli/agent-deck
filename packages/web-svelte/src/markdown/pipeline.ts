// The remark/rehype pipeline of React `streamdown` 2.7 (Apache-2.0, Copyright Vercel, Inc.), without React: the same plugins and order, so the
// tree (CJK emphasis, GFM, math, raw HTML, sanitizing) is the one React renders. A Svelte component (hast-node.svelte) draws the hast.
import type { Root } from "hast";
import { harden } from "rehype-harden";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema, type Options as SanitizeSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified, type PluggableList, type Processor } from "unified";
import { visit } from "unist-util-visit";
import type { MarkdownPlugins } from "@web/markdown-plugins";

/** `code` meta string as a `metastring` property (line numbers off, start line). */
const remarkCodeMeta = () => (tree: Root) => {
  visit(tree as never, "code", (node: { meta?: string; data?: { hProperties?: Record<string, unknown> } }) => {
    if (!node.meta) return;
    node.data ??= {};
    node.data.hProperties = { ...node.data.hProperties, metastring: node.meta };
  });
};

/** Without the `raw` rehype plugin, HTML stays visible text. */
const remarkHtmlAsText = () => (tree: Root) => {
  visit(tree as never, "html", (node: { value: string }, index: number | undefined, parent: { children: unknown[] } | undefined) => {
    if (parent && typeof index === "number") parent.children[index] = { type: "text", value: node.value };
  });
};

export const SANITIZE_SCHEMA: SanitizeSchema = {
  ...defaultSchema,
  clobberPrefix: "",
  protocols: { ...defaultSchema.protocols, href: [...(defaultSchema.protocols?.href ?? []), "tel", "streamdown"], src: [...(defaultSchema.protocols?.src ?? []), "streamdown"] },
  attributes: { ...defaultSchema.attributes, code: [...(defaultSchema.attributes?.code ?? []), "metastring"] },
};

/** Streamdown's `defaultRehypePlugins` (raw, sanitize, harden) and `defaultRemarkPlugins` (gfm, code meta). */
export const defaultRehypePlugins = {
  raw: rehypeRaw,
  sanitize: [rehypeSanitize, SANITIZE_SCHEMA],
  harden: [harden, { allowedImagePrefixes: ["*"], allowedLinkPrefixes: ["*"], allowedProtocols: ["*"], defaultOrigin: undefined, allowDataImages: true }],
} as const;
export const defaultRemarkPlugins = { gfm: [remarkGfm, {}], codeMeta: remarkCodeMeta } as const;
export const DEFAULT_REHYPE = Object.values(defaultRehypePlugins) as PluggableList;
export const DEFAULT_REMARK = Object.values(defaultRemarkPlugins) as PluggableList;

// The derived plugin lists are cache keys of `toHast`: keep one list per (base list, plugin set) so every component
// instance and remount parses through the same cached tree instead of allocating a new list (a cache miss).
const listCache = new WeakMap<PluggableList, WeakMap<object, Map<"remark" | "rehype", PluggableList>>>();
function cachedList(kind: "remark" | "rehype", base: PluggableList, plugins: Partial<MarkdownPlugins>, build: () => PluggableList): PluggableList {
  let byBase = listCache.get(base);
  if (!byBase) listCache.set(base, (byBase = new WeakMap()));
  let byPlugins = byBase.get(plugins as object);
  if (!byPlugins) byBase.set(plugins as object, (byPlugins = new Map()));
  let list = byPlugins.get(kind);
  if (!list) byPlugins.set(kind, (list = build()));
  return list;
}

/** Remark plugins in Streamdown's order: cjk before, the given ones, cjk after, math. */
export function remarkList(base: PluggableList, plugins: Partial<MarkdownPlugins>): PluggableList {
  return cachedList("remark", base, plugins, () => [...(plugins.cjk?.remarkPluginsBefore ?? []), ...base, ...(plugins.cjk?.remarkPluginsAfter ?? []), ...(plugins.math ? [plugins.math.remarkPlugin] : [])]);
}
/** Rehype plugins: the given ones, then math. */
export function rehypeList(base: PluggableList, plugins: Partial<MarkdownPlugins>): PluggableList {
  return plugins.math ? cachedList("rehype", base, plugins, () => [...base, plugins.math!.rehypePlugin]) : base;
}

const hasRaw = (list: PluggableList) => list.some((p) => (Array.isArray(p) ? p[0] === rehypeRaw : p === rehypeRaw));
type Proc = Processor<never, never, never, never, never>;
const cache = new WeakMap<PluggableList, WeakMap<PluggableList, Proc>>();
// Parsed trees kept per plugin pair: the virtualized timeline remounts a row whenever it scrolls back into view (and
// the Transcript panel remounts its rows when reopened); the same message should not be parsed and sanitized again.
// Bounded so long sessions do not retain every message tree; the plugin pairs are stable objects (see markdownPlugins).
const HAST_CACHE_MAX = 200;
const hastCache = new WeakMap<PluggableList, WeakMap<PluggableList, Map<string, Root>>>();

function processor(remark: PluggableList, rehype: PluggableList): Proc {
  let inner = cache.get(remark);
  if (!inner) cache.set(remark, (inner = new WeakMap()));
  let p = inner.get(rehype);
  if (!p) {
    const r = hasRaw(rehype) ? remark : [...remark, remarkHtmlAsText];
    p = unified().use(remarkParse).use(r).use(remarkRehype, { allowDangerousHtml: true }).use(rehype) as unknown as Proc;
    inner.set(rehype, p);
  }
  return p;
}

/** The hast of `markdown`; pass stable plugin arrays (the processor and parsed trees are cached per pair). */
export function toHast(markdown: string, remark: PluggableList, rehype: PluggableList): Root {
  let trees = hastCache.get(remark)?.get(rehype);
  if (!trees) {
    let inner = hastCache.get(remark);
    if (!inner) hastCache.set(remark, (inner = new WeakMap()));
    inner.set(rehype, (trees = new Map()));
  }
  const hit = trees.get(markdown);
  if (hit) {
    // Refresh its place in the LRU order.
    trees.delete(markdown);
    trees.set(markdown, hit);
    return hit;
  }
  const p = processor(remark, rehype) as unknown as { parse: (s: string) => unknown; runSync: (t: unknown, f: string) => Root };
  const tree = p.runSync(p.parse(markdown), markdown);
  trees.set(markdown, tree);
  if (trees.size > HAST_CACHE_MAX) trees.delete(trees.keys().next().value!);
  return tree;
}
