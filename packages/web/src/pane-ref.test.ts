// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { artifactRef, editorKey, editorKeyParts, filesystemRef, homeTerminalRef, isStandalone, narrowPaneFor, partIdOf, fileRef, standaloneOwner, identityOf, isItem, isPaneRef, kindOf, pathOf, ownerOf, paneTabFor, paneTabTitle, parseRef, refOf, sideOfRef, splittable } from "./pane-ref.ts";

const U = "0f8e7d6c-1234-4abc-8def-0123456789ab";

describe("pane refs", () => {
  it("parseRef reads plan, files and graph refs and rejects sessions, new, focus, other kinds and bad uuids", () => {
    expect(parseRef(`plan:${U}`)).toEqual({ kind: "plan", owner: U });
    for (const id of [U.toUpperCase().replace("PLAN", "plan"), `plan:${U.toUpperCase()}`, U, "new", "focus", `changes:${U}`, `files:${U.toUpperCase()}`, "plan:abc", `plan:${U}x`, "", undefined]) expect(parseRef(id)).toBeUndefined();
    expect(isPaneRef(`plan:${U}`)).toBe(true);
    expect(isPaneRef(U)).toBe(false);
    expect(isPaneRef(undefined)).toBe(false);
    expect(parseRef(`files:${U}`)).toEqual({ kind: "files", owner: U });
    expect(parseRef(`graph:${U}`)).toEqual({ kind: "graph", owner: U });
    expect(kindOf(`plan:${U}`)).toBe("plan");
    expect(kindOf(U)).toBeUndefined();
  });
  it("GH-398 splittable is true for plan, files and terminal refs and false for Git graph, sessions and junk", () => {
    for (const k of ["plan", "files", "terminal"]) expect(splittable(`${k}:${U}`)).toBe(true);
    for (const x of [`graph:${U}`, U, "new", ""]) expect(splittable(x)).toBe(false);
  });
  it("terminal refs parse and are one per folder", () => {
    const V = U.replace("0f8e", "1f8e");
    const W = U.replace("0f8e", "2f8e");
    const cwd = (o: string) => (o === W ? "/p/other" : "/p/demo");
    expect(parseRef(`terminal:${U}`)).toEqual({ kind: "terminal", owner: U });
    expect(paneTabFor([`terminal:${U}`], "terminal", V, cwd)).toBe(`terminal:${U}`);
    expect(paneTabFor([`terminal:${U}`], "terminal", W, cwd)).toBe(`terminal:${W}`);
  });
  it("identityOf is <kind>@<cwd> for per-folder kinds, the ref for an unknown cwd", () => {
    const cwd = (o: string) => (o === U ? "/p/demo" : undefined);
    expect(identityOf(`files:${U}`, cwd)).toBe("files@/p/demo");
    expect(identityOf(`graph:${U}`, cwd)).toBe("graph@/p/demo");
    expect(identityOf(`plan:${U}`, cwd)).toBe("plan@/p/demo");
    expect(identityOf(`tickets:${U}`, cwd)).toBe("tickets@/p/demo");
    const V = U.replace("0f8e", "1f8e");
    expect(identityOf(`files:${V}`, cwd)).toBe(`files:${V}`);
    expect(identityOf(U, cwd)).toBe(U);
  });
  it("paneTabFor returns the open tab of another session in the same folder, else a new ref; never matches across kinds or folders", () => {
    const V = U.replace("0f8e", "1f8e");
    const W = U.replace("0f8e", "2f8e");
    const cwd = (o: string) => (o === W ? "/p/other" : "/p/demo");
    expect(paneTabFor([U, `files:${U}`], "files", V, cwd)).toBe(`files:${U}`);
    expect(paneTabFor([U, `files:${U}`], "graph", V, cwd)).toBe(`graph:${V}`);
    expect(paneTabFor([U, `files:${U}`], "files", W, cwd)).toBe(`files:${W}`);
    expect(paneTabFor([`plan:${U}`], "plan", V, cwd)).toBe(`plan:${U}`);
    expect(paneTabFor([`plan:${U}`], "plan", W, cwd)).toBe(`plan:${W}`);
    expect(paneTabFor([`tickets:${U}`], "tickets", V, cwd)).toBe(`tickets:${U}`);
  });
  it("paneTabTitle gives \"Files · demo\" and \"Git graph · demo · feature\"", () => {
    expect(paneTabTitle("plan", "Fix bug")).toBe("Spec · Fix bug");
    expect(paneTabTitle("tickets", "Fix bug")).toBe("Tickets · Fix bug");
    expect(paneTabTitle("files", "demo")).toBe("Files · demo");
    expect(paneTabTitle("graph", "demo · feature")).toBe("Git graph · demo · feature");
  });
});

