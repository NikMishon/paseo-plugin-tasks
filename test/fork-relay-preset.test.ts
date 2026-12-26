// Fork: `paseo-tasks relay preset --task KEY` — the executor preset of the task's project by relay.json,
// for an agent started outside the relay: the Telegram bridge on the owner's answer (PLG-39).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiStore, createDomainHandlers, type TasksApiStore, type TasksDomain } from "../server/domain";
import { runTasksCli } from "../server/cli-runner";
import { openTasksDatabase } from "../server/sqlite";

describe("relay preset from the CLI (PLG-39)", () => {
  let tempDir: string;
  let store: TasksApiStore;
  let domain: TasksDomain;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "tasks-relay-preset-"));
    store = createApiStore(openTasksDatabase(join(tempDir, "tasks.db")), tempDir);
    domain = createDomainHandlers(store, () => null);
  });

  afterEach(async () => {
    store.db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  const cli = (...args: string[]) => runTasksCli(args, store, domain, { threadId: "tg-1" });
  // The board's relay.json shape: one executor for the board, PLG and PRO with presets of their own.
  const config = () =>
    writeFile(
      join(tempDir, "relay.json"),
      `// board\n${JSON.stringify({
        version: 2,
        id: "factory",
        mode: "live",
        homeTask: "PLG-1",
        presets: {
          executor: "Доска · Исполнитель",
          reviewers: ["Review"],
          handoff: "Handoff",
          byProject: { PLG: { executor: "Фабрика · Разработчик" }, PRO: { executor: "Отдел · Исполнитель" } },
        },
      })}`,
    );
  const taskIn = (prefix: string, linked: string | null = `prj_${prefix}`) => {
    const project = domain.createProject({ name: prefix, prefix, color: "blue", linkedBbProjectId: linked }).project;
    const created = domain.createTask({ projectId: project.id, title: "Proposal", status: "on_hold", priority: "none" });
    if (!created.ok) throw new Error("task");
    return created.task.key;
  };

  it("a PLG task gets the PLG executor, a PRO task the PRO one, another project the board's", async () => {
    await config();
    const plg = taskIn("PLG");
    const pro = taskIn("PRO");
    const fvp = taskIn("FVP");
    expect(await cli("relay", "preset", "--task", plg)).toMatchObject({ exitCode: 0, stdout: "Фабрика · Разработчик" });
    expect(await cli("relay", "preset", "--task", pro)).toMatchObject({ exitCode: 0, stdout: "Отдел · Исполнитель" });
    expect(await cli("relay", "preset", "--task", fvp)).toMatchObject({ exitCode: 0, stdout: "Доска · Исполнитель" });
    expect(JSON.parse((await cli("relay", "preset", "--task", plg, "--json")).stdout)).toEqual({ task: plg, preset: "Фабрика · Разработчик", why: "заготовка проекта PLG" });
  });

  it("no answer → exit 1, the caller keeps its own preset: relay off, no task, project not on the board", async () => {
    const plg = taskIn("PLG");
    const off = await cli("relay", "preset", "--task", plg);
    expect(off.exitCode).toBe(1);
    expect(off.stderr).toContain("relay is off");
    await config();
    expect((await cli("relay", "preset", "--task", "PLG-99")).exitCode).toBe(1);
    const unlinked = taskIn("UNS", null);
    expect(await cli("relay", "preset", "--task", unlinked)).toMatchObject({ exitCode: 1 });
    expect((await cli("relay", "preset")).exitCode).toBe(2);
  });
});
