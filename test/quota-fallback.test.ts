import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runTasksCli } from "../server/cli-runner";
import { createApiStore, createDomainHandlers, type TasksApiStore, type TasksDomain } from "../server/domain";
import { openTasksDatabase } from "../server/sqlite";

// Fork tests (FORK.md): kept out of tasks.test.ts so upstream changes to it merge cleanly.
describe("quota fallback presets", () => {
  let tempDir: string;
  let store: TasksApiStore;
  let domain: TasksDomain;
  let previousHome: string | undefined;
  const createdAgents: Array<{ config: unknown }> = [];

  function paseoWith(providers: Record<string, unknown>) {
    return {
      projects: {
        list: vi.fn(async () => ({
          projects: [{ projectId: "prj_demo", projectDisplayName: "Demo", projectRootPath: "/tmp/demo", projectKind: "git" as const }],
        })),
      },
      workspaces: {
        create: vi.fn(async () => ({
          id: "wks_1",
          agents: {
            create: vi.fn(async (options: { config: unknown }) => {
              createdAgents.push(options);
              return { id: `agent-${createdAgents.length}`, timeline: { append: vi.fn(async () => ({})) } };
            }),
          },
        })),
      },
      providers,
    };
  }

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "tasks-quota-test-"));
    // Keep the host's real ZeroSub files out of the tests.
    previousHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = tempDir;
    store = createApiStore(openTasksDatabase(join(tempDir, "tasks.db")), tempDir);
    domain = createDomainHandlers(store, () => null, undefined, async () => false);
    createdAgents.length = 0;
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    store.db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  function todoTask() {
    const project = domain.createProject({ name: "Quota", prefix: "QTA", color: "blue", linkedBbProjectId: "prj_demo" }).project;
    const task = domain.createTask({ projectId: project.id, title: "Fallback", status: "todo", priority: "medium" });
    if (!task.ok) throw new Error("task creation failed");
    return task.task;
  }

  function createPreset(name: string, providerId: string, modelId: string, extra: Record<string, unknown> = {}) {
    return domain.createPreset({ name, providerId, modelId, reasoningLevel: "high", permissionMode: "auto", ...extra }).preset;
  }

  it("dispatches to the first fallback preset whose provider has quota left", async () => {
    const task = todoTask();
    const claude = createPreset("Claude dev", "claude", "claude-opus-5-5");
    const codex = createPreset("Codex dev", "codex", "gpt-5.4", { fallbackPresetIds: [claude.id] });
    const window = (remainingPct: number) => [{ id: "five_hour", summary: true, remainingPct, resetsAt: "2999-01-01T00:00:00Z" }];
    const paseo = paseoWith({
      listUsage: vi.fn(async () => ({
        providers: [
          { providerId: "codex", status: "available", windows: window(0) },
          { providerId: "claude", status: "available", windows: window(0) },
          { providerId: "claude", status: "available", windows: window(70) },
        ],
      })),
    });
    await domain.delegate({ taskId: task.id, presetId: codex.id }, paseo as never);
    expect(createdAgents[0]?.config).toMatchObject({ provider: "claude/claude-opus-5-5" });
    const comments = store.tasks.listComments(task.id).map((c) => c.body);
    expect(comments).toContain("Dispatched to Claude dev · Codex dev (codex) out of quota, used fallback");

    // Deleting a fallback preset removes it from every chain.
    domain.deletePreset({ presetId: claude.id });
    expect(domain.listPresets().presets.find((p) => p.id === codex.id)?.fallbackPresetIds).toEqual([]);
    expect(() => domain.updatePreset({ presetId: codex.id, fallbackPresetIds: [codex.id] })).toThrow("cannot fall back to itself");
  });

  it("sets preset fallbacks and quota sources from the CLI by name", async () => {
    const claude = createPreset("Claude dev", "claude", "claude-opus-5-5");
    const codex = createPreset("Codex dev", "codex", "gpt-5.4");
    const set = await runTasksCli(["preset", "update", "Codex dev", "--fallback", "Claude dev"], store, domain);
    expect(set.exitCode).toBe(0);
    expect(domain.listPresets().presets.find((p) => p.id === codex.id)?.fallbackPresetIds).toEqual([claude.id]);
    expect((await runTasksCli(["preset", "show", "Codex dev"], store, domain)).stdout).toContain("Claude dev");
    await runTasksCli(["preset", "update", "Codex dev", "--fallback", "off"], store, domain);
    expect(domain.listPresets().presets.find((p) => p.id === codex.id)?.fallbackPresetIds).toEqual([]);
    await runTasksCli(["preset", "update", "Claude dev", "--quota-source", "glm"], store, domain);
    expect(domain.listPresets().presets.find((p) => p.id === claude.id)?.quotaSourceId).toBe("glm");
    await runTasksCli(["preset", "update", "Claude dev", "--quota-source", "off"], store, domain);
    expect(domain.listPresets().presets.find((p) => p.id === claude.id)?.quotaSourceId).toBeNull();
  });

  it("uses a custom provider's own modes for its permission mode", async () => {
    const task = todoTask();
    const glm = createPreset("GLM dev", "zai", "glm-5.4", { permissionMode: "full" });
    const paseo = paseoWith({
      listModes: vi.fn(async () => ({
        modes: [{ id: "auto" }, { id: "acceptEdits" }, { id: "bypassPermissions", isUnattended: true }],
      })),
    });
    await domain.delegate({ taskId: task.id, presetId: glm.id }, paseo as never);
    expect(createdAgents.at(-1)?.config).toMatchObject({ provider: "zai/glm-5.4", modeId: "bypassPermissions" });
    domain.updatePreset({ presetId: glm.id, permissionMode: "auto" });
    await domain.delegate({ taskId: task.id, presetId: glm.id }, paseo as never);
    expect(createdAgents.at(-1)?.config).toMatchObject({ modeId: "auto" });
    // A provider listing no unattended mode still refuses full permission.
    domain.updatePreset({ presetId: glm.id, permissionMode: "full" });
    await expect(domain.delegate({ taskId: task.id, presetId: glm.id }, paseoWith({}) as never)).rejects.toThrow("Full permission mode is not supported");
  });
});
