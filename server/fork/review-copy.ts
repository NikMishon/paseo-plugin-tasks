// Fork (FORK.md): the reviewer works in its own temporary copy of the executor's
// work, never in the executor's working copy (owner 2026-12-26, design §14.1).
// The copy is a detached git worktree of the executor's repository; git repositories
// nested in the workspace (factory/plugins/*) get their own detached worktrees in the
// same relative place, initialised submodules too. Each repository is cut at the commit
// the executor named in its report (PLG-28), else at its HEAD; a repository the report
// names outside the workspace (a separate repository of the task) gets a copy of its own
// next to the main one. Dependencies that git does not track (node_modules) are linked,
// so tests run without an install.
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, readdir, rm, symlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";

const LINKED_DEPENDENCIES = ["node_modules"];
// How many hex words of a report are tried as commits.
const MAX_COMMIT_WORDS = 40;

function git(cwd: string, args: string[], timeoutMs = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error((stderr || error.message).trim()));
      else resolve(stdout.trim());
    });
  });
}

// One repository of the copy: where it came from, where the copy is, the commit it was cut at.
export interface CopiedRepo {
  repo: string;
  path: string;
  head: string;
  // "report": the commit the executor named; "head": the repository's HEAD (the report named none).
  from: "report" | "head";
  branch: string | null;
  // "root": the executor's repository; "nested": inside it (plugins/*); "external": named in the report only;
  // "submodule": an initialised submodule of one of them.
  place: "root" | "nested" | "external" | "submodule";
}

export interface ReviewCopy {
  path: string;
  head: string;
  // Worktrees made for the copy: [repository, worktree path], nested ones first, the root last.
  worktrees: [string, string][];
  // What was copied (PLG-28); missing in copies made before.
  repos?: CopiedRepo[];
  // Worktrees outside the root copy (separate repositories), removed by path.
  extraPaths?: string[];
}

// What the executor's report points at in one repository.
export interface ReviewTarget {
  repo: string;
  commit: string;
  branch: string | null;
}

