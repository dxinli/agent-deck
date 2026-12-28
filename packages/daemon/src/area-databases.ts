// Area: Databases discovery (ADR-0035). `databases.list` is Hub-local and runs one bounded Machine scan.
import type { DaemonContext } from "./daemon-context.ts";
import type { Area, Respond } from "./dispatch.ts";
import { listDatabases } from "./databases.ts";

export type DatabasesTypes = "databases.list";

export type DatabasesAreaContext = Pick<DaemonContext, "databases" | "projects" | "allowed">;

export function createDatabasesArea(ctx: DatabasesAreaContext): Area<DatabasesTypes> {
  const { databases, projects, allowed } = ctx;
  return {
    handlers: {
      "databases.list": async (_msg, res: Respond) => {
        const projectCwds = projects
          .list([])
          .map((cwd) => allowed(cwd))
          .filter((cwd): cwd is string => !!cwd);
        res.reply(await listDatabases(databases, projectCwds));
      },
    },
  };
}
