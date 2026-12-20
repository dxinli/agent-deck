// @module-tag regression
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("app shell height", () => {
  it("keeps a 100vh fallback before 100dvh for phone WebViews that drop the unit", () => {
    // Without the fallback the shell has no height there, and a terminal pane collapses to 0 px (blank).
    expect(read("./App.svelte")).toContain('class="app-shell flex flex-col');
    const css = read("./index.css");
    expect(css).toMatch(/\.app-shell\s*\{[^}]*height:\s*100vh;/);
    expect(css).toMatch(/@supports\s*\(height:\s*100dvh\)\s*\{\s*\.app-shell\s*\{[^}]*height:\s*100dvh;/);
  });

  it("keeps a phone drag from chaining to the browser's pull-to-refresh", () => {
    // Without this a downward touch drag on a non-scrollable pane reloads the page on Android Chrome.
    const css = read("./index.css");
    expect(css).toMatch(/html,\s*body\s*\{[^}]*overscroll-behavior:\s*none;/);
    // Every xterm layer owns touch input (no native pan/zoom/overscroll), and the legacy empty viewport box is not a
    // touch scroll target that could chain a drag to the page.
    expect(css).toMatch(/\.xterm[\s\S]*?\.xterm-viewport\s*\{[^}]*touch-action:\s*none;[^}]*overscroll-behavior:\s*none;/);
    expect(css).toMatch(/\.xterm \.xterm-viewport\s*\{[^}]*overflow-y:\s*hidden;[^}]*pointer-events:\s*none;/);
  });
});