// Git repositories nested one or two levels below the root (plugins/<name>), not the root itself.
export async function nestedRepos(root: string): Promise<string[]> {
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

async function commonDir(repo: string): Promise<string | null> {
  try {
    return resolve(repo, await git(repo, ["rev-parse", "--git-common-dir"]));
  } catch {
    return null;
  }
}

async function toplevel(dir: string): Promise<string | null> {
  let at = dir;
  // The report may name a file or a folder that is not there yet: the nearest existing parent.
  while (!existsSync(at)) {
    const up = dirname(at);
    if (up === at) return null;
    at = up;
  }
  if (!statSync(at).isDirectory()) at = dirname(at);
  return git(at, ["rev-parse", "--show-toplevel"]).catch(() => null);
}

// Absolute paths, hex words (commits) and branch-like words of a report.
function reportWords(report: string) {
  const paths = new Set<string>();
  for (const match of report.matchAll(/(?:^|[\s`'"(«:=])(\/[^\s`'"()«»,;]+)/g)) {
    const path = match[1]!.replace(/[.:]+$/, "");
    if (path.length > 1) paths.add(path);
  }
  const commits = new Set<string>();
  for (const match of report.matchAll(/(?<![0-9A-Za-z_/-])([0-9a-f]{7,40})(?![0-9A-Za-z_-])/g)) {
    // A date or a number is not a commit.
    if (/[a-f]/.test(match[1]!)) commits.add(match[1]!);
    if (commits.size >= MAX_COMMIT_WORDS) break;
  }
  const branches = new Set<string>();
  const branchWord = /^[A-Za-z0-9][A-Za-z0-9._/-]*[A-Za-z0-9]$/;
  // Right after «ветка/ветке/ветку/branch», or in backticks with a slash (feat/…, fix/…).
  for (const match of report.matchAll(/`([^`\s]+)`/g)) if (match[1]!.includes("/") && branchWord.test(match[1]!)) branches.add(match[1]!);
  for (const match of report.matchAll(/(?:ветк[аеиуой]|branch)\s*[:—-]?\s*`?([A-Za-z0-9][A-Za-z0-9._/-]*[A-Za-z0-9])/giu)) branches.add(match[1]!);
  return { paths: [...paths], commits: [...commits], branches: [...branches] };
}

// The newest of the named commits: the one every other is an ancestor of, else the latest by commit time.
async function newest(repo: string, commits: readonly string[]): Promise<string> {
  if (commits.length === 1) return commits[0]!;
  for (const candidate of commits) {
    let all = true;
    for (const other of commits) {
      if (other === candidate) continue;
      const ancestor = await git(repo, ["merge-base", "--is-ancestor", other, candidate]).then(() => true, () => false);
      if (!ancestor) {
        all = false;
        break;
      }
    }
    if (all) return candidate;
  }
  let best = commits[0]!;
  let bestTime = -1;
  for (const commit of commits) {
    const time = Number(await git(repo, ["log", "-1", "--format=%ct", commit]).catch(() => "0"));
    if (time > bestTime) [best, bestTime] = [commit, time];
  }
  return best;
}

// Repositories and commits the executor named in its report (PLG-28): the executor's repository,
// the ones nested in it, and any repository whose absolute path the report gives (only when the first
// two know none of the named commits). A repository gets
// the newest of the commits it knows; when the report names no commit, a branch found in exactly one
// repository gives its tip.
// Keyed by the repository's git common dir, so a worktree and its main copy are one repository.
export async function findReviewTargets(sourceDir: string, report: string): Promise<Map<string, ReviewTarget>> {
  const targets = new Map<string, ReviewTarget>();
  if (!report.trim()) return targets;
  const words = reportWords(report);
  const candidates: string[] = [];
  const root = await toplevel(sourceDir);
  if (root) candidates.push(root, ...(await nestedRepos(root)));
  const localCount = candidates.length;
  for (const path of words.paths) {
    const top = await toplevel(path);
    if (top) candidates.push(top);
  }
  const external = new Set<string>();
  const seen = new Set<string>();
  const branchOnly: [string, ReviewTarget][] = [];
  for (const [index, repo] of candidates.entries()) {
    const key = await commonDir(repo);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (index >= localCount) external.add(key);
    const commits: string[] = [];
    for (const word of words.commits) {
      const full = await git(repo, ["rev-parse", "--verify", "-q", `${word}^{commit}`]).catch(() => "");
      if (full && !commits.includes(full)) commits.push(full);
    }
    let branch: string | null = null;
    let tip: string | null = null;
    for (const name of words.branches) {
      tip = await git(repo, ["rev-parse", "--verify", "-q", `refs/heads/${name}`]).catch(() => null);
      if (tip) {
        branch = name;
        break;
      }
    }
    if (commits.length > 0) {
      const commit = await newest(repo, commits);
      // The branch is named only when the commit is on it.
      const onBranch = branch ? await git(repo, ["merge-base", "--is-ancestor", commit, `refs/heads/${branch}`]).then(() => true, () => false) : false;
      targets.set(key, { repo, commit, branch: onBranch ? branch : null });
    }
    else if (branch && tip) branchOnly.push([key, { repo, commit: tip, branch }]);
  }
  // A branch without a commit is a weaker sign: used only when the report names no commit at all
  // and the branch is in one repository (not «main» of every one of them).
  if (targets.size === 0 && branchOnly.length === 1) targets.set(...branchOnly[0]!);
  // A separate repository is copied only when the workspace and its nested repositories know none of
  // the commits: a report that merely mentions another task's repository (a path and a commit quoted
  // from its check) must not cost a heavy copy with submodules.
  if ([...targets.keys()].some((key) => !external.has(key))) for (const key of external) targets.delete(key);
  return targets;
}

// Initialised submodules of `source` get detached worktrees in `copy` at the commits the copy records.
async function copySubmodules(source: string, copy: string, worktrees: [string, string][], heads: CopiedRepo[]): Promise<void> {
  if (!existsSync(join(copy, ".gitmodules"))) return;
  const list = await git(copy, ["config", "--file", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"]).catch(() => "");
  for (const line of list.split("\n")) {
    const path = line.split(" ").slice(1).join(" ").trim();
    if (!path) continue;
    const from = join(source, path);
    const to = join(copy, path);
    if (!existsSync(join(from, ".git"))) continue; // not initialised in the source: nothing local to copy
    try {
      const entry = await git(copy, ["ls-tree", "HEAD", "--", path]);
      const sha = entry.split(/\s+/)[2];
      if (!sha) continue;
      await rm(to, { recursive: true, force: true });
      await git(from, ["worktree", "add", "--detach", to, sha]);
      worktrees.unshift([from, to]);
      heads.push({ repo: from, path: to, head: sha, from: "head", branch: null, place: "submodule" });
    } catch {
      // The recorded commit is not in the local submodule: the reviewer initialises it himself.
    }
  }
}

// null: the directory is not in a git repository, there is nothing to copy.
// `targets`: what the executor's report names (findReviewTargets); empty — every repository at its HEAD.
export async function createReviewCopy(
  baseDir: string,
  sourceDir: string,
  name: string,
  targets: ReadonlyMap<string, ReviewTarget> = new Map(),
): Promise<ReviewCopy | null> {
  let root: string;
  let rootHead: string;
  try {
    root = await git(sourceDir, ["rev-parse", "--show-toplevel"]);
    rootHead = await git(sourceDir, ["rev-parse", "HEAD"]);
  } catch {
    return null;
  }
  await mkdir(baseDir, { recursive: true });
  const path = join(baseDir, name);
  await rm(path, { recursive: true, force: true });
  const worktrees: [string, string][] = [];
  const repos: CopiedRepo[] = [];
  const extraPaths: string[] = [];
  const used = new Set<string>();
  const targetOf = async (repo: string) => {
    const key = await commonDir(repo);
    if (!key) return undefined;
    used.add(key);
    return targets.get(key);
  };
  try {
    const rootTarget = await targetOf(root);
    const head = rootTarget?.commit ?? rootHead;
    await git(root, ["worktree", "add", "--detach", path, head]);
    worktrees.push([root, path]);
    repos.push({ repo: root, path, head, from: rootTarget ? "report" : "head", branch: rootTarget?.branch ?? null, place: "root" });
    await linkDependencies(root, path);
    await copySubmodules(root, path, worktrees, repos);
    for (const nested of await nestedRepos(root)) {
      const target = join(path, relative(root, nested));
      if (existsSync(join(target, ".git"))) continue; // tracked by the outer repository (submodule)
      try {
        const nestedTarget = await targetOf(nested);
        const nestedHead = nestedTarget?.commit ?? (await git(nested, ["rev-parse", "HEAD"]));
        await rm(target, { recursive: true, force: true });
        await git(nested, ["worktree", "add", "--detach", target, nestedHead]);
        worktrees.unshift([nested, target]);
        repos.push({ repo: nested, path: target, head: nestedHead, from: nestedTarget ? "report" : "head", branch: nestedTarget?.branch ?? null, place: "nested" });
        await linkDependencies(nested, target);
        await copySubmodules(nested, target, worktrees, repos);
      } catch {
        // An empty repository or a broken one: the reviewer reads it in the executor's place.
      }
    }
    // Repositories the report names outside the workspace: a copy of each next to the main one.
    for (const [key, target] of targets) {
      if (used.has(key)) continue;
      const extra = join(baseDir, `${name}--${basename(target.repo)}`);
      await rm(extra, { recursive: true, force: true });
      await git(target.repo, ["worktree", "add", "--detach", extra, target.commit]);
      worktrees.unshift([target.repo, extra]);
      extraPaths.push(extra);
      repos.push({ repo: target.repo, path: extra, head: target.commit, from: "report", branch: target.branch, place: "external" });
      await linkDependencies(target.repo, extra);
      await copySubmodules(target.repo, extra, worktrees, repos);
    }
  } catch (error) {
    await removeReviewCopy({ path, worktrees, extraPaths });
    throw error;
  }
  // The copy is the executor's place when the workspace is a subfolder of its repository.
  const inside = relative(root, sourceDir);
  const placePath = inside ? join(path, inside) : path;
  // The work is only in a separate repository: the reviewer starts there.
  const external = repos.filter((r) => r.place === "external");
  const workIn = !repos.some((r) => (r.place === "root" || r.place === "nested") && r.from === "report") && external.length === 1 ? external[0]!.path : placePath;
  return { path: workIn, head: repos.find((r) => r.path === workIn)?.head ?? rootHeadOf(repos), worktrees, repos, extraPaths };
}

function rootHeadOf(repos: CopiedRepo[]): string {
  return repos.find((r) => r.place === "root")!.head;
}

// The copy's worktrees and the commit each was cut at; the guard watches the reviewer's commits there (PLG-28).
export function copyHeads(copy: ReviewCopy): [string, string][] {
  return (copy.repos ?? []).map((r) => [r.path, r.head]);
}

export async function removeReviewCopy(copy: Pick<ReviewCopy, "worktrees"> & { path: string; extraPaths?: string[] }): Promise<void> {
  for (const [repo, worktree] of copy.worktrees) {
    await git(repo, ["worktree", "remove", "--force", worktree]).catch(() => {});
    await git(repo, ["worktree", "prune"]).catch(() => {});
  }
  for (const extra of copy.extraPaths ?? []) await rm(extra, { recursive: true, force: true }).catch(() => {});
  const top = copy.worktrees.at(-1)?.[1] ?? copy.path;
  await rm(top, { recursive: true, force: true }).catch(() => {});
}
