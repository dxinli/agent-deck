// @module-tag user-visible
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import WebSocket from "ws";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type ServerMessage } from "@agent-deck/protocol";
import { createClaudeAdapter } from "../src/cli/claude.ts";
import { createCodexAdapter } from "../src/cli/codex.ts";
import { createDaemon } from "../src/server.ts";
import { createSettings } from "../src/settings.ts";

const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";
const base = mkdtempSync(join(tmpdir(), "ext-srv-"));
const claudeDir = join(base, "claude");
const codexHome = join(base, "codex");
mkdirSync(claudeDir);
mkdirSync(codexHome);

const cliAdapters = [createClaudeAdapter({ claudeBin: () => process.execPath, claudeDir }), createCodexAdapter({ codexBin: () => process.execPath, codexHome })];
const daemon = createDaemon({ webRoot: base, roots: [base], token, appSettings: createSettings({ file: join(base, "settings.json") }), claudeDir, codexHome, cliAdapters });
let port = 0;
beforeAll(async () => {
  await new Promise<void>((r) => daemon.listen(0, "127.0.0.1", r));
  port = (daemon.address() as AddressInfo).port;
});
afterAll(() => void daemon.close());

/** The `settings.get` reply's `daemon.externalProvider` on a fresh connection. */
const externalProvider = async (): Promise<unknown> => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { origin: `http://127.0.0.1:${port}` });
  const inbox: ServerMessage[] = [];
  ws.on("message", (d) => inbox.push(JSON.parse(String(d))));
  await new Promise((r) => ws.once("open", r));
  ws.send(JSON.stringify({ type: "settings.get", reqId: "1" }));
  try {
    const reply = await new Promise<Extract<ServerMessage, { type: "reply" }>>((resolve, reject) => {
      const t = setInterval(() => {
        const m = inbox.find((x) => (x.type === "reply" || x.type === "error") && x.reqId === "1");
        if (m) (clearInterval(t), resolve(m as Extract<ServerMessage, { type: "reply" }>));
      }, 5);
      setTimeout(() => (clearInterval(t), reject(new Error("no reply"))), 5000);
    });
    return (reply.result as { daemon: { externalProvider: unknown } }).daemon.externalProvider;
  } finally {
    ws.close();
  }
};

it("settings.get reports an external provider per CLI, read fresh from disk", async () => {
  expect(await externalProvider()).toEqual({ claude: false, codex: false });

  writeFileSync(join(claudeDir, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://proxy.example/v1" } }));
  writeFileSync(join(codexHome, "config.toml"), 'model_provider = "proxy"\n[model_providers.proxy]\nbase_url = "https://proxy.example/v1"\n');
  expect(await externalProvider()).toEqual({ claude: true, codex: true });

  rmSync(join(claudeDir, "settings.json"));
  expect(await externalProvider()).toEqual({ claude: false, codex: true });
});
