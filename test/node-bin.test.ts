import { describe, expect, it } from "vitest";
import { resolveNodeCommand } from "../server/node-bin";

const base = { platform: "linux" as const, home: "/home/u", execPath: "/Apps/Electron" };
const exec = (...paths: string[]) => (p: string) => paths.includes(p);

describe("resolveNodeCommand", () => {
  it("uses execPath outside Electron", () => {
    expect(resolveNodeCommand({}, { ...base, isElectron: false, isExecutable: () => false })).toEqual({ command: "/Apps/Electron", env: {} });
  });
  it("prefers PASEO_TASKS_NODE_BIN, then PATH, then known locations", () => {
    const d = { ...base, isElectron: true };
    expect(resolveNodeCommand({ PASEO_TASKS_NODE_BIN: "/x/node", PATH: "/a" }, { ...d, isExecutable: exec("/x/node", "/a/node") }).command).toBe("/x/node");
    expect(resolveNodeCommand({ PATH: "/a:/b" }, { ...d, isExecutable: exec("/b/node", "/opt/homebrew/bin/node") }).command).toBe("/b/node");
    expect(resolveNodeCommand({}, { ...d, isExecutable: exec("/usr/local/bin/node", "/home/u/.volta/bin/node") }).command).toBe("/usr/local/bin/node");
    expect(resolveNodeCommand({}, { ...d, isExecutable: exec("/home/u/.volta/bin/node") }).command).toBe("/home/u/.volta/bin/node");
  });
  it("skips a non-executable override and uses node.exe on Windows", () => {
    expect(resolveNodeCommand({ PASEO_TASKS_NODE_BIN: "/x/node", PATH: "/a" }, { ...base, isElectron: true, isExecutable: exec("/a/node") }).command).toBe("/a/node");
    expect(resolveNodeCommand({ PATH: "/a" }, { ...base, isElectron: true, platform: "win32", isExecutable: exec("/a/node.exe") }).command).toBe("/a/node.exe");
  });
  it("falls back to execPath as node when nothing is found", () => {
    expect(resolveNodeCommand({}, { ...base, isElectron: true, isExecutable: () => false })).toEqual({ command: "/Apps/Electron", env: { ELECTRON_RUN_AS_NODE: "1" } });
  });
});
