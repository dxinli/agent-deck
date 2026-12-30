// The commit message generator settings (GH-984) in one module store, so the commit box reads them without props (the same way as labels.ts):
// the global `git.commitMessage*` keys and the Project overrides. The daemon decides the real engine; this is only the box's hint.
import { LOCAL_SIDE, isCommitMessageFormat, type CommitMessageFormat, type Settings } from "@agent-deck/protocol";

export type CommitGenerator = { model: string; format: CommitMessageFormat };
type State = { global: CommitGenerator; overrides: Settings["projects"]["overrides"] };
const EMPTY: State = { global: { model: "haiku", format: "off" }, overrides: {} };
let cur = EMPTY;
const subs = new Set<() => void>();

/** From settings.get and settings_changed; an older daemon has none of the keys (Claude on haiku, as before). */
export function setCommitGenerator(s: Settings) {
  const format = isCommitMessageFormat(s.git?.commitMessageFormat) ? s.git!.commitMessageFormat : "off";
  const next: State = { global: { model: s.git?.commitMessageModel || "haiku", format }, overrides: s.projects?.overrides ?? {} };
  if (JSON.stringify(next) === JSON.stringify(cur)) return;
  cur = next;
  subs.forEach((f) => f());
}
export const subscribeCommitGenerator = (f: () => void) => (subs.add(f), () => void subs.delete(f));
export const getCommitGeneratorState = () => cur;

/** The generator of the Project at `project`: its override fields over the global ones. The Project's Side is not known here: this machine's entry first, then another Side's. */
export function commitGeneratorOf(s: State, project: string | undefined): CommitGenerator {
  const sides = [LOCAL_SIDE, ...Object.keys(s.overrides).filter((x) => x !== LOCAL_SIDE)];
  const o = project === undefined ? undefined : sides.map((side) => (Object.hasOwn(s.overrides, side) && Object.hasOwn(s.overrides[side]!, project) ? s.overrides[side]![project]!.commitMessage : undefined)).find((x) => x);
  return { model: o?.model || s.global.model, format: isCommitMessageFormat(o?.format) ? o.format : s.global.format };
}
