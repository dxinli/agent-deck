// Runes of tabs-bar.svelte: touchPrimary.
import { external } from "@/lib/external.svelte";
import { touchPrimaryNow } from "./tabs-bar";

/** `touchPrimary` that follows the media query (a 2-in-1 switching between touch and mouse). */
export const touchPrimary = () =>
  external(
    (on) => {
      const mq = window.matchMedia?.("(pointer: coarse)");
      mq?.addEventListener?.("change", on);
      return () => mq?.removeEventListener?.("change", on);
    },
    touchPrimaryNow,
  );
