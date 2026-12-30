// @module-tag user-visible
import { afterEach, expect, it, vi } from "vitest";
import Account from "./codex-account-settings.svelte";
import { q, render, settle } from "./settings-test-utils.svelte";

let view: ReturnType<typeof render> | undefined;
afterEach(() => view?.unmount());

const mountAccount = (request: (m: never) => Promise<unknown>, o: { onResult?: () => void; externalProvider?: boolean } = {}) =>
  (view = render(Account, { active: "", accounts: [{ id: "a", name: "One" }, { id: "b", name: "Two" }], externalProvider: o.externalProvider ?? false, request, onResult: o.onResult ?? (() => {}), onError: () => {}, onLogin: () => {} }));
const tests = () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="settings-codex-account-test"]')];
const results = () => [...document.querySelectorAll<HTMLElement>('[data-testid="settings-codex-account-test-result"]')];

it("Test is only on saved account rows, 44px below md", () => {
  mountAccount(async () => ({}));
  expect(tests()).toHaveLength(2);
  expect(tests()[0]!.className).toContain("max-md:h-11");
  expect(document.querySelectorAll('[role="radio"]')).toHaveLength(3); // Default and two saved accounts
});

it("sends the test, disables the row's button with a spinner while pending, then shows the result without onResult", async () => {
  let done!: () => void;
  const request = vi.fn(() => new Promise((r) => (done = () => r({}))));
  const onResult = vi.fn();
  mountAccount(request, { onResult });
  tests()[0]!.click();
  await settle();
  expect(request).toHaveBeenCalledWith({ type: "codex.account.test", id: "a" });
  expect(tests()[0]!.disabled).toBe(true);
  expect(tests()[0]!.getAttribute("aria-busy")).toBe("true");
  expect(tests()[0]!.querySelector("svg.animate-spin")).not.toBeNull();
  expect(tests()[1]!.disabled).toBe(false);
  done();
  await settle();
  expect(tests()[0]!.disabled).toBe(false);
  expect(results()).toHaveLength(1);
  expect(results()[0]!.textContent).toBe("Key works");
  expect(results()[0]!.getAttribute("role")).toBe("status");
  expect(onResult).not.toHaveBeenCalled();
});

it("a refused key shows the prefixed CLI text as an alert; other errors show the message", async () => {
  const request = vi.fn(async (m: { id: string }) => {
    throw Object.assign(new Error(m.id === "a" ? "401 invalid" : "Codex CLI is not installed"), { code: m.id === "a" ? "codex_auth" : "codex_missing" });
  });
  mountAccount(request as never);
  tests()[0]!.click();
  await settle();
  tests()[1]!.click();
  await settle();
  expect(results().map((r) => r.textContent)).toEqual(["Key refused: 401 invalid", "Codex CLI is not installed"]);
  expect(results()[0]!.getAttribute("role")).toBe("alert");
  expect(results()[0]!.getAttribute("title")).toBe("Key refused: 401 invalid");
});

it("the Codex login button still opens the login", () => {
  const onLogin = vi.fn();
  view = render(Account, { active: "", accounts: [], request: async () => ({}), onResult: () => {}, onError: () => {}, onLogin });
  q("settings-codex-login")!.click();
  expect(onLogin).toHaveBeenCalledOnce();
});

it("an external provider disables the account radio group and explains why", async () => {
  const request = vi.fn(async () => ({}));
  mountAccount(request, { externalProvider: true });
  expect(document.querySelector('[data-testid="settings-codex-account-external-provider"]')).not.toBeNull();
  const radios = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="settings-codex-account-option"]')];
  expect(radios.every((r) => r.disabled)).toBe(true);
  radios.find((r) => r.textContent!.includes("One"))!.click();
  await settle();
  expect(request).not.toHaveBeenCalled();
});
