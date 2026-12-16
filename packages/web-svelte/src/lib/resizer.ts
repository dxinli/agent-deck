/**
 * Pointerdown for a splitter handle: prevents text selection and native drags. Without it, while the panel width changes,
 * a draggable element under the cursor (a file row, a tab) can start an HTML drag, which cancels pointer capture and stops the resize.
 */
export function startResizeDrag(e: PointerEvent & { currentTarget: EventTarget & Element }) {
  e.preventDefault();
  const el = e.currentTarget;
  el.setPointerCapture(e.pointerId);
  const block = (ev: Event) => ev.preventDefault();
  const done = () => {
    window.removeEventListener("dragstart", block, true);
    window.removeEventListener("pointerup", done, true);
    window.removeEventListener("pointercancel", done, true);
    window.removeEventListener("blur", done);
  };
  window.addEventListener("dragstart", block, true);
  window.addEventListener("pointerup", done, true);
  window.addEventListener("pointercancel", done, true);
  window.addEventListener("blur", done);
}