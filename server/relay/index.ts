// Relay entry point (design/README.md §19, §21). Connected from index.server.ts
// with one import, one start call and one stop call; nothing else upstream changes.
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { TasksApiStore, TasksDomain } from "../domain";
import { act, cleanReviewCopy, headOfRun, runFile } from "./act";
import { isOwnerComment, ownerAnswers } from "./decide";
import { flushOutbox, NOTIFY_QUEUED } from "./outbox";
import { readRelayConfig, labelName, type RelayConfig } from "./config";
import { resolveBoard } from "./board";
import { registerActiveRelay, relayStatus, setRelayPaused, type PassSummary } from "./control";
import { relaySetPausedRpc, relayStatusRpc } from "../../shared/relay-contract";
import { decide } from "./decide";
import { adoptOrphanRuns, buildSnapshot, chainProjects, confirmRunAgents, loadLiveAgents } from "./snapshot";
import { createRelayState, type RelayState, type TurnOutcome } from "./state";

type PaseoApi = PluginHandlerContext["paseo"];

export interface RelayDeps {
  store: TasksApiStore;
  domain: TasksDomain;
  getPaseo: () => PaseoApi | null;
  ensurePaseo?: () => Promise<void>;
  intervalMs?: number;
  debounceMs?: number;
  now?: () => number;
  runCommand?: (command: string, args: string[]) => Promise<void>;
  log?: (message: string) => void;
}

export interface RelayHandle {
  state: RelayState;
  // Debounced: a burst of edits becomes one reconcile.
  schedule(delayMs?: number): void;
  // Runs one reconcile now (after any running one) and resolves when it is done.
  reconcileNow(): Promise<void>;
  stop(): void;
}

// Task changes from the UI, CLI and MCP all go through these domain methods.
export const WATCHED_DOMAIN_METHODS = [
  "updateTask",
  "boardMove",
  "createTask",
  "createComment",
  "moveTaskToProject",
  "answerWaiting",
  "deleteTask",
  "delegate",
  "taskThreadsAttach",
  "taskThreadsDetach",
] as const;

// Calls the original, returns its result (or throws its error) unchanged, and only queues a reconcile.
export function watchDomain(domain: TasksDomain, onChange: () => void): () => void {
  const target = domain as unknown as Record<string, unknown>;
  const originals = new Map<string, unknown>();
  for (const name of WATCHED_DOMAIN_METHODS) {
    const original = target[name];
    if (typeof original !== "function") continue;
    originals.set(name, original);
    target[name] = function watched(this: unknown, ...args: unknown[]) {
      let result: unknown;
      try {
        result = (original as (...a: unknown[]) => unknown).apply(this ?? domain, args);
      } catch (error) {
        onChange();
        throw error;
      }
      if (result && typeof (result as Promise<unknown>).then === "function") {
        (result as Promise<unknown>).then(onChange, onChange);
      } else {
        onChange();
      }
      return result;
    };
  }
  return () => {
    for (const [name, original] of originals) target[name] = original;
  };
}

// The turn-end event can come without the final text (seen live: the handoff's
// «Первой:» line was missing). Read the tail of the agent timeline instead.
async function fetchLastAssistantText(paseo: PaseoApi, agentId: string): Promise<string | null> {
  try {
    const timeline = (paseo.agents.ref(agentId) as unknown as { timeline?: { refetch?: (o: object) => Promise<{ entries?: { item?: unknown }[] }> } }).timeline;
    if (!timeline?.refetch) return null;
    const page = await timeline.refetch({ direction: "tail", limit: 40, projection: "projected" });
    return lastAssistantText((page.entries ?? []).map((e) => e.item));
  } catch {
    return null;
  }
}

function lastAssistantText(timeline: readonly unknown[]): string | null {
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const item = timeline[i] as { type?: string; text?: string };
    if (item?.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) return item.text.trim();
  }
  return null;
}