describe("GH-399 file refs", () => {
  const V = U.replace("0f8e", "1f8e");
  it("parse and refOf a file ref, POSIX and Windows path; junk rejected", () => {
    for (const path of ["/p/a.ts", "C:\\a\\b.ts", "/p/with space:colon.ts"]) {
      expect(parseRef(`file:${U}:${path}`)).toEqual({ kind: "file", owner: U, path });
      expect(refOf(parseRef(`file:${U}:${path}`)!)).toBe(`file:${U}:${path}`);
      expect(fileRef(U, path)).toBe(`file:${U}:${path}`);
      expect(pathOf(`file:${U}:${path}`)).toBe(path);
    }
    for (const id of [`file:${U}`, `file:${U}:`, `file:abc:/p/a.ts`, `file:${U.toUpperCase()}:/p/a.ts`, `files:${U}:/p/a.ts`]) expect(parseRef(id)).toBeUndefined();
    expect(pathOf(`plan:${U}`)).toBeUndefined();
    expect(ownerOf(`file:${U}:/p/a.ts`)).toBe(U);
  });
  it("a standalone file tab (GH-1112): the owner is the encoded side, the path may hold colons; no session behind it", () => {
    expect(parseRef("file:@local:C:\a\b.ts")).toEqual({ kind: "file", owner: "@local", path: "C:\a\b.ts" });
    const ref = fileRef(standaloneOwner("wsl:Ubuntu"), "/a/b.ts");
    expect(ref).toBe("file:@wsl%3AUbuntu:/a/b.ts");
    expect(parseRef(ref)).toEqual({ kind: "file", owner: "@wsl%3AUbuntu", path: "/a/b.ts" });
    expect(refOf(parseRef(ref)!)).toBe(ref);
    expect(isStandalone(ref)).toBe(true);
    expect(isStandalone(`file:${U}:/p/a.ts`)).toBe(false);
    expect(isStandalone(`plan:${U}`)).toBe(false);
  });
  it("identity is Side + normalized path; paneTabFor finds the open file tab on the same Side only", () => {
    const cwd = () => "/p";
    expect(identityOf(`file:${U}:/p/a.ts`, cwd)).toBe(editorKey("local", "/p/a.ts"));
    expect(identityOf(`file:${V}:/p/a.ts`, cwd)).toBe(editorKey("local", "/p/a.ts"));
    expect(identityOf(`file:${U}:/p/a.ts`, cwd, () => "wsl:Ubuntu")).toBe(editorKey("wsl:Ubuntu", "/p/a.ts"));
    expect(paneTabFor([`file:${U}:/p/a.ts`], "file", V, cwd, "/p/a.ts")).toBe(`file:${U}:/p/a.ts`);
    expect(paneTabFor([`file:${U}:/p/a.ts`], "file", V, cwd, "/p/b.ts")).toBe(`file:${V}:/p/b.ts`);
    // The same absolute path on another Side is a different editor tab.
    expect(identityOf(`file:${U}:/p/a.ts`, cwd, () => "wsl:Ubuntu")).not.toBe(identityOf(`file:${U}:/p/a.ts`, cwd));
    expect(paneTabFor(["file:@wsl%3AUbuntu:/p/a.ts"], "file", V, cwd, "/p/a.ts", undefined, () => "local")).toBe(`file:${V}:/p/a.ts`);
    expect(paneTabFor(["file:@wsl%3AUbuntu:/p/a.ts", `file:${U}:/p/a.ts`], "file", V, cwd, "/p/a.ts", undefined, () => "local")).toBe(`file:${U}:/p/a.ts`);
    expect(identityOf(`file:@wsl%3AUbuntu:/p/a.ts`, cwd)).toBe(editorKey("wsl:Ubuntu", "/p/a.ts"));
  });
  it("editorKey normalizes the path and keeps the Side encoded; editorKeyParts reverses it", () => {
    expect(editorKey("local", "/p//a.ts")).toBe("file@local:/p/a.ts");
    expect(editorKey("wsl:Ubuntu", "/p/a.ts")).toBe("file@wsl%3AUbuntu:/p/a.ts");
    expect(editorKeyParts("file@wsl%3AUbuntu:/p/a.ts")).toEqual({ side: "wsl:Ubuntu", path: "/p/a.ts" });
    expect(editorKeyParts("file@local:/p/a.ts")).toEqual({ side: "local", path: "/p/a.ts" });
    expect(editorKeyParts("plan:0f8e7d6c-1234-4abc-8def-0123456789ab")).toBeUndefined();
    expect(editorKeyParts("file@%zz:/p/a.ts")).toBeUndefined();
  });
  it("standalone file tabs keep their Side; Filesystem and HOME Terminal are one per Side", () => {
    expect(identityOf("file:@wsl%3AUbuntu:/p/a.ts", () => "/p")).toBe(editorKey("wsl:Ubuntu", "/p/a.ts"));
    expect(identityOf(filesystemRef("wsl:Ubuntu"), () => undefined)).toBe(filesystemRef("wsl:Ubuntu"));
    expect(identityOf(homeTerminalRef("wsl:Ubuntu"), () => undefined)).toBe(homeTerminalRef("wsl:Ubuntu"));
    expect(sideOfRef(filesystemRef("wsl:Ubuntu"))).toBe("wsl:Ubuntu");
    expect(sideOfRef(homeTerminalRef("local"))).toBe("local");
    expect(isStandalone(filesystemRef("local"))).toBe(true);
    expect(isStandalone(homeTerminalRef("local"))).toBe(true);
    expect(paneTabFor([filesystemRef("local")], "filesystem", standaloneOwner("local"), () => undefined)).toBe(filesystemRef("local"));
    expect(paneTabFor([filesystemRef("local")], "filesystem", standaloneOwner("wsl:Ubuntu"), () => undefined)).toBe(filesystemRef("wsl:Ubuntu"));
  });
  it("narrow screens show file tabs and standalone pages in the session pane", () => {
    expect(narrowPaneFor("session", U, true)).toBe("session");
    expect(narrowPaneFor("session", `file:${U}:/p/a.ts`, true)).toBe("session");
    expect(narrowPaneFor("session", `file:@local:/p/a.ts`, true)).toBe("session");
    expect(narrowPaneFor("session", filesystemRef("local"), true)).toBe("session");
    expect(narrowPaneFor("session", homeTerminalRef("local"), true)).toBe("session");
    expect(narrowPaneFor("session", `plan:${U}`, true)).toBe("plan");
    expect(narrowPaneFor("files", U, true)).toBe("files");
    expect(narrowPaneFor("graph", U, false)).toBe("files");
  });
  it("file tabs are splittable items with the label File", () => {
    expect(splittable(`file:${U}:/p/a.ts`)).toBe(true);
    expect(isItem(`file:${U}:/p/a.ts`)).toBe(true);
    expect(isItem(`files:${U}`)).toBe(false);
    expect(isItem(U)).toBe(false);
  });
});

