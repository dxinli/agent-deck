// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { canOpenSide, externalEntries, externalHow, isAndroidBrowser, isExternalId, loadRemoteSshHost, REMOTE_EDITORS, remoteEditorUri, remoteOpenFolder, remoteOpenHost, saveRemoteSshHost, type StorageLike } from "./open-external-menu.ts";
import { treeMenuSections } from "./file-tree-menu.ts";

const editors = [{ id: "code" as const, label: "VS Code" }, { id: "idea" as const, label: "IntelliJ IDEA" }];
const labels = (o: Parameters<typeof externalEntries>[0]) => externalEntries(o).map((e) => e.label);

describe("externalEntries (GH-612)", () => {
  it("a file: reveal named by the OS, detected editors, default app", () => {
    expect(labels({ isDir: false, editors, platform: "mac" })).toEqual(["Reveal in Finder", "Open in VS Code", "Open in IntelliJ IDEA", "Open with Default App"]);
    expect(labels({ isDir: false, editors: [], platform: "win" })).toEqual(["Reveal in File Explorer", "Open with Default App"]);
    expect(labels({ isDir: false, editors: [], platform: "other" })).toEqual(["Open Containing Folder", "Open with Default App"]);
  });
  it("custom editor: Open in <name>, own test id, before the default app", () => {
    expect(labels({ isDir: false, editors: [{ id: "custom", label: "My Editor" }], platform: "mac" })).toEqual(["Reveal in Finder", "Open in My Editor", "Open with Default App"]);
  });
  it("custom editor is dropped for a path in a Side", () => {
    expect(labels({ isDir: false, editors: [{ id: "custom", label: "My Editor" }], local: false, platform: "mac" })).toEqual(["Reveal in Finder", "Open with Default App"]);
  });
  it("a folder has no default app", () => expect(labels({ isDir: true, editors, platform: "mac" })).toEqual(["Reveal in Finder", "Open in VS Code", "Open in IntelliJ IDEA"]));
  it("deleted: every entry disabled; ids round-trip", () => {
    const e = externalEntries({ isDir: false, editors, disabled: true, platform: "mac" });
    expect(e.every((x) => x.disabled)).toBe(true);
    expect(isExternalId(e[1]!.id) && externalHow(e[1]!.id)).toBe("code");
    expect(isExternalId("copyPath")).toBe(false);
  });
  it("SSH Side: only editors that open remote paths, no reveal/default/custom; the title says SSH", () => {
    const all = [
      ...editors,
      { id: "cursor" as const, label: "Cursor" },
      { id: "idea" as const, label: "IntelliJ IDEA" },
      { id: "openidea" as const, label: "OpenIDEA" },
      { id: "winc" as const, label: "Winc" },
      { id: "custom" as const, label: "My Editor" },
    ];
    const e = externalEntries({ isDir: false, editors: all, remote: true, platform: "mac" });
    expect(e.map((x) => [x.id, x.label, x.testId])).toEqual([
      ["ext:code", "Open in VS Code", "ext-menu-code"],
      ["ext:cursor", "Open in Cursor", "ext-menu-cursor"],
      ["ext:openidea", "Open in OpenIDEA", "ext-menu-openidea"],
      ["ext:winc", "Open in Winc", "ext-menu-winc"],
    ]);
    expect(e.every((x) => /via SSH/.test(x.title ?? ""))).toBe(true);
    expect(externalEntries({ isDir: true, editors: all, remote: true, platform: "mac" }).map((x) => x.id)).toEqual(["ext:code", "ext:cursor", "ext:openidea", "ext:winc"]);
    expect(externalEntries({ isDir: false, editors: all, remote: true, disabled: true }).every((x) => x.disabled)).toBe(true);
    expect(externalEntries({ isDir: false, editors: [{ id: "idea", label: "IntelliJ IDEA" }, { id: "custom", label: "X" }], remote: true })).toEqual([]);
  });
});

describe("treeMenuSections with the section", () => {
  const ext = externalEntries({ isDir: false, editors: [], platform: "mac" });
  const ids = (s: ReturnType<typeof treeMenuSections>) => s.map((x) => x.map((e) => e.id));
  it("one section after the copy section; none without entries", () => {
    const f = { kind: "file", entry: { name: "a", path: "/p/a", isDir: false }, changed: false } as const;
    expect(ids(treeMenuSections(f, false, true, false, true, false, ext))[3]).toEqual(["ext:reveal", "ext:default"]);
    expect(treeMenuSections(f, false)).toHaveLength(4);
    expect(ids(treeMenuSections({ kind: "root" }, false, true, false, true, false, ext))[2]).toEqual(["ext:reveal", "ext:default"]);
  });
});

describe("canOpenSide", () => {
  it("this machine, WSL sides and SSH sides; not Docker", () => {
    expect(["local", "wsl:Ubuntu", "ssh:box"].map(canOpenSide)).toEqual([true, true, true]);
    expect(["docker:dev", "other"].map(canOpenSide)).toEqual([false, false]);
  });
});

describe("Remote browser Open in app (ADR 0032)", () => {
  it("detects Android browsers (no Open in app there)", () => {
    expect(isAndroidBrowser("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36")).toBe(true);
    expect(isAndroidBrowser("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")).toBe(false);
  });

  it("builds remote SSH URIs for VS Code, Cursor and OpenIDEA; Winc is not a Remote browser editor", () => {
    expect(remoteEditorUri("code", "devbox", "/home/me/code/project")).toBe("vscode://vscode-remote/ssh-remote+devbox/home/me/code/project");
    expect(remoteEditorUri("cursor", "me@host", "/srv/my project")).toBe("cursor://vscode-remote/ssh-remote+me%40host/srv/my%20project");
    expect(remoteEditorUri("openidea", "devbox", "/home/me/code/project")).toBe("openidea://open?ssh=devbox&project=%2Fhome%2Fme%2Fcode%2Fproject");
    expect(remoteEditorUri("openidea", "me@host", "/srv/my project")).toBe("openidea://open?ssh=me%40host&project=%2Fsrv%2Fmy%20project");
    expect(REMOTE_EDITORS.map((x) => x.id)).toEqual(["code", "cursor", "openidea"]);
  });

  it("files open their project root or parent folder; SSH Sides use their own alias, others the Hub host", () => {
    expect(remoteOpenFolder("/p/src/a.ts", false, "/p")).toBe("/p");
    expect(remoteOpenFolder("/srv/a.txt", false)).toBe("/srv");
    expect(remoteOpenFolder("/srv/dir", true, "/srv")).toBe("/srv/dir");
    expect(remoteOpenHost("ssh:box", "devbox")).toBe("box");
    expect(remoteOpenHost("local", " devbox ")).toBe("devbox");
  });

  it("persists the per-browser SSH host", () => {
    const map = new Map<string, string>();
    const storage: StorageLike = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) };
    expect(loadRemoteSshHost(storage)).toBe("");
    saveRemoteSshHost(" devbox ", storage);
    expect(loadRemoteSshHost(storage)).toBe("devbox");
    saveRemoteSshHost("", storage);
    expect(loadRemoteSshHost(storage)).toBe("");
  });
});
