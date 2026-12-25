import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiStore, createDomainHandlers, type TasksApiStore, type TasksDomain } from "../server/domain";
import { describeMissingBaseBranch } from "../server/project-presets";
import { openTasksDatabase } from "../server/sqlite";
import { loaded, orderPresetsForProject, presetPanelState, type Loaded } from "../shared/project-presets";

// Fork tests (FORK.md): kept out of tasks.test.ts so upstream changes to it merge cleanly.
const presets = [
  { id: "a", name: "Dostato · Developer" },
  { id: "b", name: "Factory · Developer" },
  { id: "c", name: "Factory · Reviewer" },
];

describe("orderPresetsForProject", () => {
  it("puts the project's auto-start preset first", () => {
    const ordered = orderPresetsForProject(presets, { autoStartPresetId: "c" }, ["b"]);
    expect(ordered.map((p) => p.id)).toEqual(["c", "b", "a"]);
  });

  it("falls back to the presets the project's tasks used last", () => {
    const ordered = orderPresetsForProject(presets, { autoStartPresetId: null }, ["c", "gone", "b"]);
    expect(ordered.map((p) => p.id)).toEqual(["c", "b", "a"]);
  });

  it("keeps the usual order without project hints", () => {
    expect(orderPresetsForProject(presets, { autoStartPresetId: "missing" }).map((p) => p.id)).toEqual(["a", "b", "c"]);
    expect(orderPresetsForProject(presets, undefined).map((p) => p.id)).toEqual(["a", "b", "c"]);
    expect(orderPresetsForProject([], { autoStartPresetId: "a" })).toEqual([]);
  });
});

describe("presetPanelState", () => {
  // The panel's queries as the component passes them: React Query status plus data once loaded.
  const ok = <T,>(data: T): Loaded<T> => ({ status: "success", data });
  const pending: Loaded<never> = { status: "pending" };
  const failed: Loaded<never> = { status: "error" };
  const list = ok(presets);
  const state = (over: Partial<Parameters<typeof presetPanelState>[0]>) =>
    presetPanelState({ presets: list, project: pending, recent: pending, taskId: "T1", picked: null, ...over });

  it("offers no default while the projects are loading, even if the auto-start preset will settle it", () => {
    // Dostato's preset is first in the global list; dispatching now would start it on a Factory task.
    expect(state({ project: pending, recent: ok([]) })).toMatchObject({ activePresetId: null, waiting: "loading" });
    expect(state({ presets: pending, project: ok({ autoStartPresetId: "b" }), recent: ok([]) })).toMatchObject({
      activePresetId: null,
      waiting: "loading",
    });
  });

  it("uses the auto-start preset as soon as the projects arrive, without waiting for recent presets", () => {
    expect(state({ project: ok({ autoStartPresetId: "b" }), recent: pending })).toMatchObject({ activePresetId: "b", waiting: null });
  });

  it("waits for recent presets when the project has no auto-start preset (or it is gone)", () => {
    for (const project of [ok({ autoStartPresetId: null }), ok({ autoStartPresetId: "deleted" }), ok(null)]) {
      expect(state({ project, recent: pending })).toMatchObject({ activePresetId: null, waiting: "loading" });
      expect(state({ project, recent: ok(["c"]) })).toMatchObject({ activePresetId: "c", waiting: null });
    }
  });

  it("falls back to the first preset only once the project is known to have no history", () => {
    expect(state({ project: ok({ autoStartPresetId: null }), recent: ok([]) })).toMatchObject({ activePresetId: "a", waiting: null });
  });

  it("offers no default when a query fails, but a hand pick still dispatches", () => {
    expect(state({ project: failed, recent: ok(["c"]) })).toMatchObject({ activePresetId: null, waiting: "error" });
    expect(state({ project: ok({ autoStartPresetId: null }), recent: failed })).toMatchObject({ activePresetId: null, waiting: "error" });
    expect(state({ project: failed, recent: failed, picked: { taskId: "T1", presetId: "a" } })).toMatchObject({
      activePresetId: "a",
      waiting: null,
    });
  });

  it("keeps a hand pick on its task while data arrives, and drops it on another task", () => {
    const picked = { taskId: "T1", presetId: "c" };
    expect(state({ picked }).activePresetId).toBe("c");
    expect(state({ picked, project: ok({ autoStartPresetId: "b" }), recent: ok(["a"]) }).activePresetId).toBe("c");
    // Another task of the same project: its own default, not the pick.
    expect(state({ picked, taskId: "T2", project: ok({ autoStartPresetId: "b" }) }).activePresetId).toBe("b");
    // Another project's task whose recent presets are still loading: nothing yet.
    expect(state({ picked, taskId: "T3", project: ok({ autoStartPresetId: null }), recent: pending }).activePresetId).toBeNull();
    // A picked preset that was deleted gives way to the default.
    expect(state({ picked: { taskId: "T1", presetId: "gone" }, project: ok({ autoStartPresetId: "b" }) }).activePresetId).toBe("b");
  });

  it("reads React Query results: kept data stays loaded when a refetch fails", () => {
    expect(loaded({ status: "pending", data: undefined }, (d: { ids: string[] }) => d.ids)).toEqual({ status: "pending" });
    expect(loaded({ status: "error", data: undefined }, (d: { ids: string[] }) => d.ids)).toEqual({ status: "error" });
    expect(loaded({ status: "error", data: { ids: ["c"] } }, (d) => d.ids)).toEqual({ status: "success", data: ["c"] });
    expect(loaded({ status: "success", data: { ids: [] } }, (d) => d.ids)).toEqual({ status: "success", data: [] });
  });

  it("lists the project's presets first while loading", () => {
    expect(state({ project: ok({ autoStartPresetId: null }), recent: pending }).presets.map((p) => p.id)).toEqual(["a", "b", "c"]);
    expect(state({ project: ok({ autoStartPresetId: "c" }) }).presets.map((p) => p.id)).toEqual(["c", "a", "b"]);
  });
});

