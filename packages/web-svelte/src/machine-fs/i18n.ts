import type { Key, Vars } from "@web/i18n.ts";
import { t } from "@/lib/runes/i18n.svelte";

/** Filesystem-page catalog keys are added by the shell integration; keep the namespace checked here. */
export type FilesystemKey = `app.filesystem.${string}`;

export const ft = (key: FilesystemKey, vars?: Vars) => t(key as Key, vars);

export const ftError = (key: FilesystemKey, message: string) => ft(key, { message });
