// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { piLoginAuthUrl, piLoginErrorMessage, sanitizePiLoginText } from "../src/pi-login.ts";

describe("Pi login output parsing", () => {
  const output = 'Sign in to MCP server "remote" in your browser:\r\n\x1b[36mhttps://auth.example/authorize?state=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A4%2Fcb\x1b[0m\r\nIf the browser cannot reach this machine, paste the URL it was redirected to: ';

  it("reads the authorization URL Pi prints after its sign-in prompt", () => {
    expect(piLoginAuthUrl(output)).toBe("https://auth.example/authorize?state=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A4%2Fcb");
    // A chunk ending in the middle of the URL line waits for the rest, not a truncated URL.
    expect(piLoginAuthUrl(output.slice(0, output.indexOf("&redirect_uri")), false)).toBeUndefined();
    expect(piLoginAuthUrl(output.slice(0, output.indexOf("&redirect_uri")), true)).toBe("https://auth.example/authorize?state=abc");
    expect(piLoginAuthUrl('Already signed in to MCP server "remote" (2 tools).\n')).toBeUndefined();
    expect(piLoginAuthUrl('No MCP server named "remote". Configured: none.\n')).toBeUndefined();
  });

  it("sanitizes CLI error text and PTY transcripts without leaking callback URLs or tokens", () => {
    const callback = "http://127.0.0.1:4321/callback?code=TOP_SECRET&state=abc";
    const text = sanitizePiLoginText(`Sign-in failed: https://user:pw@auth.example/cb#tid=TOP_SECRET&token=ABC`, [callback]);
    expect(text).not.toContain("TOP_SECRET");
    expect(text).not.toContain("pw");
    expect(text).not.toContain("token=ABC");
    expect(text).toContain("https://user:***@auth.example/cb#***");
    const transcript = [
      'Sign in to MCP server "remote" in your browser:',
      "https://auth.example/authorize?state=abc",
      "If the browser cannot reach this machine, paste the URL it was redirected to: ",
      callback,
      `Sign-in to MCP server "remote" failed: Invalid OAuth callback URL ${callback}`,
    ].join("\r\n");
    const message = piLoginErrorMessage(transcript, "fallback", [callback]);
    expect(message).toContain("Invalid OAuth callback URL");
    expect(message).not.toContain("TOP_SECRET");
    expect(message).not.toContain(callback);
    expect(piLoginErrorMessage(output, "fallback")).toBe("fallback");
  });
});