export function startRelay(server: Pick<PluginServerContext, "on"> & Partial<Pick<PluginServerContext, "handle">>, deps: RelayDeps): RelayHandle {
  const state = createRelayState(deps.store.db);
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((message: string) => console.info(`Tasks relay: ${message}`));
  const debounceMs = deps.debounceMs ?? 3_000;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> = Promise.resolve();
  let lastConfigError: string | null = null;
  let followUps = 0;
  const summaries = new Map<string, PassSummary>();

  // notifyCommand: "queued" for exit code 3 (paseo-telegram: no confirmation yet, goes out by itself).
  const sendNotice = async (config: RelayConfig, taskKey: string, text: string): Promise<"sent" | "queued"> => {
    if (!config.notifyCommand) throw new Error("нет notifyCommand");
    const [command, ...args] = config.notifyCommand.map((part) => part.replaceAll("{taskKey}", taskKey).replaceAll("{message}", text));
    try {
      if (deps.runCommand) await deps.runCommand(command!, args);
      else await runFile(command!, args);
      return "sent";
    } catch (error) {
      if ((error as { exitCode?: number | null }).exitCode === NOTIFY_QUEUED) return "queued";
      throw error;
    }
  };
  let wakeAt: number | null = null;

  const reconcile = async (): Promise<boolean> => {
    if (stopped) return false;
    wakeAt = null;
    const loaded = readRelayConfig(deps.store.dataDir);
    if (loaded.status === "missing") return false;
    if (loaded.status === "invalid") {
      if (loaded.error !== lastConfigError) console.error(`Tasks relay: relay.json ignored, relay paused — ${loaded.error}`);
      lastConfigError = loaded.error;
      return false;
    }
    lastConfigError = null;
    const config = loaded.config;
    let paseo = deps.getPaseo();
    if (!paseo && deps.ensurePaseo) {
      await deps.ensurePaseo().catch(() => {});
      paseo = deps.getPaseo();
    }
    if (!paseo) return false;
    adoptOrphanRuns(deps.store, state);
    // Reviewer copies left by runs that ended without the usual archive (launch error, restart).
    for (const run of state.listLeftoverReviewCopies()) {
      if (run.workspaceId) await paseo.workspaces.archive(run.workspaceId).catch(() => null);
      await cleanReviewCopy(state, run);
    }
    for (const run of state.listOpenRuns()) {
      if (run.agentId && run.lastTurn === "completed" && !run.lastMessage) {
        const text = await fetchLastAssistantText(paseo, run.agentId);
        if (text) state.setLastMessage(run.agentId, text);
      }
    }
    const live = await loadLiveAgents(paseo);
    await confirmRunAgents(paseo, live, state.listOpenRuns().map((r) => r.agentId).filter((id): id is string => Boolean(id)));
    let changed = false;
    for (const listed of config.chains) {
      if (!listed.enabled) continue;
      const { chain, unlinked } = resolveBoard(deps.store, listed);
      for (const project of unlinked) askToLink(config, chain.id, project);
      const at = now();
      for (const project of chainProjects(deps.store, chain)) {
        if (project.autoStartPresetId && state.once(`autostart-warning:${chain.id}:${project.id}:${project.autoStartPresetId}`)) {
          log(`[${chain.id}] у проекта ${project.prefix} включён автозапуск по Todo — в проектах цепочки его нужно выключить (его запуски считаются работающими).`);
        }
      }
      const snapshot = await buildSnapshot({ store: deps.store, state, config, chain, live, now: at, gitHead: (run) => headOfRun(paseo!, run) });
      const actions = decide(snapshot);
      const summary = actions.find((a): a is Extract<typeof a, { kind: "summary" }> => a.kind === "summary");
      if (summary) summaries.set(chain.id, { ...summary, at: new Date(at).toISOString() });
      await act(actions, { store: deps.store, domain: deps.domain, paseo, state, config, chain, snapshot, now: at, runCommand: deps.runCommand, log: (m) => log(`[${chain.id}] ${m}`) });
      if (chain.mode === "live") {
        const nextFlush = await flushOutbox({
          db: deps.store.db,
          chainId: chain.id,
          now: now(),
          send: (taskKey, text) => sendNotice(config, taskKey, text),
          ownerAnsweredSince: (taskKey, since) => {
            const task = deps.store.tasks.getTaskByKey(taskKey);
            if (task && deps.store.tasks.listComments(task.id).some((c) => c.createdAt > since && isOwnerComment({ ...c, threadId: c.threadId ?? null }))) return true;
            // A batched answer («KEY: да») lands in the task of the batch's first key.
            const view = snapshot.tasks.find((t) => t.key.toUpperCase() === taskKey.toUpperCase());
            return Boolean(view && ownerAnswers(snapshot.tasks, view, since).length > 0);
          },
          event: (text, taskKey, type) => {
            const task = taskKey ? deps.store.tasks.getTaskByKey(taskKey) : undefined;
            state.addEvent({ chainId: chain.id, taskId: task?.id ?? null, taskKey, type, text });
            log(`[${chain.id}] ${text}`);
          },
        });
        if (nextFlush !== null) wakeAt = wakeAt === null ? nextFlush : Math.min(wakeAt, nextFlush);
      }
      if (chain.mode === "live" && actions.some((a) => a.kind !== "journal" && a.kind !== "notify" && a.kind !== "send" && a.kind !== "comment" && a.kind !== "archiveCard" && a.kind !== "summary")) changed = true;
    }
    return changed;
  };

  // A board project without a Paseo project cannot run agents: one event and one owner task.
  const askToLink = (config: RelayConfig, chainId: string, project: { id: string; prefix: string; name: string }) => {
    if (!state.once(`unlinked:${project.id}`)) return;
    const owner = labelName(config, "owner");
    let label = deps.store.tasks.listLabels(project.id).find((l) => l.name === owner);
    if (!label) label = deps.store.tasks.createLabel({ projectId: project.id, name: owner, color: "gray" });
    const created = deps.domain.createTask({
      projectId: project.id,
      title: `Привязать проект ${project.prefix} к Paseo-проекту`,
      description: `Проект доски ${project.prefix} («${project.name}») не привязан к проекту Paseo, поэтому эстафета не может запускать в нём агентов. Привяжите его: Manage → Projects или \`paseo-tasks project update ${project.prefix} --link-project <prj_…>\`. До привязки его задачи эстафета не берёт.`,
      status: "todo",
      labelIds: [label.id],
    });
    const key = created.ok ? created.task.key : null;
    const text = `${project.prefix}: проект не привязан к Paseo — эстафета его не берёт; задача владельцу ${key ?? "(не создана)"}.`;
    state.addEvent({ chainId, taskId: created.ok ? created.task.id : null, taskKey: key, type: "note", text });
    log(`[${chainId}] ${text}`);
  };

  const runOnce = (): Promise<void> => {
    running = running
      .then(reconcile)
      .then((changed) => {
        // Facts changed (a run closed, a launch, a status): look again soon, a bounded number of times.
        if (wakeAt !== null && !stopped) {
          const delay = Math.max(1_000, wakeAt - now());
          if (!timer) timer = setTimeout(() => {
            timer = null;
            void runOnce();
          }, delay);
        }
        if (changed && followUps < 5) {
          followUps += 1;
          schedule();
        } else if (!changed) {
          followUps = 0;
        }
      })
      .catch((error) => console.error("Tasks relay: reconcile failed:", error));
    return running;
  };

  function schedule(delayMs = debounceMs) {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void runOnce();
    }, delayMs);
  }

  const unwatch = watchDomain(deps.domain, () => schedule());
  const unsubscribe = [
    server.on("agent.turn_ended", ({ agent, outcome, timeline }) => {
      const error = outcome.kind === "failed" ? outcome.error.message : null;
      state.recordTurnEnded(agent.id, outcome.kind as TurnOutcome, error, lastAssistantText(timeline ?? []));
      schedule();
    }),
    server.on("agent.turn_started", () => schedule()),
    server.on("agent.permission_requested", () => schedule()),
    server.on("agent.permission_resolved", () => schedule()),
    server.on("agent.closed", () => schedule()),
    server.on("agent.archived", () => schedule()),
    server.on("agent.created", () => schedule()),
  ];
  // Board button (fork, FORK.md): status and pause go through the same code as the CLI.
  server.handle?.(relayStatusRpc, () => relayStatus(deps.store));
  server.handle?.(relaySetPausedRpc, ({ paused }) => setRelayPaused(deps.store, paused, "владелец, кнопка"));
  registerActiveRelay({ state, summaries, schedule: (delay) => schedule(delay) });
  const interval = setInterval(() => schedule(0), deps.intervalMs ?? 15 * 60_000);
  schedule(5_000);

  return {
    state,
    schedule,
    reconcileNow: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      return runOnce();
    },
    stop() {
      stopped = true;
      registerActiveRelay(null);
      if (timer) clearTimeout(timer);
      clearInterval(interval);
      unwatch();
      for (const off of unsubscribe) {
        if (typeof off === "function") off();
      }
    },
  };
}
