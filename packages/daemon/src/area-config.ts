// Area: the project configuration panels of a working directory: MCP servers, plugins, marketplaces and skills.
// TUI-only (ADR-0011): the Claude CLI control channel serves MCP and skills; plugin commands run `claude plugin …`.
import { statSync } from "node:fs";
import type { ConfigTypes } from "./areas.ts";
import { ConfigError, type McpRequest, type SkillsRequest } from "./config.ts";
import type { DaemonContext } from "./daemon-context.ts";
import type { Area, Connection, Handlers, Msg, Respond } from "./dispatch.ts";
import type { PluginsRequest } from "./plugins.ts";
import { defaultCliFor } from "./project-overrides.ts";

export type ConfigAreaContext = Pick<DaemonContext, "allowed" | "missingInRoots" | "config" | "plugins" | "codexConfig" | "piConfig" | "commandCache" | "appSettings">;

export function createConfigArea(ctx: ConfigAreaContext, conn: Pick<Connection, "sameHost">): Area<ConfigTypes> {
  const { allowed, missingInRoots, config, plugins, codexConfig, piConfig, commandCache, appSettings } = ctx;
  const request = async (msg: Msg<"mcp.list" | "mcp.toggle" | "mcp.reconnect" | "mcp.authenticate" | "mcp.oauthCallback" | "mcp.clearAuth" | "mcp.cancelAuth" | "mcp.add" | "mcp.remove" | "plugins.list" | "plugins.install" | "plugins.uninstall" | "plugins.setEnabled" | "plugins.update" | "plugins.reload" | "marketplace.list" | "marketplace.add" | "marketplace.remove" | "marketplace.update" | "skills.list" | "skills.setState">, res: Respond) => {
    if (missingInRoots(msg.cwd))
      return res.fail("bad_cwd", `Working directory not found: ${msg.cwd}. If this session's folder was deleted, re-open the project and try again.`);
    const cwd = allowed(msg.cwd);
    if (!cwd || !statSync(cwd).isDirectory()) return res.fail("cwd_not_allowed", `not a directory inside the allowlisted roots: ${msg.cwd}`);
    const plugin = !msg.type.startsWith("mcp.") && !msg.type.startsWith("skills.");
    // The project's CLI decides which backend serves its config dialogs (ADR-0012 / ADR-0014: data-driven adapter choice).
    const cli = defaultCliFor(appSettings.get(), cwd);
    const codex = cli === "codex";
    const pi = cli === "pi";
    if (plugin)
      try {
        const r = codex
          ? await codexConfig.plugins(msg as Parameters<typeof codexConfig.plugins>[0], cwd)
          : pi
            ? await piConfig.plugins(msg as Parameters<typeof piConfig.plugins>[0], cwd)
            : await plugins.handle(msg as PluginsRequest, cwd);
        if (!msg.type.endsWith(".list")) commandCache.clear();
        return res.reply(r);
      } catch (e) {
        return res.fail(e instanceof ConfigError ? e.code : "plugins_failed", (e as Error).message);
      }
    try {
      const r = msg.type.startsWith("skills.")
        ? codex
          ? await codexConfig.skills(msg as Parameters<typeof codexConfig.skills>[0], cwd)
          : pi
            ? await piConfig.skills(msg as Parameters<typeof piConfig.skills>[0], cwd)
            : await config.skills(msg as SkillsRequest, cwd)
        : codex
          ? await codexConfig.mcp(msg as Parameters<typeof codexConfig.mcp>[0], cwd)
          : pi
            ? await piConfig.mcp(msg as Parameters<typeof piConfig.mcp>[0], cwd)
            : await config.mcp(msg as McpRequest, cwd);
      if (msg.type === "skills.setState") commandCache.clear();
      return res.reply(r);
    } catch (e) {
      return res.fail(e instanceof ConfigError ? e.code : msg.type.startsWith("skills.") ? "skills_failed" : "mcp_failed", (e as Error).message);
    }
  };

  const handlers: Handlers<ConfigTypes> = {
    "mcp.list": request,
    "mcp.toggle": request,
    "mcp.reconnect": request,
    "mcp.authenticate": request,
    "mcp.oauthCallback": request,
    "mcp.clearAuth": request,
    "mcp.cancelAuth": request,
    "mcp.add": request,
    "mcp.remove": request,
    "plugins.list": request,
    "plugins.install": request,
    "plugins.uninstall": request,
    "plugins.setEnabled": request,
    "plugins.update": request,
    "plugins.reload": request,
    "marketplace.list": request,
    "marketplace.add": request,
    "marketplace.remove": request,
    "marketplace.update": request,
    "skills.list": request,
    "skills.setState": request,
  };
  return { handlers };
}
