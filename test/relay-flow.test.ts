// Fork tests (FORK.md): the relay end to end on a real SQLite store with a
// fake Paseo daemon (design/README.md §20). Upstream test files stay untouched.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiStore, createDomainHandlers, type TasksApiStore, type TasksDomain } from "../server/domain";
import { startRelay, watchDomain, type RelayHandle } from "../server/relay";
import { RELAY_AUTHOR } from "../server/relay/act";
import { flushOutbox, initOutbox, putNotice } from "../server/relay/outbox";
import { confirmRunAgents, loadLiveAgents } from "../server/relay/snapshot";
import { openTasksDatabase } from "../server/sqlite";
import { runTasksCli } from "../server/cli-runner";

type Agent = { id: string; status: string; provider: string; workspaceId: string; updatedAt: string; archivedAt: string | null; pendingPermissions: { id: string }[] };

function fakePaseo(root: string) {
  const agents = new Map<string, Agent>();
  const workspaces = new Map<string, { kind: string; dir: string }>();
  const created: { agentId: string; workspaceId: string; prompt: string; provider: string }[] = [];
  const sent: [string, string][] = [];
  const archivedAgents: string[] = [];
  const archivedWorkspaces: string[] = [];
  const timelines = new Map<string, string>();
  let n = 0;
  const handle = (id: string) => ({
    id,
    refresh: async () => {
      const ws = workspaces.get(id);
      return ws ? { id, workspaceDirectory: ws.dir, projectRootPath: root, workspaceKind: ws.kind, archivingAt: null, status: "active" } : null;
    },
    agents: {
      create: async (options: { prompt: string; config: { provider: string } }) => {
        n += 1;
        const agentId = `agent-${n}`;
        agents.set(agentId, { id: agentId, status: "running", provider: options.config.provider.split("/")[0]!, workspaceId: id, updatedAt: new Date().toISOString(), archivedAt: null, pendingPermissions: [] });
        created.push({ agentId, workspaceId: id, prompt: options.prompt, provider: options.config.provider });
        return { id: agentId, timeline: { append: async () => ({}) } };
      },
    },
  });
  const paseo = {
    projects: { list: async () => ({ projects: [{ projectId: "prj_demo", projectDisplayName: "Demo", projectRootPath: root, projectKind: "directory" }] }) },
    workspaces: {
      create: async (options?: { source?: { kind: string; path?: string } }) => {
        n += 1;
        const id = `ws-${n}`;
        workspaces.set(id, { kind: "directory", dir: options?.source?.path ?? root });
        return handle(id);
      },
      ref: (id: string) => handle(id),
      archive: async (id: string) => {
        archivedWorkspaces.push(id);
        return { requestId: "r", workspaceId: id, archivedAt: new Date().toISOString(), error: null };
      },
    },
    agents: {
      list: async () => ({ entries: [...agents.values()].map((agent) => ({ agent })) }),
      ref: (id: string) => ({
        timeline: {
          refetch: async () => ({ entries: timelines.has(id) ? [{ item: { type: "assistant_message", text: timelines.get(id) } }] : [] }),
        },
        send: async (text: string) => void sent.push([id, text]),
        archive: async () => {
          const agent = agents.get(id);
          if (agent) agent.archivedAt = new Date().toISOString();
          archivedAgents.push(id);
          return { archivedAt: new Date().toISOString() };
        },
      }),
    },
    providers: {},
  };
  return { paseo, agents, workspaces, created, sent, archivedAgents, archivedWorkspaces, timelines };
}

function fakeServer(getPaseo: () => unknown) {
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
  const rpcs = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  return {
    handle(contract: { name: string }, fn: (input: unknown, ctx: unknown) => unknown) {
      rpcs.set(contract.name, fn);
    },
    call: (name: string, input: unknown = {}) => rpcs.get(name)!(input, { paseo: getPaseo() }),
    on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
      return () => handlers.set(name, (handlers.get(name) ?? []).filter((h) => h !== handler));
    },
    async fire(name: string, event: unknown) {
      for (const handler of handlers.get(name) ?? []) await handler(event, { paseo: getPaseo() });
    },
    count: (name: string) => (handlers.get(name) ?? []).length,
  };
}

