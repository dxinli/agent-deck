// Small shared helpers for the Pi modules (config, packages, context store, transcript and hooks).
/** True for a plain object (not null, not an array). */
export const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
