// The TUI Session's output decoding (DESIGN section 8): the daemon sends a tui: Live Output frame as base64
// (raw PTY bytes are not reliably UTF-8), the web writes the bytes into xterm directly — never through a
// TextDecoder-as-string, which would mangle invalid UTF-8 (C8).
/** Native decoder where the engine has one (Uint8Array.fromBase64): one pass in native code instead of atob + a JS loop. */
const fromBase64 = (Uint8Array as unknown as { fromBase64?: (b64: string) => Uint8Array }).fromBase64;

/** base64 of the pane bytes → the bytes, for xterm.write. */
export const decodeTuiOutput = (b64: string): Uint8Array => {
  if (fromBase64) return fromBase64.call(Uint8Array, b64);
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};
