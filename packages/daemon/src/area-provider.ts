// Area: Provider apply (ADR-0049): preview and apply the narrow message family, Hub only.
import { MAX_PROVIDER_APPLY_TOTAL_BYTES } from "@agent-deck/protocol";
import type { ProviderTypes } from "./areas.ts";
import type { DaemonContext } from "./daemon-context.ts";
import type { Area, Handlers, Respond } from "./dispatch.ts";
import { ProviderApplyError, applyProvider, previewProvider } from "./provider-apply.ts";

export type ProviderAreaContext = Pick<DaemonContext, "claudeDir" | "codexHome" | "piAgentDir">;

const requestBytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
  } catch {
    return Infinity;
  }
};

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
  const handle = (msg: unknown, r: Respond, fn: () => unknown) => {
    // Cap the whole serialized request before parsing: client-supplied extra fields count too and never reach the parser.
    if (requestBytes(msg) > MAX_PROVIDER_APPLY_TOTAL_BYTES) return r.fail("too_large", `request exceeds the ${MAX_PROVIDER_APPLY_TOTAL_BYTES} byte limit`);
    return run(fn, r);
  };
  const dirs = () => ({ claudeDir: ctx.claudeDir, codexHome: ctx.codexHome, piAgentDir: ctx.piAgentDir });
  const handlers: Handlers<ProviderTypes> = {
    "provider.preview": (msg, r) => handle(msg, r, () => previewProvider(dirs(), (msg as { input?: unknown }).input)),
    "provider.apply": (msg, r) => handle(msg, r, () => applyProvider(dirs(), (msg as { input?: unknown }).input)),
  };
  return { handlers };
}