describe("project presets on the server", () => {
  let tempDir: string;
  let repo: string;
  let store: TasksApiStore;
  let domain: TasksDomain;
  let previousHome: string | undefined;

  function paseoAt(rootPath: string) {
    let agents = 0;
    const create = vi.fn(async () => ({
      id: "wks_1",
      agents: {
        create: vi.fn(async () => ({ id: `agent-${++agents}`, timeline: { append: vi.fn(async () => ({})) } })),
      },
    }));
    const send = vi.fn(async () => {});
    return {
      create,
      send,
      paseo: {
        projects: {
          list: vi.fn(async () => ({
            projects: [{ projectId: "prj_demo", projectDisplayName: "Demo", projectRootPath: rootPath, projectKind: "git" as const }],
          })),
        },
        workspaces: { create },
        agents: {
          ref: (id: string) => ({
            refresh: async () => ({ agent: { id, workspaceId: "wks_1", status: "idle", title: id, archivedAt: null } }),
            send,
          }),
        },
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

  function preset(name: string) {
    return domain.createPreset({
      name,
      providerId: "claude",
      modelId: "claude-opus-5-5",
      reasoningLevel: "high",
      permissionMode: "auto",
    }).preset;
  }

  it("lists the presets a project's tasks were dispatched to before tracking, newest first", () => {
    const reviewer = preset("Factory · Reviewer");
    const developer = preset("Factory · Developer");
    const dostato = preset("Dostato · Developer");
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

    expect(domain.projectRecentPresets({ projectId: factory.id }).presetIds).toEqual([reviewer.id, developer.id]);
    expect(domain.projectRecentPresets({ projectId: other.id }).presetIds).toEqual([dostato.id]);
  });

  it("puts the preset of the latest dispatch or hand-over first: A, then B, then A to an attached session", async () => {
    const factory = project("FAC");
    const first = task(factory.id, "First");
    const second = task(factory.id, "Second");
    const next = task(factory.id, "Next");
    const a = preset("Factory · Developer");
    const b = preset("Factory · Reviewer");
    const { paseo, send } = paseoAt(repo);
    const recent = () => domain.projectRecentPresets({ projectId: factory.id }).presetIds;

    const t1 = await domain.delegate({ taskId: first.id, presetId: a.id }, paseo as never);
    await domain.delegate({ taskId: second.id, presetId: b.id }, paseo as never);
    expect(recent()).toEqual([b.id, a.id]);

    // Hand A to T1's existing session: task_threads keeps its first attach time.
    await domain.delegate({ taskId: first.id, presetId: a.id, threadId: t1.threadId }, paseo as never);
    expect(send).toHaveBeenCalledTimes(1);
    expect(recent()).toEqual([a.id, b.id]);

    // Agent status updates are not starts.
    for (const thread of store.tasks.listTaskThreads(second.id)) store.tasks.updateTaskThreadStatus(thread.id, "idle");
    expect(recent()).toEqual([a.id, b.id]);

    // The next task of the project defaults to A.
    const panel = presetPanelState({
      presets: { status: "success", data: store.tasks.listPresets() },
      project: { status: "success", data: store.tasks.getProject(factory.id) },
      recent: { status: "success", data: recent() },
      taskId: next.id,
      picked: null,
    });
    expect(panel.activePresetId).toBe(a.id);
  });

  it("does not count a dispatch that failed", async () => {
    const factory = project("FAC");
    const work = task(factory.id, "Work");
    const a = preset("Factory · Developer");
    const { paseo } = paseoAt(repo);
    paseo.workspaces.create.mockRejectedValueOnce(new Error("daemon down"));
    await expect(domain.delegate({ taskId: work.id, presetId: a.id }, paseo as never)).rejects.toThrow("daemon down");
    expect(domain.projectRecentPresets({ projectId: factory.id }).presetIds).toEqual([]);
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
    expect(domain.projectRecentPresets({ projectId: work.projectId }).presetIds).toEqual([preset.id]);
  });
});
