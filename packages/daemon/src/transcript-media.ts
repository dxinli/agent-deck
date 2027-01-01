// Shared media helpers for the read-only transcript readers (Claude timeline, Codex rollouts, Pi sessions): data URL
// parsing without copying the base64 payload, compacting cached parts, and the per-page image budget.
import { omitMedia, omittedImage, TUI_TRANSCRIPT_IMAGE_BUDGET, TUI_TRANSCRIPT_IMAGE_INLINE_MAX, type Part } from "@agent-deck/protocol";
import { parseSalvagedBase64, SALVAGE_SENTINEL_PREFIX } from "./tui-hooks/transcript-stream.ts";

/** Matches only the data URL's prefix: the payload is never captured (a capture copies a multi-megabyte string). */
const DATA_URL = /^data:([^;,]+);base64,/;

export type DataUrlMeta = { mediaType: string; base64Length: number; bytes: number; salvaged?: boolean };

/** A data URL's media type and decoded byte count, without slicing its base64 payload. */
export function dataUrlMeta(src: string): DataUrlMeta | undefined {
  const m = DATA_URL.exec(src);
  if (!m) return undefined;
  const payloadAt = m[0].length;
  if (src.charCodeAt(payloadAt) === 0 && src.startsWith(SALVAGE_SENTINEL_PREFIX, payloadAt)) {
    const info = parseSalvagedBase64(src.slice(payloadAt));
    if (info) return { mediaType: m[1]!, base64Length: info.length, bytes: Math.floor((info.length * 3) / 4), salvaged: true };
  }
  const base64Length = src.length - payloadAt;
  return { mediaType: m[1]!, base64Length, bytes: Math.floor((base64Length * 3) / 4) };
}

/** A data URL's media type, base64 payload and decoded byte count, or undefined when it is not one. */
export function dataUrlOf(src: string): { mediaType: string; base64: string; bytes: number } | undefined {
  const m = DATA_URL.exec(src);
  if (!m) return undefined;
  const payloadAt = m[0].length;
  if (src.charCodeAt(payloadAt) === 0 && src.startsWith(SALVAGE_SENTINEL_PREFIX, payloadAt)) return undefined;
  const base64 = src.slice(payloadAt);
  return { mediaType: m[1]!, base64, bytes: Math.floor((base64.length * 3) / 4) };
}

/** Replaces a salvaged tool_result image/document source with the existing omitted source marker. */
function omitSalvagedToolResult(part: Part): Part {
  if (part.type !== "tool_result" || !Array.isArray(part.output)) return part;
  let changed = false;
  const output = part.output.map((b: unknown) => {
    const block = b as { type?: unknown; source?: { type?: unknown; media_type?: unknown; data?: unknown } } | null;
    const src = block?.source;
    if ((block?.type !== "image" && block?.type !== "document") || src?.type !== "base64" || typeof src.data !== "string") return b;
    const info = parseSalvagedBase64(src.data);
    if (!info) return b;
    changed = true;
    return { ...block, source: { type: "omitted", media_type: String(src.media_type), bytes: Math.floor((info.length * 3) / 4) } };
  });
  return changed ? { ...part, output } : part;
}

/** Applies `map` to a prompt part's images (tool results take the shared media omission); unchanged parts keep identity. */
function mapUserImages(part: Part, map: (src: string, data: DataUrlMeta | undefined) => string): Part {
  if (part.type === "tool_result") return omitMedia(omitSalvagedToolResult(part));
  if (part.type !== "user_text" || !part.images.length) return part;
  let changed = false;
  const images = part.images.map((src) => {
    // Only a data URL can be omitted: skip the prefix regex and length math for every other string.
    if (!src.startsWith("data:")) return src;
    const next = map(src, dataUrlMeta(src));
    if (next !== src) changed = true;
    return next;
  });
  return changed ? { ...part, images } : part;
}

/** Large media payloads become the omitted markers pages already send (same markers trimPage sends), so a cached part
 *  never keeps a multi-megabyte base64 string; media() re-reads the file when the original payload is asked. */
export function compactMedia(part: Part): Part {
  return mapUserImages(part, (src, data) => {
    if (!data) return src;
    if (data.salvaged || src.length > TUI_TRANSCRIPT_IMAGE_INLINE_MAX) return omittedImage(data.mediaType, data.bytes);
    return src;
  });
}

/** One page's media trim: prompt images beyond the inline/budget caps become omitted markers; tool results go through
 *  omitMedia. The budget is per page, so a page never carries more than TUI_TRANSCRIPT_IMAGE_BUDGET of base64. */
export function trimPage(parts: Part[]): Part[] {
  let budget = TUI_TRANSCRIPT_IMAGE_BUDGET;
  return parts.map((part) =>
    mapUserImages(part, (src, data) => {
      if (!data) return src;
      if (data.salvaged || src.length > TUI_TRANSCRIPT_IMAGE_INLINE_MAX || src.length > budget) return omittedImage(data.mediaType, data.bytes);
      budget -= src.length;
      return src;
    }),
  );
}