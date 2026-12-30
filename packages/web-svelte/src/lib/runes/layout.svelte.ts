// Replaces useMinWidth (layout-react.ts); the pane layout itself is fixed now.
import { createSubscriber } from "svelte/reactivity";

/** True while the viewport is at least `px` wide; follows resizes. One MediaQueryList per `px`. */
export function minWidth(px: () => number): { readonly current: boolean } {
  const mql = $derived(typeof matchMedia === "function" ? matchMedia(`(min-width: ${px()}px)`) : undefined);
  const track = $derived(
    mql &&
      createSubscriber((update) => {
        const m = mql;
        m.addEventListener("change", update);
        return () => m.removeEventListener("change", update);
      }),
  );
  return {
    get current() {
      track?.();
      return mql?.matches ?? false;
    },
  };
}