describe("relay flow", () => {
  let tempDir: string;
  let store: TasksApiStore;
  let domain: TasksDomain;
  let fake: ReturnType<typeof fakePaseo>;
  let server: ReturnType<typeof fakeServer>;
  let relay: RelayHandle | null;
  let notices: string[][];
  let previousHome: string | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "tasks-relay-"));
    previousHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = tempDir;
    store = createApiStore(openTasksDatabase(join(tempDir, "tasks.db")), tempDir);
    domain = createDomainHandlers(store, () => null);
    fake = fakePaseo(tempDir);
    server = fakeServer(() => fake.paseo);
    notices = [];
    relay = null;
  });

  afterEach(async () => {
    relay?.stop();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    store.db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  const preset = (name: string, providerId: string) =>
    domain.createPreset({ name, providerId, modelId: providerId === "codex" ? "gpt-6" : "claude-opus-5-5", reasoningLevel: "high", permissionMode: "auto" }).preset;

  function board() {
    const project = domain.createProject({ name: "Factory", prefix: "PLG", color: "blue", linkedBbProjectId: "prj_demo" }).project;
    const make = (title: string, status: "todo" | "on_hold" | "in_review" | "backlog" = "todo", priority: "none" | "high" = "none") => {
      const created = domain.createTask({ projectId: project.id, title, status, priority });
      if (!created.ok) throw new Error("task");
      return created.task;
    };
    const home = make("Home", "backlog");
    preset("Dev", "claude");
    preset("Review Codex", "codex");
    preset("Handoff", "claude");
    return { project, home, make };
  }

  async function writeConfig(chain: Record<string, unknown> = {}, top: Record<string, unknown> = {}) {
    await writeFile(
      join(tempDir, "relay.json"),
      `// relay settings\n${JSON.stringify({
        version: 1,
        notifyCommand: ["notify", "{taskKey}", "{message}"],
        ...top,
        chains: [
          {
            id: "factory",
            mode: "live",
            projects: ["PLG"],
            homeTask: "PLG-1",
            handoff: { preset: "Handoff" },
            executors: { PLG: { preset: "Dev", reviewPresets: ["Review Codex"] } },
            ...chain,
          },
        ],
      })}`,
    );
  }

  function start(extra: { now?: () => number } = {}) {
    relay = startRelay(server as never, {
      store,
      domain,
      getPaseo: () => fake.paseo as never,
      intervalMs: 3_600_000,
      debounceMs: 3_600_000,
      runCommand: async (command, args) => void notices.push([command, ...args]),
      log: () => {},
      ...extra,
    });
    return relay;
  }

  const agentSays = async (agentId: string, taskId: string, body: string) => {
    await domain.createComment({ taskId, body, notify: false, kind: "agent", authorName: `agent (${agentId})`, threadId: agentId });
  };
  const turnEnds = async (agentId: string, text: string | null = null, kind: "completed" | "failed" = "completed", error = "quota") => {
    const agent = fake.agents.get(agentId)!;
    agent.status = "idle";
    await server.fire("agent.turn_ended", {
      agent: { id: agentId, workspaceId: agent.workspaceId, parentAgentId: null, provider: agent.provider, cwd: tempDir, title: null },
      turnId: "t",
      outcome: kind === "failed" ? { kind, error: { message: error } } : { kind },
      timeline: text ? [{ type: "assistant_message", text }] : [],
    });
  };
  const relayComments = (taskId: string) => store.tasks.listComments(taskId).filter((c) => c.authorName === RELAY_AUTHOR).map((c) => c.body);

  it("does nothing without relay.json, and nothing with a broken one", async () => {
    const { make } = board();
    make("Work");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await start().reconcileNow();
    expect(fake.created).toHaveLength(0);
    await writeFile(join(tempDir, "relay.json"), "{ not json");
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(0);
    expect(errors).toHaveBeenCalledTimes(1);
    errors.mockRestore();
  });

  it("1, 15, 26, 27, 54, 10: executor → reviewer and handoff → Done → sleep, one agent per step", async () => {
    const { home, make } = board();
    const work = make("Work", "todo", "high");
    await writeConfig();
    start();

    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(1);
    const executor = fake.created[0]!;
    expect(executor.prompt).toContain("Задача PLG-2, эстафета «factory». Работай по навыку `relay-executor`.");
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
    // 15: the same facts twice start nobody new.
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(1);

    await agentSays(executor.agentId, work.id, "Сделано, тесты 12/12.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
    await turnEnds(executor.agentId);
    await relay!.reconcileNow(); // closes the run
    await relay!.reconcileNow(); // reviewer + handoff
    expect(fake.created).toHaveLength(3);
    const reviewer = fake.created.find((c) => c.prompt.includes("Ты проверяющий"));
    const handoff = fake.created.find((c) => c.prompt.includes("Ты передающий"));
    expect(reviewer!.workspaceId).toBe(executor.workspaceId);
    expect(reviewer!.provider).toBe("codex/gpt-6");
    expect(reviewer!.prompt).toContain("Круг проверки 1 из 3");
    expect(handoff!.workspaceId).not.toBe(executor.workspaceId);
    expect(handoff!.prompt).toContain("Ты передающий эстафеты «factory»");
    expect(handoff!.prompt).toContain("Сделано, тесты 12/12.");
    expect(store.tasks.listTaskThreads(home.id).map((t) => t.threadId)).toContain(handoff!.agentId);
    // 69: delegate would move the home task to In Progress; it stays in Backlog.
    expect(store.tasks.getTask(home.id)?.status).toBe("backlog");

    await agentSays(reviewer!.agentId, work.id, "Прогнал тесты 12/12, критерии выполнены.\nВердикт: принято");
    await turnEnds(reviewer!.agentId);
    await turnEnds(handoff!.agentId, "Посмотрел план.\nПервой: нет — новых задач нет");
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("done");
    expect(fake.archivedAgents).toEqual(expect.arrayContaining([reviewer!.agentId, handoff!.agentId]));
    // 54: the handoff's service workspace goes right away; the card's workspace goes once
    // the card is Done and nobody works in it (owner: archive what is no longer needed).
    expect(fake.archivedWorkspaces).toContain(handoff!.workspaceId);
    await relay!.reconcileNow();
    expect(fake.archivedWorkspaces).toContain(executor.workspaceId);
    expect(fake.archivedAgents).toContain(executor.agentId);
    expect(relay!.state.listEvents({ type: "archive" }).some((e) => e.taskKey === "PLG-2" && e.text.includes("в архив рабочее место"))).toBe(true);

    await relay!.reconcileNow();
    await relay!.reconcileNow();
    // Nothing here needs the owner: no Telegram message at all (§19d).
    expect(notices).toHaveLength(0);
    expect(relayComments(home.id).some((b) => b.startsWith("Запущен «Dev» (claude) на PLG-2 — заготовка проекта PLG"))).toBe(true);
    expect(fake.created).toHaveLength(3);

    // 64: every decision is a feed event.
    const events = relay!.state.listEvents({ chainId: "factory" });
    const types = (key: string) => events.filter((e) => e.taskKey === key).map((e) => e.type);
    expect(types("PLG-2")).toEqual(expect.arrayContaining(["launch", "run", "verdict", "status", "archive"]));
    expect(events.find((e) => e.type === "verdict")!.text).toBe("PLG-2: проверяющий — accepted");
    expect(events.find((e) => e.type === "launch" && e.text.startsWith("Проверка PLG-2"))!.text).toContain("(codex, круг 1) — другой провайдер, чем у исполнителя");
    expect(events.filter((e) => e.type === "sleep")).toHaveLength(1);
    // Code decisions are the relay's; the handoff's choice is the handoff agent's.
    expect(events.filter((e) => e.dryRun || e.actor !== "relay").map((e) => [e.type, e.actor])).toEqual([["choice", handoff!.agentId]]);
    expect(relay!.state.listEvents({ project: "plg", type: "verdict" })).toHaveLength(1);
    expect(relay!.state.listEvents({ project: "DST" })).toHaveLength(0);
  });

  it("60, 61, 63: Todo below todoMin → the handoff refills from Backlog; picks go to the feed, no second wake-up", async () => {
    const { home, make } = board();
    const pick = make("Important");
    store.tasks.updateTask(pick.id, { status: "backlog" });
    const later = make("Later");
    store.tasks.updateTask(later.id, { status: "backlog" });
    store.tasks.addTaskLabel(later.id, store.tasks.createLabel({ projectId: home.projectId, name: "later", color: "gray" }).id);
    await writeConfig();
    start();

    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(1);
    const handoff = fake.created[0]!;
    expect(handoff.prompt).toContain("Пополнение: в Todo 0 из 3 (todoMin)");
    expect(handoff.prompt).toContain("Из бэклога: <KEY> — почему");

    domain.updateTask({ taskId: pick.id, status: "todo", authorName: `agent (${handoff.agentId})` });
    await turnEnds(handoff.agentId, "Из бэклога: PLG-2 — первая в плане\nПервой: PLG-2 — первая в плане");
    await relay!.reconcileNow(); // closes the handoff
    await relay!.reconcileNow(); // the executor on PLG-2
    expect(fake.created).toHaveLength(2);
    expect(fake.created[1]!.prompt).toContain("Задача PLG-2");
    const backlogEvents = relay!.state.listEvents({ type: "backlog" });
    expect(backlogEvents).toEqual([expect.objectContaining({ taskKey: "PLG-2", text: "Из бэклога: PLG-2 — первая в плане.", actor: handoff.agentId })]);
    // Only a `later` task is left in Backlog: nobody is woken for a refill.
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(2);
  });

  it("28: «вернуть» → the next executor continues in the same workspace", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    await agentSays(executor.agentId, work.id, "Готово.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
    await turnEnds(executor.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    const reviewer = fake.created.find((c) => c.provider.startsWith("codex"))!;
    await agentSays(reviewer.agentId, work.id, "- нет теста на пустой ввод\nВердикт: вернуть");
    await turnEnds(reviewer.agentId);
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("todo");
    expect(store.tasks.listLabelsForTask(work.id).map((l) => l.name)).toEqual(["rework"]);
    // The handoff is still at work: wait for it, then the continuation starts.
    const handoff = fake.created.find((c) => c.agentId !== executor.agentId && c.agentId !== reviewer.agentId)!;
    await turnEnds(handoff.agentId, "Первой: нет");
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    const again = fake.created.at(-1)!;
    expect(again.agentId).not.toBe(executor.agentId);
    expect(again.workspaceId).toBe(executor.workspaceId);
    expect(again.prompt).toContain("Продолжение: проверяющий вернул задачу на доработку.");
    expect(again.prompt).toContain("продолжи ветку");
    expect(relay!.state.listResumes()).toHaveLength(0);
  });

  it("3, 4: a permission request is a feed event and waits for the digest; a failed turn retries once", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    fake.agents.get(executor.agentId)!.pendingPermissions = [{ id: "perm-7" }];
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(notices).toHaveLength(0);
    expect(relay!.state.listEvents({ type: "note" }).filter((e) => e.text.includes("ждёт разрешения"))).toHaveLength(1);
    const held = store.db.prepare<[], { channel: string; hold_minutes: number }>("SELECT channel, hold_minutes FROM relay_outbox WHERE key LIKE 'notify:permission:%'").all();
    expect(held).toEqual([{ channel: "digest", hold_minutes: 30 }]);
    fake.agents.get(executor.agentId)!.pendingPermissions = [];
    await turnEnds(executor.agentId, null, "failed");
    await relay!.reconcileNow(); // closes the run: Todo + retry record
    await relay!.reconcileNow(); // the queue retries it
    expect(fake.created).toHaveLength(2);
    expect(fake.created[1]!.prompt).toContain("Это повтор: прошлая попытка упала с ошибкой «quota»");
    // One workspace per card: the retry starts where the first attempt worked.
    expect(fake.created[1]!.workspaceId).toBe(executor.workspaceId);
    expect(store.tasks.getTask(work.id)?.status).toBe("in_progress");
  });

  it("a restart between agent creation and setRunAgent: the agent is adopted, no second one (review blocker 1)", async () => {
    const { make } = board();
    const work = make("Work", "in_review");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const reviewer = fake.created.find((c) => c.prompt.includes("Ты проверяющий"))!;
    // Simulate the crash window: the run lost its agent id.
    const open = relay!.state.listOpenRuns().find((r) => r.role === "reviewer")!;
    store.db.prepare("UPDATE relay_runs SET agent_id = NULL WHERE id = ?").run(open.id);
    relay!.stop();
    relay = null;
    start();
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => c.prompt.includes("Ты проверяющий"))).toHaveLength(1);
    expect(relay!.state.getRun(open.id)?.agentId).toBe(reviewer.agentId);
    expect(relay!.state.getRun(open.id)?.endedAt).toBeNull();
    expect(store.tasks.getTask(work.id)?.status).toBe("in_review");
  });

  it("a launch error of the reviewer is retried once, then waits for tomorrow — never the owner (review blocker 3)", async () => {
    const { make } = board();
    const work = make("Work", "in_review");
    await writeConfig({ executors: { PLG: { preset: "Dev", reviewPresets: ["Review Codex", "Review Claude"] } } });
    preset("Review Claude", "claude");
    const realCreate = fake.paseo.workspaces.create;
    fake.paseo.workspaces.create = async () => {
      throw new Error("daemon busy");
    };
    start();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    errors.mockRestore();
    fake.paseo.workspaces.create = realCreate;
    const runs = relay!.state.listRunsForTask(work.id).filter((r) => r.role === "reviewer");
    expect(runs.map((r) => [r.attempt, r.outcome])).toEqual([[1, "failed"], [2, "failed"]]);
    expect(store.tasks.listLabelsForTask(work.id).map((l) => l.name)).not.toContain("approve");
    expect(notices).toHaveLength(0);
  });

  it("PLG-36: Codex refuses for its limit → one error in the feed, the next check goes to Claude with the reason in its launch event", async () => {
    const { make } = board();
    const a = make("A", "in_review");
    const b = make("B", "in_review");
    preset("Review Claude", "claude");
    await writeConfig({ concurrency: 3, executors: { PLG: { preset: "Dev", reviewPresets: ["Review Codex", "Review Claude"] } } }, { maxAgents: 5 });
    start();
    await relay!.reconcileNow();
    const first = fake.created.filter((c) => c.provider.startsWith("codex"));
    expect(first).toHaveLength(2);
    const limit = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 6:10 AM.";
    for (const c of first) await turnEnds(c.agentId, null, "failed", limit);
    await relay!.reconcileNow(); // both checks closed as failed
    const c = make("C", "in_review");
    await relay!.reconcileNow(); // retries of A and B, and C — none on Codex
    expect(fake.created.filter((x) => x.provider.startsWith("codex"))).toHaveLength(2);
    expect(fake.created.filter((x) => x.provider.startsWith("claude") && x.prompt.includes("Ты проверяющий"))).toHaveLength(3);
    const errors = relay!.state.listEvents({ type: "error" });
    expect(errors.map((e) => e.text)).toEqual([expect.stringMatching(/^Провайдер codex: лимит провайдера/)]);
    const launch = relay!.state.listEvents({ type: "launch" }).find((e) => e.taskId === c.id)!;
    expect(launch.text).toMatch(/^Проверка PLG-\d+: запущен «Review Claude» \(claude, круг 1\) — «Review Codex» пропущена: у codex лимит провайдера/);
    expect([a.id, b.id].every((id) => relay!.state.listRunsForTask(id).filter((r) => r.role === "reviewer").length === 2)).toBe(true);
  });

  it("PLG-37: the reviewer's daily limit used up → one event in the feed with the key and the reason, not repeated that day; sleep names the task", async () => {
    const { make } = board();
    const work = make("Work", "in_review");
    await writeConfig({ limits: { runsPerTaskPerDay: 1 } });
    start();
    await relay!.reconcileNow();
    const check = fake.created.find((c) => c.prompt.includes("Ты проверяющий"))!;
    await turnEnds(check.agentId, null, "failed", "ветка исполнителя изменилась");
    await relay!.reconcileNow(); // the check closed as failed: one real run of one
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => c.prompt.includes("Ты проверяющий"))).toHaveLength(1);
    const deferred = relay!.state.listEvents({ type: "pause" }).filter((e) => e.text.includes("отложена до завтра"));
    expect(deferred.map((e) => [e.taskKey, e.text])).toEqual([[work.key, `${work.key}: проверка отложена до завтра — запусков проверяющего сегодня 1 из 1.`]]);
    const sleep = relay!.state.listEvents({ type: "sleep" }).map((e) => e.text);
    expect(sleep).toContain(`Сон: работы нет до завтра — ${work.key} ждут дневного лимита.`);
    expect(sleep).not.toContain("Сон: работы нет.");
  });

  it("19d: two launch errors of the executor → Todo, no owner labels, no decision; tried again the next day (PLG-2 review round 1, defect 3)", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig({ executors: { PLG: { preset: "Dev", fallbackPreset: "Dev B", reviewPresets: ["Review Codex"] } } });
    preset("Dev B", "codex");
    let clock = Date.now();
    const realCreate = fake.paseo.workspaces.create;
    fake.paseo.workspaces.create = async () => {
      throw new Error("daemon unavailable");
    };
    start({ now: () => clock });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    errors.mockRestore();
    fake.paseo.workspaces.create = realCreate;
    const runs = relay!.state.listRunsForTask(work.id).filter((r) => r.role === "executor");
    expect(runs.map((r) => [r.attempt, r.outcome])).toEqual([[1, "failed"], [2, "failed"]]);
    expect(store.tasks.getTask(work.id)?.status).toBe("todo");
    expect(store.tasks.listLabelsForTask(work.id).map((l) => l.name)).toEqual([]);
    const outbox = store.db.prepare<[], { key: string; channel: string }>("SELECT key, channel FROM relay_outbox").all();
    expect(outbox.filter((row) => row.channel === "decision")).toEqual([]);
    expect(outbox.filter((row) => row.key.startsWith("notify:two-failures:"))).toEqual([expect.objectContaining({ channel: "digest" })]);
    expect(relayComments(work.id).join("\n")).not.toContain("решение за владельцем");

    // The same day: no third attempt. The next day: the queue tries again.
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => c.prompt.includes("Задача PLG-2"))).toHaveLength(0);
    clock += 24 * 3600_000;
    await relay!.reconcileNow();
    expect(fake.created.filter((c) => c.prompt.includes("Задача PLG-2"))).toHaveLength(1);
  });

  it("87: the executor sets In Review but its turn goes on: no reviewer until the turn ends (PLG-2 review round 1, defect 1)", async () => {
    const { make } = board();
    const work = make("Work");
    make("Next");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    await agentSays(executor.agentId, work.id, "Сделано.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(1);
    expect(relay!.state.listOpenRuns().map((r) => r.agentId)).toEqual([executor.agentId]);
    await turnEnds(executor.agentId);
    await relay!.reconcileNow();
    expect(relay!.state.listRunsForTask(work.id).find((r) => r.role === "executor")?.outcome).toBe("reported");
    expect(fake.created.length).toBeGreaterThan(1);
  });

  it("one workspace per card: a manual delegate reuses the task's live workspace, a new one only without it", async () => {
    const { make } = board();
    const work = make("Work");
    const dev = store.tasks.listPresets().find((p) => p.name === "Dev")!;
    const first = await domain.delegate({ taskId: work.id, presetId: dev.id }, fake.paseo as never);
    const second = await domain.delegate({ taskId: work.id, presetId: dev.id }, fake.paseo as never);
    expect(second.workspaceId).toBe(first.workspaceId);
    expect(fake.workspaces.size).toBe(1);
    // The workspace is gone (archived): the next delegate creates a new one.
    fake.workspaces.delete(first.workspaceId!);
    const third = await domain.delegate({ taskId: work.id, presetId: dev.id }, fake.paseo as never);
    expect(third.workspaceId).not.toBe(first.workspaceId);
  });

  it("the turn-end event has no final text: it is read from the agent timeline (seen live)", async () => {
    const { make } = board();
    const pick = make("Important");
    store.tasks.updateTask(pick.id, { status: "backlog" });
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const handoff = fake.created[0]!;
    domain.updateTask({ taskId: pick.id, status: "todo", authorName: `agent (${handoff.agentId})` });
    fake.timelines.set(handoff.agentId, "Из бэклога: PLG-2 — первая в плане\nПервой: PLG-2 — первая");
    await turnEnds(handoff.agentId, null);
    await relay!.reconcileNow();
    const closed = relay!.state.listRunsForTask(store.tasks.listTasks({ projectId: pick.projectId }).find((t) => t.title === "Home")!.id)[0]!;
    expect(closed).toMatchObject({ outcome: "choice", suggestion: "PLG-2" });
    expect(relay!.state.listEvents({ type: "backlog" })).toHaveLength(1);
  });

  it("dry-run: nothing starts, the journal says what would happen once a day", async () => {
    const { home, make } = board();
    make("Work");
    await writeConfig({ mode: "dry-run" });
    start();
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(0);
    const lines = relayComments(home.id).filter((b) => b.includes("запустить исполнителя «Dev» на PLG-2"));
    expect(lines).toEqual(["[dry-run] было бы: запустить исполнителя «Dev» на PLG-2 (queue)"]);
    expect(notices).toHaveLength(0);
    // 64: the feed has it once, as a launch flagged dry-run.
    expect(relay!.state.listEvents({ type: "launch" })).toEqual([
      expect.objectContaining({ dryRun: true, taskKey: "PLG-2", text: "было бы: запустить исполнителя «Dev» на PLG-2 (queue)" }),
    ]);
  });

  it("26b: without review presets the check does not run: an error in the feed, no approve, no message", async () => {
    const { make } = board();
    const work = make("Ready", "in_review");
    await writeConfig({ executors: { PLG: { preset: "Dev", reviewPresets: [] } } });
    start();
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(store.tasks.listLabelsForTask(work.id)).toHaveLength(0);
    expect(fake.created).toHaveLength(0);
    expect(notices).toHaveLength(0);
    expect(relay!.state.listEvents({ type: "error" }).some((e) => e.text.includes("нет заготовки проверяющего"))).toBe(true);
  });

  it("listens to events and stops cleanly", () => {
    board();
    start();
    expect(server.count("agent.turn_ended")).toBe(1);
    relay!.stop();
    expect(server.count("agent.turn_ended")).toBe(0);
    relay = null;
  });

  it("73: pause from the CLI and the board button: nothing starts, running agents finish, resume starts again", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    start();
    const paused = await runTasksCli(["relay", "pause"], store, domain, { threadId: "lead-1" });
    expect(paused.exitCode).toBe(0);
    expect(paused.stdout).toContain("Эстафета: пауза");
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(0);
    const status = server.call("tasks.relay_status") as { state: string; paused: boolean; queued: number; pausedBy: string; source: string };
    expect(status).toMatchObject({ state: "paused", paused: true, queued: 1, pausedBy: "агент lead-1", source: "button" });
    const events = relay!.state.listEvents({ type: "pause" });
    expect(events.map((e) => e.text)).toEqual([expect.stringContaining("Пауза (агент lead-1)")]);

    const resumed = server.call("tasks.relay_set_paused", { paused: false }) as { paused: boolean };
    expect(resumed.paused).toBe(false);
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(1);
    expect(store.tasks.getTask(work.id)!.status).toBe("in_progress");
    expect((server.call("tasks.relay_status") as { state: string; working: number })).toMatchObject({ state: "running", working: 1 });
    // A pause now leaves the executor at work; the status says so.
    server.call("tasks.relay_set_paused", { paused: true });
    await relay!.reconcileNow();
    expect(fake.archivedAgents).toHaveLength(0);
    const json = JSON.parse((await runTasksCli(["relay", "status", "--json"], store, domain, {})).stdout);
    expect(json).toMatchObject({ state: "paused", working: 1, detail: "работающие доделывают ход" });
  });

  it("78: version 2 takes every project on the board; one without a Paseo link gets one owner task", async () => {
    const { make } = board();
    make("Work");
    const inbox = domain.createProject({ name: "Unsorted", prefix: "UNS", color: "gray", linkedBbProjectId: null }).project;
    const stray = domain.createTask({ projectId: inbox.id, title: "Stray", status: "todo" });
    expect(stray.ok).toBe(true);
    await writeFile(join(tempDir, "relay.json"), JSON.stringify({
      version: 2, id: "factory", mode: "live", homeTask: "PLG-1",
      presets: { executor: "Dev", reviewers: ["Review Codex"], handoff: "Handoff" },
    }));
    start();
    await relay!.reconcileNow();
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]!.prompt).toContain("PLG-2");
    const asks = store.tasks.listTasks({ projectId: inbox.id }).filter((t) => t.title.includes("Привязать"));
    expect(asks).toHaveLength(1);
    expect(store.tasks.listLabels(inbox.id).map((l) => l.name)).toContain("owner");
    await relay!.reconcileNow();
    expect(store.tasks.listTasks({ projectId: inbox.id }).filter((t) => t.title.includes("Привязать"))).toHaveLength(1);
    expect(relay!.state.listEvents({ type: "note" }).some((e) => e.text.startsWith("UNS: проект не привязан"))).toBe(true);
  });

  it("80: the reviewer works in its own copy of the executor's HEAD, nested repositories too; the copy goes after the verdict", async () => {
    const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    const commitIn = async (dir: string, file: string, text: string) => {
      await mkdir(dir, { recursive: true });
      if (!existsSync(join(dir, ".git"))) sh(dir, "init", "-q");
      await writeFile(join(dir, file), text);
      sh(dir, "add", file);
      sh(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", file);
      return sh(dir, "rev-parse", "HEAD");
    };
    await writeFile(join(tempDir, ".gitignore"), "plugins/\nreview-copies/\n*.db*\nrelay.json\n");
    const head = await commitIn(tempDir, "README.md", "outer v1");
    await commitIn(join(tempDir, "plugins", "inner"), "code.ts", "inner v1");
    await mkdir(join(tempDir, "node_modules"), { recursive: true });

    const { make } = board();
    const work = make("Work");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    await agentSays(executor.agentId, work.id, "Сделано.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
    await turnEnds(executor.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    const reviewer = fake.created.find((c) => c.prompt.includes("Ты проверяющий"))!;
    expect(reviewer.workspaceId).not.toBe(executor.workspaceId);
    const copyDir = fake.workspaces.get(reviewer.workspaceId)!.dir;
    expect(copyDir.startsWith(join(tempDir, "review-copies"))).toBe(true);
    expect(sh(copyDir, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(copyDir, "plugins", "inner", "code.ts"), "utf8")).toBe("inner v1");
    expect(existsSync(join(copyDir, "node_modules"))).toBe(true);
    expect(reviewer.prompt).toContain(`Ты работаешь в своей временной копии ${copyDir}`);

    // What the reviewer writes stays in its copy.
    await writeFile(join(copyDir, "plugins", "inner", "code.ts"), "reviewer was here");
    expect(readFileSync(join(tempDir, "plugins", "inner", "code.ts"), "utf8")).toBe("inner v1");

    await agentSays(reviewer.agentId, work.id, "Проверил.\nВердикт: принято");
    await turnEnds(reviewer.agentId);
    await relay!.reconcileNow();
    expect(store.tasks.getTask(work.id)?.status).toBe("done");
    expect(existsSync(copyDir)).toBe(false);
    expect(fake.archivedWorkspaces).toContain(reviewer.workspaceId);
    expect(sh(join(tempDir, "plugins", "inner"), "worktree", "list")).not.toContain("review-copies");
    expect(sh(tempDir, "worktree", "list")).not.toContain("review-copies");
  });

  // PLG-28: the guard watches the reviewer's copy, the copy is cut at the commits of the executor's report.
  describe("PLG-28: review copy from the executor's report", () => {
    const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    const commitIn = async (dir: string, file: string, text: string) => {
      await mkdir(dir, { recursive: true });
      if (!existsSync(join(dir, ".git"))) sh(dir, "init", "-q", "-b", "main");
      await writeFile(join(dir, file), text);
      sh(dir, "add", file);
      sh(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", file);
      return sh(dir, "rev-parse", "HEAD");
    };
    // The executor reports and goes to In Review; the reviewer starts. Returns the reviewer and its copy.
    const toReview = async (report: string) => {
      const { make } = board();
      const work = make("Work");
      await writeConfig();
      start();
      await relay!.reconcileNow();
      const executor = fake.created[0]!;
      await agentSays(executor.agentId, work.id, report);
      domain.updateTask({ taskId: work.id, status: "in_review", authorName: `agent (${executor.agentId})` });
      await turnEnds(executor.agentId);
      await relay!.reconcileNow();
      await relay!.reconcileNow();
      const reviewer = fake.created.find((c) => c.prompt.includes("Ты проверяющий"))!;
      return { work, executor, reviewer, copyDir: fake.workspaces.get(reviewer.workspaceId)!.dir };
    };
    const verdict = async (reviewer: { agentId: string }, taskId: string) => {
      await agentSays(reviewer.agentId, taskId, "Проверил.\nВердикт: принято");
      await turnEnds(reviewer.agentId);
      await relay!.reconcileNow();
    };
    let outerDir: string;
    beforeEach(async () => {
      outerDir = await mkdtemp(join(tmpdir(), "tasks-relay-ext-"));
      await writeFile(join(tempDir, ".gitignore"), "plugins/\nreview-copies/\n*.db*\nrelay.json\n");
      await commitIn(tempDir, "README.md", "outer v1");
    });
    afterEach(async () => {
      await rm(outerDir, { recursive: true, force: true });
    });

    it("another agent's commit in the shared project folder during the review does not void the verdict", async () => {
      const { work, reviewer, copyDir } = await toReview("Сделано.\nПредлагаю следующим: нет");
      // Another agent commits to the shared folder (main) while the reviewer works.
      await commitIn(tempDir, "OTHER.md", "another task");
      await verdict(reviewer, work.id);
      expect(store.tasks.getTask(work.id)?.status).toBe("done");
      expect(relay!.state.listEvents({ type: "error" })).toEqual([]);
      expect(existsSync(copyDir)).toBe(false);
    });

    it("checking out another commit in the copy is fine; the reviewer's own commit there voids the verdict", async () => {
      await commitIn(tempDir, "README.md", "outer v2");
      const { work, reviewer, copyDir } = await toReview("Сделано.\nПредлагаю следующим: нет");
      // A bug check on the commit before the fix and back: allowed.
      sh(copyDir, "checkout", "-q", "--detach", "HEAD~1");
      await verdict(reviewer, work.id);
      expect(store.tasks.getTask(work.id)?.status).toBe("done");

      domain.updateTask({ taskId: work.id, status: "in_review" });
      await relay!.reconcileNow();
      await relay!.reconcileNow();
      const second = fake.created.filter((c) => c.prompt.includes("Ты проверяющий")).at(-1)!;
      expect(second.agentId).not.toBe(reviewer.agentId);
      const secondCopy = fake.workspaces.get(second.workspaceId)!.dir;
      await commitIn(secondCopy, "REVIEWER.md", "reviewer was here");
      await verdict(second, work.id);
      expect(store.tasks.getTask(work.id)?.status).not.toBe("done");
      expect(relay!.state.listEvents({ type: "error" }).map((e) => e.text).join("\n")).toContain("проверяющий коммитил в своей копии");
    });

    it("work in a nested repository on its branch: the copy holds the commit of the report, not the nested HEAD", async () => {
      const inner = join(tempDir, "plugins", "inner");
      const installed = await commitIn(inner, "code.ts", "inner v1");
      sh(inner, "checkout", "-q", "-b", "fix/thing");
      await commitIn(inner, "code.ts", "inner v2");
      const fixed = await commitIn(inner, "code.ts", "inner v3 — the fix");
      sh(inner, "checkout", "-q", "--detach", installed); // the shared folder runs the installed version
      const { reviewer, copyDir } = await toReview(`Сделано: ветка fix/thing, коммиты ${fixed.slice(0, 7)}.\nПредлагаю следующим: нет`);
      expect(readFileSync(join(copyDir, "plugins", "inner", "code.ts"), "utf8")).toBe("inner v3 — the fix");
      expect(sh(join(copyDir, "plugins", "inner"), "rev-parse", "HEAD")).toBe(fixed);
      expect(reviewer.prompt).toContain(`коммит ${fixed.slice(0, 12)} из отчёта исполнителя (ветка fix/thing)`);
      expect(sh(inner, "rev-parse", "HEAD")).toBe(installed);
    });

    it("work in a separate repository named in the report: the reviewer starts in its copy at the report's commit, submodules included", async () => {
      const lib = join(outerDir, "lib");
      await commitIn(lib, "lib.ts", "lib v1");
      const app = join(outerDir, "app");
      await commitIn(app, "app.ts", "app v1");
      execFileSync("git", ["-C", app, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib"]);
      sh(app, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "submodule");
      const done = await commitIn(app, "app.ts", "app v2 — the work");
      await commitIn(app, "app.ts", "app v3 — later, not in the report");
      const { reviewer, copyDir } = await toReview(`Работа в отдельном репозитории ${app}, коммит ${done.slice(0, 9)}.\nПредлагаю следующим: нет`);
      expect(copyDir.startsWith(join(tempDir, "review-copies"))).toBe(true);
      expect(readFileSync(join(copyDir, "app.ts"), "utf8")).toBe("app v2 — the work");
      expect(readFileSync(join(copyDir, "lib", "lib.ts"), "utf8")).toBe("lib v1");
      expect(reviewer.prompt).toContain(`отдельный репозиторий ${app} → ${copyDir}: коммит ${done.slice(0, 12)} из отчёта исполнителя`);
      await verdict(reviewer, (store.tasks.listTasks({}).find((t) => t.title === "Work"))!.id);
      expect(existsSync(copyDir)).toBe(false);
      expect(sh(app, "worktree", "list")).not.toContain("review-copies");
    });

    it("a branch without commits counts only when it is in one repository", async () => {
      const inner = join(tempDir, "plugins", "inner");
      const installed = await commitIn(inner, "code.ts", "inner v1");
      sh(inner, "checkout", "-q", "-b", "fix/only-here");
      const tip = await commitIn(inner, "code.ts", "inner v2");
      sh(inner, "checkout", "-q", "--detach", installed);
      const { findReviewTargets } = await import("../server/fork/review-copy");
      const one = [...(await findReviewTargets(tempDir, "Сделано, ветка fix/only-here.")).values()];
      expect(one.map((t) => [t.repo, t.commit, t.branch])).toEqual([[inner, tip, "fix/only-here"]]);
      // «main» is in both repositories: no target, every repository at its HEAD.
      expect((await findReviewTargets(tempDir, "Сделано, ветка main.")).size).toBe(0);
    });

    it("a separate repository merely mentioned next to work in the workspace gets no copy", async () => {
      const inner = join(tempDir, "plugins", "inner");
      const fixed = await commitIn(inner, "code.ts", "inner v1");
      const app = join(outerDir, "app");
      const quoted = await commitIn(app, "app.ts", "app v1");
      const { findReviewTargets } = await import("../server/fork/review-copy");
      const report = `Сделано: коммит ${fixed.slice(0, 7)}. Проверил на отчёте другой задачи: ${app} @ ${quoted.slice(0, 8)}.`;
      expect([...(await findReviewTargets(tempDir, report)).values()].map((t) => t.repo)).toEqual([inner]);
      // Only the separate repository knows a commit: it is copied.
      expect([...(await findReviewTargets(tempDir, `Работа в ${app}, коммит ${quoted.slice(0, 8)}.`)).values()].map((t) => t.repo)).toEqual([app]);
    });

    it("a report without commits: the reviewer is told to cut the copy himself and where from", async () => {
      const { reviewer } = await toReview("Сделано, всё работает.\nПредлагаю следующим: нет");
      expect(reviewer.prompt).toContain("код не нашёл ни одного коммита");
      expect(reviewer.prompt).toContain("worktree add --detach");
    });
  });

  it("83, 84: owner messages — decisions batched per 15 minutes, one per task until answered, exit 3 is «queued», the digest once a day", async () => {
    const db = store.db;
    initOutbox(db);
    let at = Date.parse("2026-12-26T10:00:00.000Z");
    const sent: [string, string][] = [];
    const events: string[] = [];
    let answered = false;
    const flush = () => flushOutbox({
      db, chainId: "factory", now: at,
      send: async (key, text) => (sent.push([key, text]), "queued"),
      ownerAnsweredSince: () => answered,
      event: (text) => void events.push(text),
    });
    const decision = (key: string, task: string) => putNotice(db, { key, chainId: "factory", taskKey: task, channel: "decision", text: `«T» (${task}): решите` }, at);

    decision("a", "PLG-5");
    expect(await flush()).toBeNull();
    expect(sent).toEqual([["PLG-5", "«T» (PLG-5): решите"]]);
    expect(events.at(-1)).toContain("в очереди Telegram");

    at += 60_000;
    decision("b", "PLG-6");
    decision("c", "PLG-7");
    decision("d", "PLG-5"); // the owner has not answered PLG-5 yet
    const next = await flush();
    expect(sent).toHaveLength(1);
    expect(next).toBe(Date.parse("2026-12-26T10:15:00.000Z"));
    expect(events.some((e) => e.includes("не ответил на прошлое сообщение по PLG-5"))).toBe(true);
    at = next!;
    await flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]![1]).toMatch(/^Нужны ваши решения \(2\):\n1\) «T» \(PLG-6\)/);

    // Digest: a permission counts only after 30 minutes and only while still emitted.
    putNotice(db, { key: "p1", chainId: "factory", taskKey: "PLG-8", channel: "digest", text: "ждёт разрешения", holdMinutes: 30 }, at);
    putNotice(db, { key: "f1", chainId: "factory", taskKey: "PLG-9", channel: "digest", text: "две попытки упали" }, at);
    at += 16 * 60_000;
    putNotice(db, { key: "p1", chainId: "factory", taskKey: "PLG-8", channel: "digest", text: "ждёт разрешения", holdMinutes: 30 }, at);
    await flush();
    expect(sent.at(-1)![1]).toBe("Сводка сбоев автоматики (агенты продолжают сами, ответ не нужен):\n1) две попытки упали");
    at += 20 * 60_000;
    putNotice(db, { key: "f2", chainId: "factory", taskKey: "PLG-9", channel: "digest", text: "ещё сбой" }, at);
    const count = sent.length;
    expect(await flush()).toBeGreaterThan(at); // the next digest is tomorrow
    expect(sent).toHaveLength(count);
    expect(answered).toBe(false);
  });

  it("86: a finished card's workspace is not archived while an agent of someone else is alive in it", async () => {
    const { make } = board();
    const work = make("Work");
    await writeConfig();
    start();
    await relay!.reconcileNow();
    const executor = fake.created[0]!;
    // Someone else (a coordinator, a manual session) works in the same workspace.
    fake.agents.set("stranger", { id: "stranger", status: "idle", provider: "claude", workspaceId: executor.workspaceId, updatedAt: new Date().toISOString(), archivedAt: null, pendingPermissions: [] });
    await agentSays(executor.agentId, work.id, "Готово.\nПредлагаю следующим: нет");
    domain.updateTask({ taskId: work.id, status: "done", authorName: "You" });
    await turnEnds(executor.agentId);
    await relay!.reconcileNow();
    await relay!.reconcileNow();
    expect(fake.archivedWorkspaces).not.toContain(executor.workspaceId);
    expect(fake.archivedAgents).not.toContain("stranger");
    expect(relay!.state.listEvents({ type: "archive" }).some((e) => e.text.includes("агент не этой карточки"))).toBe(true);
  });

  it("74: relay status without relay.json says the relay is off", async () => {
    board();
    start();
    expect((await runTasksCli(["relay", "status"], store, domain, {})).stdout).toContain("выключена");
    expect((await runTasksCli(["relay", "pause"], store, domain, {})).exitCode).toBe(1);
  });
});

describe("relay: live agents", () => {
  it("reads every page, skips archived and closed, and confirms a run's agent missing from the list", async () => {
    const pages = [
      { entries: [{ agent: { id: "a1", status: "running", updatedAt: "x" } }, { agent: { id: "old", status: "idle", updatedAt: "x", archivedAt: "y" } }], pageInfo: { hasMore: true, nextCursor: "c2" } },
      { entries: [{ agent: { id: "a2", status: "closed", updatedAt: "x" } }], pageInfo: { hasMore: false, nextCursor: null } },
    ];
    const asked: unknown[] = [];
    const paseo = {
      agents: {
        list: async (options: unknown) => {
          asked.push(options);
          return pages[asked.length - 1]!;
        },
        ref: (id: string) => ({ refresh: async () => (id === "a3" ? { agent: { id, status: "idle", updatedAt: "x", pendingPermissions: [{ id: "p" }] } } : null) }),
      },
    };
    const live = await loadLiveAgents(paseo as never);
    expect([...live.keys()]).toEqual(["a1"]);
    expect(asked).toEqual([{ page: { limit: 200 } }, { page: { limit: 200, cursor: "c2" } }]);
    await confirmRunAgents(paseo as never, live, ["a1", "a3", "gone"]);
    expect([...live.keys()]).toEqual(["a1", "a3"]);
    expect(live.get("a3")!.pendingPermissionIds).toEqual(["p"]);
  });

});

describe("relay: watching the domain", () => {
  it("returns results and errors of the original unchanged and queues a reconcile", async () => {
    const calls: string[] = [];
    const domain = {
      updateTask: (input: { taskId: string }) => ({ ok: true, id: input.taskId }),
      createComment: async () => {
        throw new Error("boom");
      },
      boardMove: () => {
        throw new Error("sync boom");
      },
      listTasks: () => "untouched",
    };
    const unwatch = watchDomain(domain as never, () => calls.push("change"));
    expect(domain.updateTask({ taskId: "x" })).toEqual({ ok: true, id: "x" });
    await expect(domain.createComment()).rejects.toThrow("boom");
    expect(() => domain.boardMove()).toThrow("sync boom");
    expect(domain.listTasks()).toBe("untouched");
    await Promise.resolve();
    expect(calls).toHaveLength(3);
    unwatch();
    domain.updateTask({ taskId: "y" });
    expect(calls).toHaveLength(3);
  });
});