describe("GH-400 artifact refs", () => {
  it("parse and refOf round trip; a part id with a colon too; uppercase uuid and empty part rejected", () => {
    for (const part of ["toolu_01X", "a:b:c"]) {
      const ref = `artifact:${U}:${part}`;
      expect(parseRef(ref)).toEqual({ kind: "artifact", owner: U, part });
      expect(refOf(parseRef(ref)!)).toBe(ref);
      expect(artifactRef(U, part)).toBe(ref);
      expect(partIdOf(ref)).toBe(part);
    }
    for (const id of [`artifact:${U}`, `artifact:${U}:`, `artifact:${U.toUpperCase()}:toolu_01X`, `artifact:abc:toolu_01X`]) expect(parseRef(id)).toBeUndefined();
    expect(partIdOf(`plan:${U}`)).toBeUndefined();
    expect(ownerOf(`artifact:${U}:toolu_01X`)).toBe(U);
  });
  it("an artifact is a splittable item labeled Artifact; its identity is the ref", () => {
    const ref = `artifact:${U}:toolu_01X`;
    expect(isItem(ref)).toBe(true);
    expect(splittable(ref)).toBe(true);
    expect(identityOf(ref, () => "/p")).toBe(ref);
  });
  it("paneTabFor finds the open artifact tab of the same owner and part", () => {
    const ref = artifactRef(U, "toolu_01X");
    expect(paneTabFor([ref], "artifact", U, () => "/p", undefined, "toolu_01X")).toBe(ref);
    expect(paneTabFor([ref], "artifact", U, () => "/p", undefined, "toolu_02")).toBe(artifactRef(U, "toolu_02"));
  });
});

