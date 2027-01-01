// Area: Provider apply (ADR-0049): preview and apply the narrow message family, Hub only.
import type { ProviderTypes } from "./areas.ts";
import type { DaemonContext } from "./daemon-context.ts";
import type { Area, Handlers, Respond } from "./dispatch.ts";
import { ProviderApplyError, applyProvider, previewProvider } from "./provider-apply.ts";

export type ProviderAreaContext = Pick<DaemonContext, "claudeDir" | "codexHome" | "piAgentDir">;

export function createProviderArea(ctx: ProviderAreaContext): Area<ProviderTypes> {
  const run = (fn: () => unknown, { reply, fail }: Respond) => {
    try {
      reply(fn());
    } catch (e) {
      // Uploaded content never goes into an error message or the daemon log; known failures carry fixed, safe copy.
      if (e instanceof ProviderApplyError) return fail(e.code, e.message);
      return fail("internal_error", "Provider apply failed");
    }
  };
  const dirs = () => ({ claudeDir: ctx.claudeDir, codexHome: ctx.codexHome, piAgentDir: ctx.piAgentDir });
  const handlers: Handlers<ProviderTypes> = {
    "provider.preview": (msg, r) => run(() => previewProvider(dirs(), (msg as { input?: unknown }).input), r),
    "provider.apply": (msg, r) => run(() => applyProvider(dirs(), (msg as { input?: unknown }).input), r),
  };
  return { handlers };
}
