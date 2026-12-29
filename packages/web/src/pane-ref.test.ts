// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { editorKey, editorKeyParts, isLegacyDatabasesRef, isLegacyMachineRef, legacyTabOwner } from "./pane-ref.ts";

const U = "0f8e7d6c-1234-4abc-8def-0123456789ab";

describe("removed main-area tab ids (ADR-0040)", () => {
  it("recovers the owner Session from old Pane, addon pane, Session file and artifact tab ids", () => {
    for (const kind of ["plan", "tickets", "files", "graph", "terminal", "artifacts"]) {
      expect(legacyTabOwner(`${kind}:${U}`), kind).toBe(U);
    }
    expect(legacyTabOwner(`addon:example:stats:${U}`)).toBe(U);
    for (const legacy of [`file:${U}:/p/a.ts`, `file:${U}:C:\\p\\a.ts`, `file:${U}:/p/a b:c.ts`, `artifact:${U}:p1`, `artifact:${U}:toolu_01X`, `artifact:${U}:a:b:c`]) {
      expect(legacyTabOwner(legacy), legacy).toBe(U);
    }
  });

  it("does not treat sessions, the New session tab, removed machine/DB ids or malformed ids as Pane/item tabs", () => {
    for (const id of [U, "new", "focus", "databases", "file:@local:/p/a.ts", "filesystem:@local", "home-terminal:@wsl%3AUbuntu", `plan:${U.toUpperCase()}`, "plan:abc", `plan:${U}x`, `file:${U}`, `file:${U}:`, "file:abc:/p/a.ts", `file:${U.toUpperCase()}:/p/a.ts`, `artifact:${U}`, `artifact:${U}:`, `artifact:abc:p1`, `artifact:${U.toUpperCase()}:p1`, `addon:Example:stats:${U}`, `s:${U}`, "", undefined]) {
      expect(legacyTabOwner(id), String(id)).toBeUndefined();
    }
  });

  it("recognizes the removed standalone machine pages/files and Databases tab ids only for cleanup", () => {
    for (const id of ["file:@local:/p/a.ts", "file:@local:C:\\a\\b.ts", "file:@wsl%3AUbuntu:/a/b.ts", "filesystem:@local", "home-terminal:@wsl%3AUbuntu"]) {
      expect(isLegacyMachineRef(id), id).toBe(true);
      expect(legacyTabOwner(id), id).toBeUndefined();
    }
    for (const id of ["databases"]) {
      expect(isLegacyDatabasesRef(id), id).toBe(true);
      expect(isLegacyMachineRef(id), id).toBe(false);
    }
    for (const id of ["file:@", "filesystem:local", "home-terminal:", "databases:x", "/tools/databases", "", undefined]) {
      expect(isLegacyMachineRef(id), String(id)).toBe(false);
      expect(isLegacyDatabasesRef(id), String(id)).toBe(false);
    }
  });
});

describe("editor keys", () => {
  it("editorKey normalizes the path and keeps the Side encoded; editorKeyParts reverses it", () => {
    expect(editorKey("local", "/p//a.ts")).toBe("file@local:/p/a.ts");
    expect(editorKey("wsl:Ubuntu", "/p/a.ts")).toBe("file@wsl%3AUbuntu:/p/a.ts");
    expect(editorKeyParts("file@wsl%3AUbuntu:/p/a.ts")).toEqual({ side: "wsl:Ubuntu", path: "/p/a.ts" });
    expect(editorKeyParts("file@local:/p/a.ts")).toEqual({ side: "local", path: "/p/a.ts" });
    expect(editorKeyParts(`plan:${U}`)).toBeUndefined();
    expect(editorKeyParts("file@%zz:/p/a.ts")).toBeUndefined();
  });
});
