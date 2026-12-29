// Area: Databases discovery and Data endpoints (ADR-0036). All three `databases.*` messages are Hub-local.
import type { DaemonContext } from "./daemon-context.ts";
import type { Area, Respond } from "./dispatch.ts";
import { databaseDescriptor, scanDatabases } from "./databases.ts";
import { EndpointStoreError } from "./databases-endpoints.ts";

export type DatabasesTypes = "databases.list" | "databases.connection" | "databases.forget";

export type DatabasesAreaContext = Pick<DaemonContext, "databases" | "databaseEndpoints" | "projects" | "allowed">;

export function createDatabasesArea(ctx: DatabasesAreaContext): Area<DatabasesTypes> {
  const { databases, databaseEndpoints, projects, allowed } = ctx;
  const projectCwds = () =>
    projects
      .list([])
      .map((cwd) => allowed(cwd))
      .filter((cwd): cwd is string => !!cwd);
  return {
    handlers: {
      "databases.list": async (_msg, res: Respond) => {
        const cwds = projectCwds();
        const snapshot = await scanDatabases(databases, cwds);
        res.reply(await databaseEndpoints.listResult({ machine: snapshot.machine, projects: snapshot.projects }, snapshot.sources));
      },
      "databases.connection": async (msg, res: Respond) => {
        const sourceKey = typeof msg.sourceKey === "string" ? msg.sourceKey : "";
        const cwds = projectCwds();
        const snapshot = await scanDatabases(databases, cwds);
        const source = snapshot.sources.find((item) => item.key === sourceKey);
        const detail = snapshot.details.get(sourceKey) ?? {};
        try {
          const descriptor = source ? databaseDescriptor(source, detail) : { sourceKey, kind: "other" as const, host: "", port: 0 };
          res.reply(await databaseEndpoints.connection(sourceKey, source, descriptor, msg.includePassword === true));
        } catch (error) {
          if (error instanceof EndpointStoreError) return res.fail(error.code, error.message);
          res.fail("endpoint_allocation_failed", error instanceof Error ? error.message : String(error));
        }
      },
      "databases.forget": async (msg, res: Respond) => {
        const sourceKey = typeof msg.sourceKey === "string" ? msg.sourceKey : "";
        const cwds = projectCwds();
        const snapshot = await scanDatabases(databases, cwds);
        const known = snapshot.sources.some((item) => item.key === sourceKey);
        try {
          res.reply(await databaseEndpoints.forget(sourceKey, known));
        } catch (error) {
          if (error instanceof EndpointStoreError) return res.fail(error.code, error.message);
          res.fail("endpoint_allocation_failed", error instanceof Error ? error.message : String(error));
        }
      },
    },
  };
}
