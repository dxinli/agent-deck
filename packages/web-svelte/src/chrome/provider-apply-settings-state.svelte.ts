// Shared state machine for the three Provider apply blocks (ADR-0049): picks a file, previews over the WebSocket and
// applies the same uploaded content, with one request sequence per CLI so stale replies never overwrite newer state.
import { MAX_PROVIDER_APPLY_BYTES, type ProviderApplyInput, type ProviderApplyPreviewResult, type ProviderApplyResult } from "@agent-deck/protocol";
import type { Request, RequestError } from "@web/client.ts";
import { t } from "@/lib/runes/i18n.svelte";

export type ProviderApplySlot = "primary" | "secondary";

export type ProviderApplyCliState = {
  files: Record<ProviderApplySlot, { name?: string; text?: string }>;
  preview?: ProviderApplyPreviewResult;
  applied?: ProviderApplyResult;
  error?: string;
  busy?: "preview" | "apply";
};

const emptyState = (): ProviderApplyCliState => ({ files: { primary: {}, secondary: {} } });

export class ProviderApplyCliStateController {
  state = $state.raw<ProviderApplyCliState>(emptyState());
  #requestId = 0;
  readonly #request: <T>(msg: Request) => Promise<T>;
  readonly #inputOf: (state: ProviderApplyCliState) => ProviderApplyInput | undefined;

  constructor(request: <T>(msg: Request) => Promise<T>, inputOf: (state: ProviderApplyCliState) => ProviderApplyInput | undefined) {
    this.#request = request;
    this.#inputOf = inputOf;
  }

  get canApply(): boolean {
    const state = this.state;
    return !!state.preview && state.preview.diff.length > 0 && !state.busy && !state.applied && this.#inputOf(state) !== undefined;
  }

  #errorText(e: unknown): string {
    const err = e as RequestError;
    if (err?.code === "too_large") return t("settings.provider.error.tooLarge");
    if (err?.code === "unknown_type") return t("settings.provider.error.unsupported");
    return err?.message || t("settings.provider.error.failed");
  }

  #setFileError(slot: ProviderApplySlot, name: string, error: string): void {
    this.state = {
      ...this.state,
      files: { ...this.state.files, [slot]: { name } },
      preview: undefined,
      applied: undefined,
      error,
      busy: undefined,
    };
  }

  async pickFile(slot: ProviderApplySlot, event: Event): Promise<void> {
    const el = event.currentTarget as HTMLInputElement;
    const file = el.files?.[0];
    // Clear the input so picking the same file again fires `change` (a fresh preview, also after Apply).
    el.value = "";
    if (file) await this.pick(slot, file);
  }

  async pick(slot: ProviderApplySlot, file: File): Promise<void> {
    const requestId = ++this.#requestId;
    if (file.size > MAX_PROVIDER_APPLY_BYTES) {
      this.#setFileError(slot, file.name, t("settings.provider.error.tooLarge"));
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch {
      if (requestId !== this.#requestId) return;
      this.#setFileError(slot, file.name, t("settings.provider.error.read"));
      return;
    }
    if (requestId !== this.#requestId) return;
    const files = { ...this.state.files, [slot]: { name: file.name, text } };
    this.state = { ...this.state, files, preview: undefined, applied: undefined, error: undefined, busy: undefined };
    if (files.primary.text !== undefined) await this.preview();
  }

  async clear(slot: ProviderApplySlot): Promise<void> {
    ++this.#requestId;
    const files = { ...this.state.files, [slot]: {} };
    this.state = { ...this.state, files, preview: undefined, applied: undefined, error: undefined, busy: undefined };
    if (files.primary.text !== undefined) await this.preview();
  }

  async preview(): Promise<void> {
    const input = this.#inputOf(this.state);
    if (!input) return;
    const requestId = ++this.#requestId;
    this.state = { ...this.state, preview: undefined, applied: undefined, error: undefined, busy: "preview" };
    try {
      const preview = await this.#request<ProviderApplyPreviewResult>({ type: "provider.preview", input });
      if (requestId !== this.#requestId) return;
      this.state = { ...this.state, preview, busy: undefined };
    } catch (e) {
      if (requestId !== this.#requestId) return;
      this.state = { ...this.state, preview: undefined, error: this.#errorText(e), busy: undefined };
    }
  }

  async apply(): Promise<void> {
    const input = this.#inputOf(this.state);
    const state = this.state;
    if (!input || !state.preview || state.preview.diff.length === 0 || state.busy || state.applied) return;
    const requestId = ++this.#requestId;
    this.state = { ...this.state, busy: "apply", error: undefined };
    try {
      const applied = await this.#request<ProviderApplyResult>({ type: "provider.apply", input });
      if (requestId !== this.#requestId) return;
      this.state = { ...this.state, applied, busy: undefined };
    } catch (e) {
      if (requestId !== this.#requestId) return;
      this.state = { ...this.state, error: this.#errorText(e), busy: undefined };
    }
  }
}
