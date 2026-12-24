// @module-tag user-visible
// Inline visualizations (GH-690): the GET /visualize shell page the app's sandboxed frame loads for a ```visualize fence.
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { get as httpGet } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDaemon } from "../src/server.ts";
import { VISUALIZE_CSP, VISUALIZE_HEADERS, VISUALIZE_SHELL } from "../src/visualize.ts";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "visualize-")));
const webRoot = join(tmp, "web");
mkdirSync(webRoot);
const daemon = createDaemon({ webRoot, roots: [webRoot], token: "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0" });
await new Promise<void>((r) => daemon.listen(0, "127.0.0.1", r));
const { port } = daemon.address() as AddressInfo;
afterAll(() => void daemon.close());

const request = (method: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) =>
    httpGet({ host: "127.0.0.1", port, path: "/visualize", method, headers }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    }).on("error", reject),
  );

describe("GET /visualize", () => {
  it("serves the sandbox shell page to an iframe with the visualize CSP", async () => {
    const r = await request("GET", { "sec-fetch-dest": "iframe" });
    expect(r.status).toBe(200);
    expect(r.headers["content-security-policy"]).toBe(VISUALIZE_CSP);
    expect(r.headers["content-type"]).toBe(VISUALIZE_HEADERS["content-type"]);
    expect(r.body).toBe(VISUALIZE_SHELL);
    expect(VISUALIZE_CSP).toContain("sandbox allow-scripts");
    expect(VISUALIZE_CSP).toContain("connect-src 'none'");
  });

  it("refuses a request that is not an iframe, another origin, and a write method", async () => {
    expect((await request("GET", { "sec-fetch-dest": "document" })).status).toBe(403);
    expect((await request("GET", { "sec-fetch-dest": "iframe", origin: "https://evil.example" })).status).toBe(403);
    expect((await request("POST", { "sec-fetch-dest": "iframe" })).status).toBe(405);
  });

  it("HEAD returns the headers and no body", async () => {
    const r = await request("HEAD", { "sec-fetch-dest": "iframe" });
    expect(r.status).toBe(200);
    expect(r.headers["content-security-policy"]).toBe(VISUALIZE_CSP);
    expect(r.body).toBe("");
  });
});
