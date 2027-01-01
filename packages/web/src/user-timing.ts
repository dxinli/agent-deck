// Shared guarded standard User Timing helper (ADR-0050 §8, ADR-0054 W9): the six registered web pure modules
// (terminal-session-controller, transcript-window, fs-watch-registry, changes-read-scheduler, work-list-controller,
// latest-request) record stable prefixed marks/measures through this one helper: no serialization or per-call string
// building, guarded when the Performance API is unavailable and never throwing into the measured path.

export const markTiming = (name: string): void => {
  if (typeof performance === "undefined" || typeof performance.mark !== "function") return;
  try {
    performance.mark(name);
  } catch {}
};

/** Marks `endMark`, then records the standard `performance.measure(name, startMark, endMark)` span. */
export const finishTiming = (name: string, startMark: string, endMark: string): void => {
  markTiming(endMark);
  if (typeof performance === "undefined" || typeof performance.measure !== "function") return;
  try {
    performance.measure(name, startMark, endMark);
  } catch {}
};
