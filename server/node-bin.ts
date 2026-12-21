import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export type NodeCommand = { command: string; env: Record<string, string> };

export type NodeBinDeps = {
  isElectron: boolean;
  execPath: string;
  platform: NodeJS.Platform;
  home: string;
  isExecutable: (path: string) => boolean;
};

const defaultDeps = (): NodeBinDeps => ({
  isElectron: Boolean(process.versions.electron),
  execPath: process.execPath,
  platform: process.platform,
  home: homedir(),
  isExecutable: (path) => {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
});

// Under Electron, process.execPath is the app binary and cannot run a plain .mjs script.
export function resolveNodeCommand(
  env: Record<string, string | undefined> = process.env,
  overrides: Partial<NodeBinDeps> = {},
): NodeCommand {
  const deps = { ...defaultDeps(), ...overrides };
  if (!deps.isElectron) return { command: deps.execPath, env: {} };

  const exe = deps.platform === "win32" ? "node.exe" : "node";
  const candidates = [
    env.PASEO_TASKS_NODE_BIN,
    ...(env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, exe)),
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    join(deps.home, ".volta", "bin", "node"),
  ];
  for (const candidate of candidates) {
    if (candidate && deps.isExecutable(candidate)) return { command: candidate, env: {} };
  }
  return { command: deps.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } };
}
