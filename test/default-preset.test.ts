import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiStore, createDomainHandlers, type TasksApiStore, type TasksDomain } from "../server/domain";
import { describeMissingBaseBranch } from "../server/project-presets";
import { openTasksDatabase } from "../server/sqlite";
import { orderPresetsForProject } from "../shared/project-presets";

// Fork tests (FORK.md): kept out of tasks.test.ts so upstream changes to it merge cleanly.
const presets = [
  { id: "a", name: "Dostato · Developer" },
  { id: "b", name: "Factory · Developer" },
  { id: "c", name: "Factory · Reviewer" },
];

describe("orderPresetsForProject", () => {
  it("puts the project's auto-start preset first", () => {
    const ordered = orderPresetsForProject(presets, { autoStartPresetId: "c" }, ["Factory · Developer"]);
    expect(ordered.map((p) => p.id)).toEqual(["c", "b", "a"]);
  });

  it("falls back to the presets the project's tasks used last", () => {
    const ordered = orderPresetsForProject(presets, { autoStartPresetId: null }, ["Factory · Reviewer", "Gone", "Factory · Developer"]);
    expect(ordered.map((p) => p.id)).toEqual(["c", "b", "a"]);
  });

  it("keeps the usual order without project hints", () => {
    expect(orderPresetsForProject(presets, { autoStartPresetId: "missing" }).map((p) => p.id)).toEqual(["a", "b", "c"]);
    expect(orderPresetsForProject(presets, undefined).map((p) => p.id)).toEqual(["a", "b", "c"]);
    expect(orderPresetsForProject([], { autoStartPresetId: "a" })).toEqual([]);
  });
});

describe("project presets on the server", () => {
  let tempDir: string;
  let repo: string;
  let store: TasksApiStore;
  let domain: TasksDomain;
  let previousHome: string | undefined;

  function paseoAt(rootPath: string) {
    const create = vi.fn(async () => ({
      id: "wks_1",
      agents: { create: vi.fn(async () => ({ id: "agent-1", timeline: { append: vi.fn(async () => ({})) } })) },
    }));
    return {
      create,
      paseo: {
        projects: {
          list: vi.fn(async () => ({
            projects: [{ projectId: "prj_demo", projectDisplayName: "Demo", projectRootPath: rootPath, projectKind: "git" as const }],
          })),
        },
        workspaces: { create },
        providers: {},
      },
    };
  }

  function project(prefix: string) {
    return domain.createProject({ name: prefix, prefix, color: "blue", linkedBbProjectId: "prj_demo" }).project;
  }

  function task(projectId: string, title: string) {
    const created = domain.createTask({ projectId, title, status: "backlog", priority: "medium" });
    if (!created.ok) throw new Error("task creation failed");
    return created.task;
  }

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "tasks-default-preset-test-"));
    previousHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = tempDir;
    store = createApiStore(openTasksDatabase(join(tempDir, "tasks.db")), tempDir);
    domain = createDomainHandlers(store, () => null, undefined, async () => false);
    repo = join(tempDir, "repo");
    await mkdir(repo);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
    git("init", "-b", "main");
    git("commit", "--allow-empty", "-m", "init");
    git("branch", "feature");
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    store.db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("lists the presets a project's tasks were dispatched to, newest first", () => {
    const factory = project("FAC");
    const other = project("OTH");
    const first = task(factory.id, "First");
    const second = task(factory.id, "Second");
    const elsewhere = task(other.id, "Elsewhere");
    const attach = (taskId: string, threadId: string, presetName: string) =>
      store.tasks.upsertTaskThread({ taskId, threadId, workspaceId: null, presetName, title: threadId, liveStatus: "working" });
    attach(first.id, "t1", "Factory · Reviewer");
    attach(second.id, "t2", "Factory · Developer");
    attach(first.id, "t3", "Factory · Reviewer");
    attach(elsewhere.id, "t4", "Dostato · Developer");
    store.db.prepare("UPDATE task_threads SET attached_at = ? WHERE thread_id = ?").run("2026-01-01T00:00:01Z", "t1");
    store.db.prepare("UPDATE task_threads SET attached_at = ? WHERE thread_id = ?").run("2026-01-01T00:00:02Z", "t2");
    store.db.prepare("UPDATE task_threads SET attached_at = ? WHERE thread_id = ?").run("2026-01-01T00:00:03Z", "t3");

    expect(domain.projectRecentPresets({ projectId: factory.id }).presetNames).toEqual(["Factory · Reviewer", "Factory · Developer"]);
    expect(domain.projectRecentPresets({ projectId: other.id }).presetNames).toEqual(["Dostato · Developer"]);
  });

  it("explains a base branch the repository lacks", async () => {
    expect(await describeMissingBaseBranch({ presetName: "P", baseBranch: "main", repoRoot: repo })).toBeNull();
    expect(await describeMissingBaseBranch({ presetName: "P", baseBranch: "feature", repoRoot: repo })).toBeNull();
    const problem = await describeMissingBaseBranch({ presetName: "Dostato · Developer", baseBranch: "master", repoRoot: repo });
    expect(problem).toContain('Preset "Dostato · Developer" branches off "master"');
    expect(problem).toContain("branches: feature, main");
    // A folder this host cannot inspect is left to the daemon.
    expect(await describeMissingBaseBranch({ presetName: "P", baseBranch: "master", repoRoot: join(tempDir, "absent") })).toBeNull();
  });

  it("refuses to dispatch to a base branch the repository lacks, before creating a worktree", async () => {
    const work = task(project("FAC").id, "Work");
    const preset = domain.createPreset({
      name: "Dostato · Developer",
      providerId: "claude",
      modelId: "claude-opus-5-5",
      reasoningLevel: "high",
      permissionMode: "auto",
      environmentKind: "new-worktree",
      baseBranch: "master",
    }).preset;
    const { paseo, create } = paseoAt(repo);
    await expect(domain.delegate({ taskId: work.id, presetId: preset.id }, paseo as never)).rejects.toThrow(
      'Preset "Dostato · Developer" branches off "master"',
    );
    expect(create).not.toHaveBeenCalled();

    domain.updatePreset({ presetId: preset.id, baseBranch: "main" });
    await domain.delegate({ taskId: work.id, presetId: preset.id }, paseo as never);
    expect(create).toHaveBeenCalledTimes(1);
    expect(domain.projectRecentPresets({ projectId: work.projectId }).presetNames).toEqual(["Dostato · Developer"]);
  });
});
