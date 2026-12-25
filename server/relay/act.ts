// Carries out the decider's actions (design/README.md §9, §10, §14, §17).
// In dry-run every action that would change something becomes a journal line.
import { execFile } from "node:child_process";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { TASK_CARD_KIND } from "../../shared/constants";
import { buildSeedPrompt, type TasksApiStore, type TasksDomain } from "../domain";
import type { Preset, Task } from "../types";
import { labelName, type ChainConfig, type LabelKey, type RelayConfig } from "./config";
import type { Action, ChainSnapshot } from "./model";
import { executorInstructions, handoffInstructions, reviewerInstructions } from "./prompts";
import { RELAY_ACTOR, type EventType, type RelayState } from "./state";
import { buildQueue } from "./decide";
import { dayKey } from "./time";

type PaseoApi = PluginHandlerContext["paseo"];

export const RELAY_AUTHOR = "Эстафета";
const LOCAL_WORKSPACE_KINDS = new Set(["directory", "local_checkout"]);
const CLAUDE_MODE_IDS: Record<Preset["permissionMode"], string> = { full: "bypassPermissions", auto: "auto", "accept-edits": "acceptEdits" };

export interface ActContext {
  store: TasksApiStore;
  domain: TasksDomain;
  paseo: PaseoApi;
  state: RelayState;
  config: RelayConfig;
  chain: ChainConfig;
  snapshot: ChainSnapshot;
  now: number;
  runCommand?: (command: string, args: string[]) => Promise<void>;
  log?: (message: string) => void;
}

