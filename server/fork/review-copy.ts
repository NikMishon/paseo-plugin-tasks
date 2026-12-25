// Fork (FORK.md): the reviewer works in its own temporary copy of the executor's
// work, never in the executor's working copy (owner 2026-12-26, design §14.1).
// The copy is a detached git worktree at the executor's HEAD; git repositories
// nested in the workspace (factory/plugins/*) get their own detached worktrees
// at their HEAD in the same relative place. Dependencies that git does not track
// (node_modules) are linked, so tests run without an install.
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, readdir, rm, symlink } from "node:fs/promises";
import { join, relative } from "node:path";

const LINKED_DEPENDENCIES = ["node_modules"];

function git(cwd: string, args: string[], timeoutMs = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error((stderr || error.message).trim()));
      else resolve(stdout.trim());
    });
  });
}

export interface ReviewCopy {
  path: string;
  head: string;
  // Worktrees made for the copy: [repository, worktree path], nested ones first.
  worktrees: [string, string][];
}

// Git repositories nested one or two levels below the root (plugins/<name>), not the root itself.
async function nestedRepos(root: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (dir: string, depth: number) => {
    if (depth > 2) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === ".git" || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const child = join(dir, entry.name);
      // A real repository has a .git folder; a worktree (another copy, an agent's place) has a .git file.
      const dotGit = join(child, ".git");
      if (existsSync(dotGit)) {
        if (statSync(dotGit).isDirectory()) found.push(child);
      } else await visit(child, depth + 1);
    }
  };
  await visit(root, 1);
  return found;
}

async function linkDependencies(from: string, to: string): Promise<void> {
  for (const name of LINKED_DEPENDENCIES) {
    if (existsSync(join(from, name)) && !existsSync(join(to, name))) await symlink(join(from, name), join(to, name)).catch(() => {});
  }
}

// null: the directory is not in a git repository, there is nothing to copy.
export async function createReviewCopy(baseDir: string, sourceDir: string, name: string): Promise<ReviewCopy | null> {
  let root: string;
  let head: string;
  try {
    root = await git(sourceDir, ["rev-parse", "--show-toplevel"]);
    head = await git(sourceDir, ["rev-parse", "HEAD"]);
  } catch {
    return null;
  }
  await mkdir(baseDir, { recursive: true });
  const path = join(baseDir, name);
  await rm(path, { recursive: true, force: true });
  const worktrees: [string, string][] = [];
  try {
    await git(root, ["worktree", "add", "--detach", path, head]);
    worktrees.push([root, path]);
    await linkDependencies(root, path);
    for (const nested of await nestedRepos(root)) {
      const target = join(path, relative(root, nested));
      if (existsSync(join(target, ".git"))) continue; // tracked by the outer repository (submodule)
      try {
        const nestedHead = await git(nested, ["rev-parse", "HEAD"]);
        await rm(target, { recursive: true, force: true });
        await git(nested, ["worktree", "add", "--detach", target, nestedHead]);
        worktrees.unshift([nested, target]);
        await linkDependencies(nested, target);
      } catch {
        // An empty repository or a broken one: the reviewer reads it in the executor's place.
      }
    }
  } catch (error) {
    await removeReviewCopy({ path, worktrees });
    throw error;
  }
  // The copy is the executor's place when the workspace is a subfolder of its repository.
  const inside = relative(root, sourceDir);
  return { path: inside ? join(path, inside) : path, head, worktrees };
}

export async function removeReviewCopy(copy: Pick<ReviewCopy, "worktrees"> & { path: string }): Promise<void> {
  for (const [repo, worktree] of copy.worktrees) {
    await git(repo, ["worktree", "remove", "--force", worktree]).catch(() => {});
    await git(repo, ["worktree", "prune"]).catch(() => {});
  }
  const top = copy.worktrees.at(-1)?.[1] ?? copy.path;
  await rm(top, { recursive: true, force: true }).catch(() => {});
}
