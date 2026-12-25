// Fork (FORK.md): recent presets per project and a base-branch check before dispatch.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PluginDatabase } from "./sqlite";

const run = promisify(execFile);

// Every successful dispatch or hand-over records the preset the user picked, so
// "the preset this project's tasks were last started with" survives re-using an
// already attached session (task_threads keeps the first attach time only).
// Own table, created here (FORK.md schema rule: not in MIGRATIONS).
const ensured = new WeakSet<PluginDatabase>();
function ensurePresetUses(db: PluginDatabase): void {
  if (ensured.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS fork_preset_uses (
      project_id TEXT NOT NULL,
      preset_id TEXT NOT NULL,
      used_at TEXT NOT NULL,
      seq INTEGER NOT NULL,
      PRIMARY KEY (project_id, preset_id)
    )
  `);
  ensured.add(db);
}

export function recordPresetUse(db: PluginDatabase, projectId: string, presetId: string, usedAt = new Date().toISOString()): void {
  ensurePresetUses(db);
  db.prepare<[string, string, string]>(
    `
      INSERT INTO fork_preset_uses (project_id, preset_id, used_at, seq)
      VALUES (?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM fork_preset_uses))
      ON CONFLICT (project_id, preset_id) DO UPDATE SET used_at = excluded.used_at, seq = excluded.seq
    `,
  ).run(projectId, presetId, usedAt);
}

/**
 * Ids of the presets this project's tasks were last started with, most recent
 * first, no repeats. Dispatches from before fork_preset_uses existed come from
 * task_threads (matched to presets by name).
 */
export function listProjectRecentPresetIds(
  db: PluginDatabase,
  projectId: string,
  presets: readonly { id: string; name: string }[],
  limit = 5,
): string[] {
  ensurePresetUses(db);
  const uses = db
    .prepare<[string], { preset_id: string; used_at: string }>(
      "SELECT preset_id, used_at FROM fork_preset_uses WHERE project_id = ? ORDER BY seq DESC",
    )
    .all(projectId);
  const trackedSince = uses.reduce<string | null>((min, u) => (min === null || u.used_at < min ? u.used_at : min), null);
  const legacy = db
    .prepare<[string, string], { preset_name: string; attached_at: string }>(
      `
        SELECT tt.preset_name, tt.attached_at
        FROM task_threads tt JOIN tasks t ON t.id = tt.task_id
        WHERE t.project_id = ? AND tt.preset_name <> '' AND tt.attached_at < ?
        ORDER BY tt.attached_at DESC, tt.id DESC
      `,
    )
    .all(projectId, trackedSince ?? "\uffff");
  const byName = new Map(presets.map((p) => [p.name, p.id]));
  const known = new Set(presets.map((p) => p.id));
  const ids: string[] = [];
  const take = (id: string | undefined) => {
    if (id && known.has(id) && !ids.includes(id) && ids.length < limit) ids.push(id);
  };
  for (const use of uses) take(use.preset_id);
  for (const row of legacy) take(byName.get(row.preset_name));
  return ids;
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
