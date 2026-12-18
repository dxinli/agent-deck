// Test helper: builds a Claude Code CLI adapter from the manager options the Claude tests used before GH-49 moved
// them behind the CliAdapter seam (mechanical test update; no behaviour assertion changed).
import { createClaudeAdapter } from "../../src/cli/claude.ts";
import type { CliAdapter, CliTranscriptProbe, CliTranscriptRef } from "../../src/cli/adapter.ts";
import type { TuiManagerOptions } from "../../src/tui-session/manager.ts";

export type ClaudeTestManagerOptions = Partial<TuiManagerOptions> & {
  claudeBin?: () => string;
  envFor?: (cwd: string) => NodeJS.ProcessEnv;
  projectsDir?: string;
  claudeDir?: string;
  transcript?: CliTranscriptProbe;
  mainOf?: (ref: CliTranscriptRef) => Promise<readonly unknown[]>;
  incrementalTranscripts?: boolean;
  imageBases?: string[];
};

export function withClaudeCli(o: ClaudeTestManagerOptions): TuiManagerOptions {
  const { claudeBin, envFor, projectsDir, claudeDir, transcript, mainOf, incrementalTranscripts, imageBases, cli, ...rest } = o;
  const adapter: CliAdapter =
    cli ??
    createClaudeAdapter({
      ...(claudeBin && { claudeBin }),
      ...(envFor && { envFor }),
      ...(projectsDir !== undefined && { projectsDir }),
      ...(claudeDir !== undefined && { claudeDir }),
      ...(transcript !== undefined && { transcript }),
      ...(mainOf !== undefined && { mainOf }),
      ...(incrementalTranscripts !== undefined && { incrementalTranscripts }),
      ...(imageBases !== undefined && { imageBases }),
    });
  return { ...(rest as TuiManagerOptions), cli: adapter };
}