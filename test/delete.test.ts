import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTasksCli } from "../server/cli-runner";
import { createApiStore, createDomainHandlers } from "../server/domain";
import { openTasksDatabase } from "../server/sqlite";

describe("paseo-tasks delete", () => {
  let tempDir: string;
  let store: ReturnType<typeof createApiStore>;
  let domain: ReturnType<typeof createDomainHandlers>;
  let projectId: string;
  let allowDelete = true;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "paseo-tasks-delete-"));
    store = createApiStore(openTasksDatabase(join(tempDir, "tasks.db")), tempDir);
    allowDelete = true;
    domain = createDomainHandlers(store, () => null, undefined, undefined, async () => allowDelete);
    projectId = domain.createProject({ name: "Del", prefix: "DEL", color: "blue" }).project.id;
  });
  afterEach(async () => {
    store.db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  function make(status: "done" | "todo", title = "t") {
    const r = domain.createTask({ projectId, title, status, priority: "none" });
    if (!r.ok) throw new Error("task creation failed");
    return r.task;
  }
  const run = (args: string[]) => runTasksCli([...args, "--json"], store, domain);
  const count = () => domain.listTasks({ projectId, limit: 500 }).tasks.length;

  it("dry-runs by default and deletes nothing", async () => {
    const a = make("done");
    make("todo");
    const r = await run(["delete", "--status", "done"]);
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.dryRun).toBe(true);
    expect(out.tasks.map((t: { key: string }) => t.key)).toEqual([a.key]);
    expect(out.deleted).toEqual([]);
    expect(count()).toBe(2);
    const explicit = JSON.parse((await run(["delete", a.key, "--dry-run", "--yes"])).stdout);
    expect(explicit.dryRun).toBe(true);
    expect(count()).toBe(2);
  });

  it("refuses to delete unless the setting is on, and still dry-runs", async () => {
    const a = make("done");
    allowDelete = false;
    const refused = await run(["delete", a.key, "--yes"]);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stdout + (refused.stderr ?? "")).toMatch(/turned off/);
    expect(count()).toBe(1);
    expect(JSON.parse((await run(["delete", a.key])).stdout).dryRun).toBe(true);
    allowDelete = true;
    expect(JSON.parse((await run(["delete", a.key, "--yes"])).stdout).deleted).toEqual([a.key]);
    expect(count()).toBe(0);
  });

  it("deletes only the chosen status with --yes", async () => {
    const d1 = make("done");
    const d2 = make("done");
    const open = make("todo");
    const out = JSON.parse((await run(["delete", "--status", "done", "--yes"])).stdout);
    expect(out.deleted.sort()).toEqual([d1.key, d2.key].sort());
    expect(domain.getTask({ taskId: open.id }).task).toBeTruthy();
    expect(count()).toBe(1);
  });

  it("refuses keys whose status does not match --status", async () => {
    const open = make("todo");
    const out = JSON.parse((await run(["delete", open.key, "--status", "done", "--yes"])).stdout);
    expect(out.deleted).toEqual([]);
    expect(out.skipped).toBe(1);
    expect(count()).toBe(1);
  });

  it("deletes explicit keys and requires keys or status", async () => {
    const a = make("todo");
    expect((await run(["delete"])).exitCode).not.toBe(0);
    const out = JSON.parse((await run(["delete", a.key, "--yes"])).stdout);
    expect(out.deleted).toEqual([a.key]);
    expect(count()).toBe(0);
  });

  it("filters by --older-than", async () => {
    const oldTask = make("done");
    make("done");
    store.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", oldTask.id);
    const out = JSON.parse((await run(["delete", "--status", "done", "--older-than", "30d", "--yes"])).stdout);
    expect(out.deleted).toEqual([oldTask.key]);
    expect(count()).toBe(1);
    expect((await run(["delete", "--status", "done", "--older-than", "x"])).exitCode).not.toBe(0);
  });

  it("deletes at most 200 a call", async () => {
    for (let i = 0; i < 205; i++) make("done");
    const out = JSON.parse((await run(["delete", "--status", "done", "--yes"])).stdout);
    expect(out.deleted).toHaveLength(200);
    expect(out.truncated).toBe(5);
    expect(count()).toBe(5);
  });
});
