// Area: daemon lifecycle (daemon.stop, daemon.restart), the protocol side of the Lifecycle command.
// The reply goes out first; the daemon then runs the same graceful shutdown as a signal (main.ts owns the sequence and exit code).
import type { DaemonTypes } from "./areas.ts";
import type { DaemonContext } from "./daemon-context.ts";
import type { Area, Handlers, Msg, Respond } from "./dispatch.ts";

export type DaemonAreaContext = Pick<DaemonContext, "lifecycle">;

export function createDaemonArea(ctx: DaemonAreaContext): Area<DaemonTypes> {
  const { lifecycle } = ctx;
  const refuseSystemd = (fail: Respond["fail"], verb: "stop" | "restart") =>
    fail("managed_by_systemd", `This Agent Deck is managed by systemd; use "systemctl --user ${verb} agent-deck.service"`);
  const handlers: Handlers<DaemonTypes> = {
    "daemon.stop": (_msg: Msg<"daemon.stop">, r: Respond) => {
      if (lifecycle.managedBySystemd) return refuseSystemd(r.fail, "stop");
      r.reply({});
      setImmediate(() => lifecycle.stop());
    },
    "daemon.restart": (_msg: Msg<"daemon.restart">, r: Respond) => {
      if (lifecycle.managedBySystemd) return refuseSystemd(r.fail, "restart");
      if (!lifecycle.launcher || lifecycle.attached)
        return r.fail("restart_unavailable", `${lifecycle.attached ? "This Agent Deck was started by another computer's attach" : "This Agent Deck was not started by the agent-deck launcher"}; stop it and start it again`);
      r.reply({});
      setImmediate(() => lifecycle.restart());
    },
  };
  return { handlers };
}
