// Fork: `paseo-tasks relay event|events` — agents write duty/improve rows into the event feed (PLG-26).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiStore, createDomainHandlers, type TasksApiStore, type TasksDomain } from "../server/domain";
import { runTasksCli } from "../server/cli-runner";
import { parseSince } from "../server/fork/cli";
import { createRelayState } from "../server/relay/state";
import { openTasksDatabase } from "../server/sqlite";

describe("relay event feed from the CLI", () => {
  let tempDir: string;
  let store: TasksApiStore;
  let domain: TasksDomain;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "tasks-relay-events-"));
    store = createApiStore(openTasksDatabase(join(tempDir, "tasks.db")), tempDir);
    domain = createDomainHandlers(store, () => null);
  });

  afterEach(async () => {
    store.db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  const cli = (...args: string[]) => runTasksCli(args, store, domain, { threadId: "duty-1" });
  const config = () => writeFile(join(tempDir, "relay.json"), `// board\n${JSON.stringify({ version: 2, id: "factory", mode: "live", homeTask: "PLG-1", presets: { executor: "Dev", reviewers: ["Review"], handoff: "Handoff" } })}`);

  it("writes a duty event bound to a task and reads it back", async () => {
    await config();
    const project = domain.createProject({ name: "Factory", prefix: "PLG", color: "blue", linkedBbProjectId: null }).project;
    const created = domain.createTask({ projectId: project.id, title: "Engineer", status: "todo", priority: "none" });
    if (!created.ok) throw new Error("task");

    const added = await cli("relay", "event", "--type", "duty", "--task", created.task.key, "--text", "Telegram не отвечал → перезапуск → running");
    expect(added.exitCode).toBe(0);
    expect(added.stdout).toContain(`duty ${created.task.key}`);

    const [row] = createRelayState(store.db).listEvents({ type: "duty" });
    expect(row).toMatchObject({ chainId: "factory", taskId: created.task.id, taskKey: created.task.key, type: "duty", actor: "duty (агент duty-1)", dryRun: false });

    const listed = await cli("relay", "events", "--type", "duty");
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toContain("Telegram не отвечал → перезапуск → running");
    const json = JSON.parse((await cli("relay", "events", "--project", "PLG", "--json")).stdout) as { type: string }[];
    expect(json.map((e) => e.type)).toEqual(["duty"]);
  });

  it("an event without a task is fine; the relay's own types and empty text are refused", async () => {
    await config();
    expect((await cli("relay", "event", "--type", "improve", "--text", "улучшать нечего")).exitCode).toBe(0);
    expect((await cli("relay", "event", "--type", "launch", "--text", "fake")).exitCode).toBe(2);
    expect((await cli("relay", "event", "--type", "duty")).exitCode).toBe(2);
    expect((await cli("relay", "event", "--type", "duty", "--task", "PLG-99", "--text", "x")).exitCode).toBe(1);
    expect(createRelayState(store.db).listEvents().map((e) => e.type)).toEqual(["improve"]);
  });

  it("without relay.json there is no feed to write to", async () => {
    const result = await cli("relay", "event", "--type", "duty", "--text", "ок");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("relay is off");
  });

  it("reads only the asked window and validates the flags", async () => {
    await config();
    const state = createRelayState(store.db);
    state.addEvent({ at: "2026-01-01T00:00:00.000Z", chainId: "factory", taskId: null, taskKey: null, type: "launch", text: "old" });
    state.addEvent({ chainId: "factory", taskId: null, taskKey: null, type: "launch", text: "new" });
    const recent = await cli("relay", "events");
    expect(recent.stdout).toContain("new");
    expect(recent.stdout).not.toContain("old");
    expect((await cli("relay", "events", "--since", "2025-12-31T00:00:00Z")).stdout).toContain("old");
    expect((await cli("relay", "events", "--since", "yesterday")).exitCode).toBe(2);
    expect((await cli("relay", "events", "--type", "bogus")).exitCode).toBe(2);
    expect((await cli("relay", "events", "--limit", "0")).exitCode).toBe(2);
  });

  it("parseSince takes 30m / 24h / 2d and ISO times", () => {
    const now = Date.parse("2026-12-26T12:00:00.000Z");
    expect(parseSince("30m", now)).toBe("2026-12-26T11:30:00.000Z");
    expect(parseSince("24h", now)).toBe("2026-12-25T12:00:00.000Z");
    expect(parseSince("2d", now)).toBe("2026-12-24T12:00:00.000Z");
    expect(parseSince("2026-12-01T00:00:00Z", now)).toBe("2026-12-01T00:00:00.000Z");
    expect(parseSince("soon", now)).toBeNull();
  });
});
