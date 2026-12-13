// @module-tag contract
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SessionListItem } from "@claude-ui/protocol";
import { transcriptFile } from "../../src/claude-catalogue.ts";
import { createTranscriptKinds, entrypointOf, rememberKinds } from "../../src/tui-session/transcript-kind.ts";

const ID = "11111111-2222-3333-4444-555555555555";
const SDK = "99999999-8888-7777-6666-555555555555";
const row = (id: string, o: Partial<SessionListItem> = {}): SessionListItem => ({ id, cwd: "/p", state: "idle", model: "default", permissionMode: "default", effort: "default", mode: "sdk", permissionModes: [], title: id, lastActivity: 1, archived: false, transcript: true, ...o });
const writeTranscript = (projectsDir: string, cwd: string, id: string, entrypoint?: string) => {
  const file = transcriptFile(projectsDir, cwd, id);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ type: "mode", sessionId: id })}\n${JSON.stringify({ type: "user", sessionId: id, cwd, ...(entrypoint && { entrypoint }) })}\n`);
  return file;
};

describe("entrypointOf", { tags: ["regression"] }, () => {
  it("reads the CLI or SDK entrypoint from the transcript head; missing file and no marker are undefined", async () => {
    const projects = mkdtempSync(join(tmpdir(), "projects-"));
    expect(await entrypointOf(writeTranscript(projects, "/p", ID, "cli"))).toBe("cli");
    expect(await entrypointOf(writeTranscript(projects, "/p", SDK, "sdk-ts"))).toBe("sdk-ts");
    expect(await entrypointOf(writeTranscript(projects, "/p", "no-marker"))).toBeUndefined();
    expect(await entrypointOf(join(projects, "missing.jsonl"))).toBeUndefined();
  });
});

describe("createTranscriptKinds", { tags: ["regression"] }, () => {
  it("persists, reloads, and never demotes a terminal conversation to sdk", () => {
    const file = join(mkdtempSync(join(tmpdir(), "kinds-")), "transcript-kinds.json");
    const kinds = createTranscriptKinds(file);
    kinds.remember(ID, "sdk");
    kinds.remember(ID, "tui");
    kinds.remember(ID, "sdk");
    kinds.flush();
    expect(JSON.parse(readFileSync(file, "utf8")).kinds[ID]).toBe("tui");
    const again = createTranscriptKinds(file);
    expect(again.kind(ID)).toBe("tui");
    expect([...again.tuiIds()]).toEqual([ID]);
  });

  it("without a file it stays in memory and writes nothing", () => {
    const kinds = createTranscriptKinds();
    kinds.remember(ID, "tui");
    kinds.flush();
    expect(kinds.kind(ID)).toBe("tui");
  });
});

describe("force (the explicit handoff flip)", { tags: ["contract"] }, () => {
  it("writes sdk over a remembered tui kind and persists it; remember alone never does", () => {
    const file = join(mkdtempSync(join(tmpdir(), "kinds-")), "transcript-kinds.json");
    const kinds = createTranscriptKinds(file);
    kinds.remember(ID, "tui");
    // Automatic classification never demotes a terminal conversation...
    kinds.remember(ID, "sdk");
    kinds.flush();
    expect(createTranscriptKinds(file).kind(ID)).toBe("tui");
    // ...only the handoff flip does.
    kinds.force(ID, "sdk");
    expect(kinds.kind(ID)).toBe("sdk");
    expect([...kinds.tuiIds()]).toEqual([]);
    // The flip is not persisted until flush (the handoff flushes before it removes the terminal record).
    expect(createTranscriptKinds(file).kind(ID)).toBe("tui");
    kinds.flush();
    expect(createTranscriptKinds(file).kind(ID)).toBe("sdk");
  });
});

describe("rememberKinds", { tags: ["regression"] }, () => {
  it("takes a live holder's kind and classifies an unknown transcript by its first entrypoint", async () => {
    const projects = mkdtempSync(join(tmpdir(), "projects-"));
    writeTranscript(projects, "/p", ID, "cli");
    writeTranscript(projects, "/p", SDK, "sdk-ts");
    const kinds = createTranscriptKinds();
    await rememberKinds({
      items: [row(ID), row(SDK)],
      holders: new Map(),
      ownedByTui: new Set(),
      kinds,
      projectsDir: projects,
    });
    expect(kinds.kind(ID)).toBe("tui");
    expect(kinds.kind(SDK)).toBe("sdk");
  });

  it("a terminal holder wins over the transcript head; an SDK holder is not external", async () => {
    const kinds = createTranscriptKinds();
    await rememberKinds({
      items: [row(ID, { lastActivity: 2 }), row(SDK, { lastActivity: 1 })],
      holders: new Map([[ID, { sdk: false, status: "busy" }], [SDK, { sdk: true }]]),
      ownedByTui: new Set(),
      kinds,
      projectsDir: mkdtempSync(join(tmpdir(), "projects-")),
    });
    expect(kinds.kind(ID)).toBe("tui");
    expect(kinds.kind(SDK)).toBe("sdk");
  });

  it("leaves a claude-ui TUI Session's own transcript out", async () => {
    const projects = mkdtempSync(join(tmpdir(), "projects-"));
    writeTranscript(projects, "/p", ID, "cli");
    const kinds = createTranscriptKinds();
    await rememberKinds({ items: [row(ID)], holders: new Map(), ownedByTui: new Set([ID]), kinds, projectsDir: projects });
    expect(kinds.kind(ID)).toBeUndefined();
  });
});
