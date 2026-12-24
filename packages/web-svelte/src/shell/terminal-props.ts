// Props passed from the shell's terminal hosts to a terminal section/panel (the dock's and each terminal tab's).
import type { CliName } from "@agent-deck/protocol";

export type TermProps = {
  run?: { command: string; n: number };
  onRunStarted?: () => void;
  /** A CLI login terminal request (`"claude"`/`"codex"`): the panel starts its adapter's login command once shown. */
  login?: CliName;
  onLoginStarted?: () => void;
  shown: boolean;
  quiet: boolean;
  ensure: boolean;
  onEnsured: () => void;
  newTick: number;
  focusReq: number;
  onEmpty: () => void;
  onTerminals?: (n: number) => void;
  onSend?: (text: string) => void;
};