describe("GH-176 artifacts kind", () => {
  it("parseRef/refOf round-trip artifacts:<uuid>; it is a kind, not an item, and splittable", () => {
    expect(parseRef(`artifacts:${U}`)).toEqual({ kind: "artifacts", owner: U });
    expect(refOf({ kind: "artifacts", owner: U })).toBe(`artifacts:${U}`);
    expect(isItem(`artifacts:${U}`)).toBe(false);
    expect(splittable(`artifacts:${U}`)).toBe(true);
    expect(parseRef(`artifacts:${U}x`)).toBeUndefined();
    expect(paneTabTitle("artifacts", "Fix")).toBe("Artifacts · Fix");
  });
});

describe("addon pane refs (GH-516)", () => {
  const ref = `addon:example:stats:${U}`;
  it("parseRef/refOf round-trip an addon pane ref; the kind is the pane id", () => {
    expect(parseRef(ref)).toEqual({ kind: "addon:example:stats", owner: U });
    expect(refOf(parseRef(ref)!)).toBe(ref);
    expect(kindOf(ref)).toBe("addon:example:stats");
    expect(ownerOf(ref)).toBe(U);
    expect(isPaneRef(ref)).toBe(true);
    expect(parseRef(`addon:Example:stats:${U}`)).toBeUndefined();
    expect(parseRef(`s:${U}`)).toBeUndefined();
  });
  it("identityOf of an addon ref is the ref (one per view per owner session); it is splittable", () => {
    expect(identityOf(ref, () => "/p")).toBe(ref);
    expect(paneTabFor([ref], "addon:example:stats", U, () => "/p")).toBe(ref);
    expect(splittable(ref)).toBe(true);
  });
});

describe("databases standalone page", () => {
  it("is one ref per browser, standalone, with no Side owner, and keeps its plain title", () => {
    expect(parseRef("databases")).toEqual({ kind: "databases", owner: "" });
    expect(refOf({ kind: "databases", owner: "" })).toBe("databases");
    expect(isPaneRef("databases")).toBe(true);
    expect(isStandalone("databases")).toBe(true);
    expect(sideOfRef("databases")).toBeUndefined();
    expect(identityOf("databases", () => undefined)).toBe("databases");
    expect(narrowPaneFor("session", "databases", true)).toBe("session");
    expect(paneTabFor([], "databases", "", () => undefined)).toBe("databases");
    expect(paneTabFor(["databases"], "databases", "", () => undefined)).toBe("databases");
    expect(paneTabTitle("databases", "")).toBe("Databases");
  });
});