export function runFile(command: string, args: string[], timeoutMs = 70_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}${stderr ? `: ${String(stderr).trim()}` : ""}`));
      else resolve(String(stdout));
    });
  });
}

export async function workspaceDirectory(paseo: PaseoApi, workspaceId: string): Promise<{ directory: string | null; kind: string | null; archived: boolean } | null> {
  try {
    const ws = (await paseo.workspaces.ref(workspaceId).refresh()) as
      | { workspaceDirectory?: string; projectRootPath?: string; workspaceKind?: string; archivingAt?: string | null; status?: string }
      | null;
    if (!ws) return null;
    return {
      directory: ws.workspaceDirectory ?? ws.projectRootPath ?? null,
      kind: ws.workspaceKind ?? null,
      archived: Boolean(ws.archivingAt) || ws.status === "archived",
    };
  } catch {
    return null;
  }
}

export async function gitHeadOf(paseo: PaseoApi, workspaceId: string): Promise<string | null> {
  const ws = await workspaceDirectory(paseo, workspaceId);
  if (!ws?.directory) return null;
  try {
    return (await runFile("git", ["-C", ws.directory, "rev-parse", "HEAD"], 15_000)).trim() || null;
  } catch {
    return null;
  }
}

async function modeIdFor(paseo: PaseoApi, preset: Preset): Promise<string | undefined> {
  const provider = preset.providerId.toLowerCase();
  if (provider === "claude") return CLAUDE_MODE_IDS[preset.permissionMode];
  if (provider === "codex") return preset.permissionMode === "full" ? "full-access" : "auto";
  if (provider === "command-code" && preset.permissionMode === "full") return "bypass";
  const providers = paseo.providers as unknown as { listModes?: (p: string) => Promise<{ modes?: { id: string; isUnattended?: boolean | null }[] | null }> };
  const modes = typeof providers.listModes === "function" ? ((await providers.listModes(preset.providerId).catch(() => ({ modes: [] }))).modes ?? []) : [];
  if (preset.permissionMode === "full") return modes.find((m) => m.isUnattended)?.id;
  const wanted = CLAUDE_MODE_IDS[preset.permissionMode];
  return modes.some((m) => m.id === wanted) ? wanted : undefined;
}

// Starts an agent for a task inside an existing workspace (rework, reviewer):
// the same branch, which a second worktree could not check out. Mirrors
// domain.delegate without changing that upstream file. Null when the
// workspace is gone, so the caller can fall back to delegate.
export async function startInWorkspace(
  paseo: PaseoApi,
  store: TasksApiStore,
  task: Task,
  preset: Preset,
  workspaceId: string,
  extraInstructions: string,
): Promise<{ threadId: string; workspaceId: string } | null> {
  const ws = await workspaceDirectory(paseo, workspaceId);
  if (!ws || ws.archived) return null;
  const project = store.tasks.getProject(task.projectId);
  if (!project) throw new Error(`Project not found: ${task.projectId}`);
  const raw = `${task.key} · ${task.title}`;
  const title = raw.length > 120 ? `${raw.slice(0, 119)}…` : raw;
  const prompt = buildSeedPrompt({
    task,
    project,
    subtasks: store.tasks.listSubtasks(task.id),
    attachments: [...store.tasks.listAttachmentsForTask(task.id), ...store.tasks.listAttachmentsForTaskComments(task.id)],
    recentComments: store.tasks.listComments(task.id).slice(-5),
    threads: store.tasks.listTaskThreads(task.id),
    presetInstructions: preset.instructions,
    extraInstructions,
  });
  const modeId = await modeIdFor(paseo, preset);
  const providerSpec = preset.modelId.startsWith(`${preset.providerId}/`) ? preset.modelId : `${preset.providerId}/${preset.modelId}`;
  const startedAt = new Date().toISOString();
  const agent = await paseo.workspaces.ref(workspaceId).agents.create({
    title,
    prompt,
    labels: { taskKey: task.key, taskId: task.id, taskPreset: preset.name },
    env: { PASEO_TASK_KEY: task.key, PASEO_TASK_ID: task.id, BB_TASK_KEY: task.key },
    config: {
      provider: providerSpec,
      ...(preset.reasoningLevel && preset.reasoningLevel !== "default" ? { thinkingOptionId: preset.reasoningLevel } : {}),
      ...(modeId ? { modeId } : {}),
      ...(preset.serviceTier === "fast" ? { featureValues: { fast_mode: true } } : {}),
    },
  });
  store.transaction(() => {
    const thread = store.tasks.upsertTaskThread({ taskId: task.id, threadId: agent.id, workspaceId, presetName: preset.name, title, liveStatus: "working" });
    store.tasks.setTaskThreadTurnStartedAt(thread.id, startedAt);
    if (task.status === "backlog" || task.status === "todo") {
      store.tasks.updateTask(task.id, { status: "in_progress" });
      store.tasks.createComment({ taskId: task.id, kind: "system", authorName: "Tasks", presetName: preset.name, threadId: agent.id, body: `Status changed to In Progress · dispatched to ${preset.name}` });
    }
    store.tasks.createComment({ taskId: task.id, kind: "system", authorName: "Tasks", presetName: preset.name, threadId: agent.id, body: `Dispatched to ${preset.name} · ${RELAY_AUTHOR}: прежнее рабочее место` });
  });
  try {
    await agent.timeline.append({ type: "plugin", id: `task-card-${task.id}`, kind: TASK_CARD_KIND, version: 1, data: { taskKey: task.key, fallbackTitle: task.title, valid: true, phase: "complete" } });
  } catch {}
  return { threadId: agent.id, workspaceId };
}

function describe(action: Action, snapshot: ChainSnapshot): string {
  const key = (id: string) => snapshot.tasks.find((t) => t.id === id)?.key ?? id;
  switch (action.kind) {
    case "launchExecutor":
      return `запустить исполнителя «${action.presetName}» на ${key(action.taskId)} (${action.reason}${action.urgent ? ", срочно" : ""})`;
    case "launchReviewer":
      return `запустить проверяющего «${action.presetName}» на ${key(action.taskId)} (круг ${action.round})`;
    case "launchHandoff":
      return `запустить передающего «${action.presetName}»`;
    case "send":
      return `написать агенту ${action.agentId}: ${action.text.slice(0, 80)}`;
    case "notify":
      return `уведомить владельца (${action.taskKey}): ${action.message}`;
    case "comment":
      return `комментарий в ${key(action.taskId)}: ${action.body.slice(0, 80)}`;
    case "setStatus":
      return `${key(action.taskId)}: ${[action.status && `статус ${action.status}`, action.addLabels?.length && `+${action.addLabels.join(",")}`, action.removeLabels?.length && `−${action.removeLabels.join(",")}`].filter(Boolean).join(" ")}`;
    case "putResume":
      return `${key(action.resume.taskId)}: продолжение (${action.resume.reason})`;
    case "ownerAcceptance":
      return `${key(action.taskId)}: на приёмку владельцу (${action.reason})`;
    case "archiveAgent":
      return `архивировать агента ${action.agentId}`;
    case "closeRun":
      return `закрыть запуск ${action.runId} (${action.outcome})`;
    case "chainState":
      return `состояние цепочки ${JSON.stringify(action.patch)}`;
    case "journal":
      return action.text;
  }
}

export interface EventMeta {
  type?: EventType;
  taskId?: string | null;
  actor?: string | null;
}

export type Journal = (text: string, key?: string, meta?: EventMeta) => void;

// Feed type and task of an action the code carried out (§19c). Journal lines carry their own.
function eventOf(action: Action, state: RelayState): { type: EventType; taskId: string | null } | null {
  switch (action.kind) {
    case "closeRun": {
      const run = state.getRun(action.runId);
      const verdict = run?.role === "reviewer" && ["accepted", "returned", "owner"].includes(action.outcome);
      return { type: verdict ? "verdict" : "run", taskId: run?.taskId ?? null };
    }
    case "setStatus":
      return { type: "status", taskId: action.taskId };
    case "comment":
      return { type: "comment", taskId: action.taskId };
    case "ownerAcceptance":
      return { type: "owner", taskId: action.taskId };
    case "notify":
      return { type: "notify", taskId: null };
    case "send":
      return { type: "send", taskId: action.nudgeTaskId ?? (action.nudgeRunId ? state.getRun(action.nudgeRunId)?.taskId ?? null : null) };
    case "archiveAgent":
      return { type: "archive", taskId: state.getRun(action.runId)?.taskId ?? null };
    case "launchExecutor":
    case "launchReviewer":
      return { type: "launch", taskId: action.taskId };
    case "launchHandoff":
      return { type: "launch", taskId: null };
    default:
      return null;
  }
}

function eventText(action: Action, snapshot: ChainSnapshot, state: RelayState): string {
  if (action.kind === "closeRun") {
    const run = state.getRun(action.runId);
    const role = run?.role === "reviewer" ? "проверяющий" : run?.role === "handoff" ? "передающий" : "исполнитель";
    const key = run ? snapshot.tasks.find((t) => t.id === run.taskId)?.key ?? run.taskId : action.runId;
    return `${key}: ${role} — ${action.outcome}${action.detail ? ` (${action.detail})` : ""}${action.suggestion ? `, предлагает ${action.suggestion}` : ""}`;
  }
  return describe(action, snapshot);
}

export async function act(actions: readonly Action[], ctx: ActContext): Promise<void> {
  const { store, state, chain, snapshot } = ctx;
  const tz = chain.workHours?.timezone ?? "UTC";
  const today = dayKey(ctx.now, tz);
  const home = snapshot.home;
  const log = ctx.log ?? ((message: string) => console.info(`Tasks relay [${chain.id}]: ${message}`));
  const keyOf = (taskId: string | null | undefined) =>
    taskId ? snapshot.tasks.find((t) => t.id === taskId)?.key ?? store.tasks.getTask(taskId)?.key ?? null : null;
  const record = (type: EventType, text: string, taskId: string | null | undefined, actor?: string | null, taskKey?: string | null) =>
    state.addEvent({ chainId: chain.id, taskId: taskId ?? null, taskKey: taskKey ?? keyOf(taskId), type, text, actor: actor ?? RELAY_ACTOR, dryRun: snapshot.dryRun });

  // A journal line is an event; until the feed screen exists it is also a system comment in the home task.
  const writeJournal = (text: string, meta: EventMeta = {}) => {
    log(text);
    record(meta.type ?? "note", text, meta.taskId, meta.actor);
    if (!home) return;
    const body = snapshot.dryRun ? `[dry-run] ${text}` : text;
    store.tasks.createComment({ taskId: home.id, kind: "system", authorName: RELAY_AUTHOR, presetName: null, threadId: null, body });
    state.updateChainState(chain.id, { lastJournal: body });
  };
  const journalOnce: Journal = (text, key, meta) => {
    if (key && !state.once(key)) return;
    writeJournal(text, meta);
  };

  for (const action of actions) {
    try {
      if (action.kind === "journal") {
        journalOnce(action.text, action.onceKey, { type: action.event, taskId: action.taskId, actor: action.actor });
        continue;
      }
      if (snapshot.dryRun) {
        // Bookkeeping that only mirrors facts is kept; everything else is only described.
        if (action.kind === "closeRun" || action.kind === "chainState") {
          if (action.kind === "closeRun") {
            state.closeRun(action.runId, action.outcome, action);
            const event = eventOf(action, state)!;
            record(event.type, eventText(action, snapshot, state), event.taskId);
          } else state.updateChainState(chain.id, action.patch);
          continue;
        }
        const text = `было бы: ${describe(action, snapshot)}`;
        const event = eventOf(action, state);
        journalOnce(text, `dry:${chain.id}:${today}:${text}`, { type: event?.type ?? "note", taskId: event?.taskId });
        continue;
      }
      const done = await perform(action, ctx, journalOnce);
      // Launches write their own event (with the preset actually used); the rest is recorded here.
      const event = done === false || action.kind.startsWith("launch") ? null : eventOf(action, state);
      if (event) record(event.type, eventText(action, snapshot, state), event.taskId, null, action.kind === "notify" ? action.taskKey : undefined);
    } catch (error) {
      const event = eventOf(action, state);
      journalOnce(`Ошибка: ${describe(action, snapshot)} — ${(error as Error).message}`, `error:${chain.id}:${today}:${action.kind}:${(error as Error).message}`, {
        type: "error",
        taskId: event?.taskId,
      });
    }
  }
}

// Returns false when the action turned out to be a no-op (already done once, task gone).
async function perform(action: Exclude<Action, { kind: "journal" }>, ctx: ActContext, journal: Journal): Promise<boolean | void> {
  const { store, domain, paseo, state, config, chain, snapshot } = ctx;
  const task = (id: string) => store.tasks.getTask(id);
  const presetByName = (name: string) => store.tasks.listPresets().find((p) => p.name === name);
  const today = dayKey(ctx.now, chain.workHours?.timezone ?? "UTC");

  switch (action.kind) {
    case "closeRun":
      state.closeRun(action.runId, action.outcome, action);
      return;
    case "chainState":
      state.updateChainState(chain.id, action.patch);
      return;
    case "putResume":
      state.putResume(action.resume);
      return;
    case "comment":
      if (action.onceKey && !state.once(action.onceKey)) return false;
      store.tasks.createComment({ taskId: action.taskId, kind: "system", authorName: RELAY_AUTHOR, presetName: null, threadId: null, body: action.body });
      return;
    case "send": {
      if (!state.once(action.onceKey)) return false;
      await paseo.agents.ref(action.agentId).send(action.text);
      if (action.nudgeTaskId) store.tasks.setTaskNudgedAt(action.nudgeTaskId, new Date(ctx.now).toISOString());
      if (action.nudgeRunId) state.setNudgeTurns(action.nudgeRunId, action.nudgeTurns ?? 0);
      return;
    }
    case "notify": {
      if (!state.once(action.onceKey)) return false;
      if (!config.notifyCommand) {
        journal(`Уведомление (нет notifyCommand): ${action.message}`, undefined, { type: "notify" });
        return false;
      }
      const [command, ...args] = config.notifyCommand.map((part) => part.replaceAll("{taskKey}", action.taskKey).replaceAll("{message}", action.message));
      try {
        if (ctx.runCommand) await ctx.runCommand(command!, args);
        else await runFile(command!, args);
      } catch (error) {
        journal(`Уведомление не ушло (${action.taskKey}): ${(error as Error).message}`, `notify-failed:${chain.id}:${today}:${action.taskKey}`, { type: "error" });
        return false;
      }
      return;
    }
    case "setStatus": {
      const current = task(action.taskId);
      if (!current) return false;
      const labels = ensureLabels(store, current.projectId, config, [...(action.addLabels ?? []), ...(action.removeLabels ?? [])]);
      const ids = new Set(store.tasks.listTaskLabels(current.id).map((l) => l.labelId));
      for (const key of action.addLabels ?? []) ids.add(labels.get(key)!);
      for (const key of action.removeLabels ?? []) ids.delete(labels.get(key)!);
      const result = domain.updateTask({
        taskId: current.id,
        ...(action.status && action.status !== current.status ? { status: action.status } : {}),
        labelIds: [...ids],
        authorName: RELAY_AUTHOR,
      });
      if (result && typeof result === "object" && "ok" in result && result.ok === false) {
        throw new Error(String((result as { error?: { message?: string } }).error?.message ?? "update failed"));
      }
      return;
    }
    case "ownerAcceptance": {
      const current = task(action.taskId);
      if (!current) return false;
      const run = state.insertRun({ chainId: chain.id, role: "reviewer", taskId: current.id, reason: "owner" });
      state.closeRun(run.id, "owner", { detail: action.reason });
      await perform({ kind: "setStatus", taskId: current.id, addLabels: ["approve"] }, ctx, journal);
      store.tasks.createComment({ taskId: current.id, kind: "system", authorName: RELAY_AUTHOR, presetName: null, threadId: null, body: `Эстафета: на приёмку владельцу — ${action.reason}. Ответьте «да» или снимите метку ${labelName(config, "approve")}, чтобы принять; другой комментарий вернёт задачу на доработку.` });
      await perform({ kind: "notify", taskKey: current.key, message: `${chain.id}: ${current.key} ждёт вашей приёмки (${action.reason}).`, onceKey: `notify:owner:${run.id}` }, ctx, journal);
      return;
    }
    case "launchExecutor": {
      const current = task(action.taskId);
      const preset = presetByName(action.presetName);
      if (!current) return;
      if (!preset) throw new Error(`заготовка «${action.presetName}» не найдена`);
      const run = state.insertRun({ chainId: chain.id, role: "executor", taskId: current.id, presetName: preset.name, provider: preset.providerId, attempt: action.attempt, reason: action.reason });
      const resume = action.resume ?? null;
      let started: { threadId: string; workspaceId: string | null } | null = null;
      const extra = (sameWorkspace: boolean) =>
        executorInstructions({
          chain: chain.id,
          key: current.key,
          skill: config.skills.executor,
          retryError: action.retryError ?? null,
          resume: resume ? { reason: resume.reason, reportCommentId: resume.reportCommentId, note: resume.note, sameWorkspace } : null,
        });
      try {
        if (resume?.workspaceId) started = await startInWorkspace(paseo, store, current, preset, resume.workspaceId, extra(true));
        if (!started) started = await domain.delegate({ taskId: current.id, presetId: preset.id, extraInstructions: extra(false) }, paseo);
      } catch (error) {
        state.closeRun(run.id, "failed", { detail: `запуск не удался: ${(error as Error).message}` });
        throw error;
      }
      if (resume) state.takeResume(current.id);
      const used = startedPreset(store, current.id, started.threadId) ?? preset;
      state.setRunAgent(run.id, { agentId: started.threadId, workspaceId: started.workspaceId, provider: used.providerId, presetName: used.name });
      journal(`Запущен «${used.name}» (${used.providerId}) на ${current.key}${action.reason === "retry" ? " (повтор)" : action.reason === "resume" ? " (продолжение)" : ""}${action.urgent ? ", срочно" : ""}${whyText(action.why, used, preset)}.`, undefined, { type: "launch", taskId: current.id });
      return;
    }
    case "launchReviewer": {
      const current = task(action.taskId);
      const preset = presetByName(action.presetName);
      if (!current) return;
      if (!preset) throw new Error(`заготовка «${action.presetName}» не найдена`);
      const ws = action.executorWorkspaceId ? await workspaceDirectory(paseo, action.executorWorkspaceId) : null;
      const headBefore = action.executorWorkspaceId && ws?.directory ? await gitHeadOf(paseo, action.executorWorkspaceId) : null;
      const run = state.insertRun({ chainId: chain.id, role: "reviewer", taskId: current.id, presetName: preset.name, provider: preset.providerId, attempt: action.attempt, headBefore });
      const extra = reviewerInstructions({
        chain: chain.id,
        key: current.key,
        skill: config.skills.reviewer,
        round: action.round,
        maxRounds: chain.limits.maxReworks + 1,
        reportCommentId: action.reportCommentId,
        workspaceDirectory: ws?.directory ?? null,
      });
      let started: { threadId: string; workspaceId: string | null } | null = null;
      try {
        if (action.executorWorkspaceId && ws && !ws.archived) started = await startInWorkspace(paseo, store, current, preset, action.executorWorkspaceId, extra);
        if (!started) started = await domain.delegate({ taskId: current.id, presetId: preset.id, extraInstructions: extra }, paseo);
      } catch (error) {
        state.closeRun(run.id, "failed", { detail: `запуск не удался: ${(error as Error).message}` });
        throw error;
      }
      const used = startedPreset(store, current.id, started.threadId) ?? preset;
      state.setRunAgent(run.id, { agentId: started.threadId, workspaceId: started.workspaceId, provider: used.providerId, presetName: used.name });
      journal(`Проверка ${current.key}: запущен «${used.name}» (${used.providerId}, круг ${action.round})${whyText(action.why, used, preset)}.`, undefined, { type: "launch", taskId: current.id });
      return;
    }
    case "launchHandoff": {
      const home = snapshot.home;
      if (!home) return;
      const preset = presetByName(action.presetName);
      if (!preset) throw new Error(`заготовка «${action.presetName}» не найдена`);
      const run = state.insertRun({ chainId: chain.id, role: "handoff", taskId: home.id, presetName: preset.name, provider: preset.providerId, attempt: action.attempt });
      if (action.retryOfRunId) state.moveHandedOff(action.retryOfRunId, run.id);
      else state.markHandedOff(action.reportRunIds, run.id);
      if (action.planMtime !== null) state.updateChainState(chain.id, { planMtimeSeen: action.planMtime });
      const reports = state.listHandedTo(run.id).map((r) => {
        const t = store.tasks.getTask(r.taskId);
        const body = r.reportCommentId ? store.tasks.getComment(r.reportCommentId)?.body : null;
        return { key: t?.key ?? r.taskId, outcome: r.outcome ?? "?", body: body ?? r.detail ?? "(отчёта нет)" };
      });
      const extra = handoffInstructions({
        chain: chain.id,
        skill: config.skills.handoff,
        planFile: chain.planFile,
        projects: chain.projects,
        limits: `Запусков сегодня: ${snapshot.runsToday.length + 1} из ${chain.limits.launchesPerDay}; исполнителей одновременно: ${chain.concurrency}; на доске не больше ${config.maxAgents}.`,
        board: snapshot.tasks
          .filter((t) => t.id !== home.id && t.status !== "done" && t.status !== "canceled")
          .map((t) => `${t.key} · ${t.status} · ${t.priority} · ${t.labels.join(",") || "—"} · ${t.title}`),
        reports,
        queue: buildQueue(snapshot).map((item) => `${item.task.key} (${item.kind === "reviewer" ? "проверка" : `группа ${item.group}`})`),
        journal: home.comments.filter((c) => c.authorName === RELAY_AUTHOR).slice(-5).map((c) => c.body.split("\n")[0]!),
        refill: action.refill ?? null,
      });
      let started: { threadId: string; workspaceId: string | null };
      const homeStatus = store.tasks.getTask(home.id)?.status;
      try {
        started = await domain.delegate({ taskId: home.id, presetId: preset.id, extraInstructions: extra }, paseo);
      } catch (error) {
        state.closeRun(run.id, "failed", { detail: `запуск не удался: ${(error as Error).message}` });
        throw error;
      } finally {
        // delegate moves Backlog to In Progress; the home task keeps its status (§10).
        if (homeStatus && store.tasks.getTask(home.id)?.status !== homeStatus) store.tasks.updateTask(home.id, { status: homeStatus });
      }
      const used = startedPreset(store, home.id, started.threadId) ?? preset;
      state.setRunAgent(run.id, { agentId: started.threadId, workspaceId: started.workspaceId, provider: used.providerId, presetName: used.name });
      journal(
        `Запущен передающий «${used.name}» (${used.providerId})${reports.length > 0 ? `, отчёты: ${reports.map((r) => r.key).join(", ")}` : ""}${action.refill ? `, пополнить Todo: ${action.refill.todo} из ${action.refill.min}` : ""}${whyText(action.why, used, preset)}.`,
        undefined,
        { type: "launch", taskId: home.id },
      );
      return;
    }
    case "archiveAgent": {
      await paseo.agents.ref(action.agentId).archive();
      if (!action.archiveOwnWorkspace || !action.workspaceId) return;
      // Another agent still in it, or a task thread of another task: keep it.
      const othersLive = [...snapshot.live.values()].some((a) => a.workspaceId === action.workspaceId && a.id !== action.agentId);
      if (othersLive) return;
      const ws = await workspaceDirectory(paseo, action.workspaceId);
      if (!ws || ws.archived) return;
      if (!ws.kind || !LOCAL_WORKSPACE_KINDS.has(ws.kind)) {
        journal(`Рабочее место ${action.workspaceId} (${ws.kind ?? "?"}) не архивировано: worktree архивируется после проверки ветки (этап 3).`, `ws-skip:${action.workspaceId}`, { type: "archive" });
        return;
      }
      const result = await paseo.workspaces.archive(action.workspaceId);
      if (result.error) journal(`Рабочее место ${action.workspaceId} не архивировано: ${result.error}`, `ws-error:${action.workspaceId}`, { type: "archive" });
      return;
    }
  }
}

// Why this preset (choosePreset) and, when delegate swapped it by quota, that too.
function whyText(why: string | undefined, used: Preset, asked: Preset): string {
  const parts = [why, used.id !== asked.id ? `вместо «${asked.name}» по квоте` : null].filter(Boolean);
  return parts.length > 0 ? ` — ${parts.join("; ")}` : "";
}

function startedPreset(store: TasksApiStore, taskId: string, threadId: string): Preset | undefined {
  const thread = store.tasks.listTaskThreads(taskId).find((t) => t.threadId === threadId);
  return thread?.presetName ? store.tasks.listPresets().find((p) => p.name === thread.presetName) : undefined;
}

const LABEL_COLOR = "gray";

// Labels are per project upstream: create the relay's labels where they are missing.
export function ensureLabels(store: TasksApiStore, projectId: string, config: RelayConfig, keys: readonly LabelKey[]): Map<LabelKey, string> {
  const existing = store.tasks.listLabels(projectId);
  const out = new Map<LabelKey, string>();
  for (const key of new Set(keys)) {
    const name = labelName(config, key);
    const found = existing.find((l) => l.name.toLowerCase() === name.toLowerCase());
    out.set(key, found ? found.id : store.tasks.createLabel({ projectId, name, color: LABEL_COLOR }).id);
  }
  return out;
}
