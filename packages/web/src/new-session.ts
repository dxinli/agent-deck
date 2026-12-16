// Pure parts of the TUI new-session tab: the draft's project and title (the TUI launch block has no start options).
export type StartOptions = { draft?: string };
export type FirstMessage = { text: string; images: string[] } | { command: string };
export type DraftPick = { draft?: string };
export const NEW_DRAFT: DraftPick = {};
export const NEW_SESSION_MODES = [] as const;
export const draftStartMode = () => "default" as const;
export const projectEngines = (list: { engine: string }[]): string[] => list.map((e) => e.engine);
export const autoUnavailable = () => "";
export const isEngineStartError = () => false;
export const agentOfDraft = () => undefined;
export const timelineKey = (item: { kind: "part"; part: { id: string } } | { kind: "fold"; id: string }) => (item.kind === "part" ? item.part.id : item.id);
