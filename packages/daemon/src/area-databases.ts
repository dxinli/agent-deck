// Area: Databases discovery and Data endpoints (ADR-0036). A browser's `databases.*` is answered by the machine that owns
// the target sources: the Hub (absent / "local") allocates and listens Data endpoints itself; a Side (ADR-0046) answers a
// Hub-forwarded request with its raw sources/descriptor/Project scope and never touches its own endpoint store.
import type { DaemonContext } from "./daemon-context.ts";
import type { Area, Connection, Respond } from "./dispatch.ts";
import { databaseDescriptor, scanDatabases } from "./databases.ts";
import { EndpointStoreError } from "./databases-endpoints.ts";
import type { SideDatabasesConnectionReply, SideDatabasesForgetReply, SideDatabasesListReply } from "./databases-side.ts";

export type DatabasesTypes = "databases.list" | "databases.connection" | "databases.forget";

export type DatabasesAreaContext = Pick<DaemonContext, "databases" | "databaseEndpoints" | "projects" | "allowed">;

export function createDatabasesArea(ctx: DatabasesAreaContext, conn: Pick<Connection, "fromHub"> = { fromHub: false }): Area<DatabasesTypes> {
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
        if (conn.fromHub) return res.reply({ machine: snapshot.machine, projects: snapshot.projects, projectCwds: cwds } satisfies SideDatabasesListReply);
        res.reply(await databaseEndpoints.listResult({ machine: snapshot.machine, projects: snapshot.projects }, snapshot.sources));
      },
      "databases.connection": async (msg, res: Respond) => {
        const sourceKey = typeof msg.sourceKey === "string" ? msg.sourceKey : "";
        const cwds = projectCwds();
        const snapshot = await scanDatabases(databases, cwds);
        const source = snapshot.sources.find((item) => item.key === sourceKey);
        const detail = snapshot.details.get(sourceKey) ?? {};
        if (conn.fromHub) {
          if (!source) return res.reply({ source: null, descriptor: null, projectCwds: cwds } satisfies SideDatabasesConnectionReply);
          const full = databaseDescriptor(source, detail);
          // Side -> Hub descriptors carry a password only for an explicit includePassword action; the Hub adds its endpoint.
          const descriptor = msg.includePassword === true ? full : (({ password: _password, ...rest }) => rest)(full);
          return res.reply({ source, descriptor, projectCwds: cwds } satisfies SideDatabasesConnectionReply);
        }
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
        if (conn.fromHub) return res.reply({ known, projectCwds: cwds } satisfies SideDatabasesForgetReply);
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
