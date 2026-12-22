// Fork (FORK.md): recent presets per project and a base-branch check before dispatch.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PluginDatabase } from "./sqlite";

const run = promisify(execFile);

/** Preset names this project's tasks were dispatched to, most recent first, no repeats. */
export function listProjectRecentPresetNames(db: PluginDatabase, projectId: string, limit = 5): string[] {
  const rows = db
    .prepare<[string], { preset_name: string }>(
      `
        SELECT tt.preset_name
        FROM task_threads tt JOIN tasks t ON t.id = tt.task_id
        WHERE t.project_id = ? AND tt.preset_name <> ''
        ORDER BY tt.attached_at DESC, tt.id DESC
      `,
    )
    .all(projectId);
  const names: string[] = [];
  for (const row of rows) {
    if (!names.includes(row.preset_name)) names.push(row.preset_name);
    if (names.length >= limit) break;
  }
  return names;
}

async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["-C", cwd, ...args], { timeout: 10_000 });
    return stdout.trim();
  } catch {
    return null;
  }
}

/**
 * Explains why a new worktree cannot branch off `baseBranch` in the repository
 * at `repoRoot`, or returns null when it can — or when the repository is not
 * reachable from here (another machine), so the daemon decides.
 */
export async function describeMissingBaseBranch(input: {
  presetName: string;
  baseBranch: string;
  repoRoot: string;
}): Promise<string | null> {
  const { presetName, baseBranch, repoRoot } = input;
  if ((await git(repoRoot, ["rev-parse", "--is-inside-work-tree"])) !== "true") return null;
  for (const ref of [baseBranch, `origin/${baseBranch}`]) {
    if ((await git(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])) !== null) return null;
  }
  const branches = ((await git(repoRoot, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])) ?? "")
    .split("\n")
    .filter(Boolean);
  const shown = branches.slice(0, 8).join(", ") + (branches.length > 8 ? ", …" : "");
  return (
    `Preset "${presetName}" branches off "${baseBranch}", but ${repoRoot} has no branch "${baseBranch}"` +
    (shown ? ` (branches: ${shown})` : "") +
    `. Pick another preset or change its base branch in Manage → Presets.`
  );
}
