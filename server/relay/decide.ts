// Pure decider (design/README.md §7, §13, §14, §20). Every reconcile starts
// from facts; events only wake it up. Nothing here talks to Paseo or SQLite.
import { STATUS_LABELS, TASK_PRIORITIES, type TaskStatus } from "../../shared/constants";
import { choosePreset, type PresetRequest } from "./choose";
import { labelName, type LabelKey } from "./config";
import type { Action, ChainSnapshot, CommentView, TaskView } from "./model";
import { isOwnerYes, ownerAnswerFor, parseBacklogPicks, parseFirstChoice, parseSuggestion, parseVerdict, REPORT_REQUEST, VERDICT_REQUEST } from "./prompts";
import type { EventType, RelayRun, ResumeRow, RunOutcome } from "./state";

export { nextReviewPreset, pickReviewPreset } from "./choose";
import { isLimitRefusal, providerKey, providerLimits, PROVIDER_LIMIT_MINUTES } from "./provider-limit";
import { dayKey, inWorkHours } from "./time";

const WORKING = new Set(["running", "initializing"]);
const MINUTE = 60_000;

export interface QueueItem {
  task: TaskView;
  kind: "executor" | "reviewer";
  group: 1 | 2 | 3 | 4;
  resume: ResumeRow | null;
}

const STATUS_BY_LABEL = new Map<string, TaskStatus>(
  (Object.entries(STATUS_LABELS) as [TaskStatus, string][]).map(([status, label]) => [label, status]),
);

// "Status changed to In Review by agent (id)" → { status, author, at }
export function lastStatusChange(task: TaskView, status?: TaskStatus): { status: TaskStatus; author: string; at: string } | null {
  for (let i = task.comments.length - 1; i >= 0; i -= 1) {
    const comment = task.comments[i]!;
    if (comment.kind !== "system") continue;
    const match = /^Status changed to (.+?)(?: by (.+?))?(?: · .*)?$/.exec(comment.body.split("\n")[0]!);
    if (!match) continue;
    const changed = STATUS_BY_LABEL.get(match[1]!.trim());
    if (!changed) continue;
    if (status && changed !== status) continue;
    return { status: changed, author: match[2] ?? "", at: comment.createdAt };
  }
  return null;
}

// Every status change of the task, oldest first (the system comments).
function statusChanges(task: TaskView): { status: TaskStatus; author: string; at: string }[] {
  const out: { status: TaskStatus; author: string; at: string }[] = [];
  for (const comment of task.comments) {
    if (comment.kind !== "system") continue;
    const one = lastStatusChange({ ...task, comments: [comment] });
    if (one) out.push(one);
  }
  return out;
}

export function inReviewSince(task: TaskView): string {
  return lastStatusChange(task, "in_review")?.at ?? task.createdAt;
}

function ownComments(task: TaskView | null | undefined, run: RelayRun): CommentView[] {
  if (!task || !run.agentId) return [];
  return task.comments.filter((c) => c.kind === "agent" && c.threadId === run.agentId && c.createdAt >= run.startedAt);
}

const priorityRank = (priority: string) => {
  const index = (TASK_PRIORITIES as readonly string[]).indexOf(priority);
  return index < 0 ? TASK_PRIORITIES.length : index;
};

export function decide(s: ChainSnapshot): Action[] {
  const { chain, config, now } = s;
  const actions: Action[] = [];
  const tz = chain.workHours?.timezone ?? "UTC";
  const today = dayKey(now, tz);
  const label = (key: LabelKey) => labelName(config, key);
  const has = (task: TaskView, key: LabelKey) => task.labels.includes(label(key));
  const blockedInTodo = (task: TaskView) => isBlocked(task, has);
  // A Todo task an executor may take: counted for todoMin, fit to be named first.
  const isReadyTodo = (task: TaskView) =>
    task.status === "todo" && !has(task, "question") && !has(task, "owner") && !has(task, "epic") && !blockedInTodo(task);
  const journal = (text: string, onceKey?: string, event?: EventType, taskId?: string, actor?: string) =>
    actions.push({ kind: "journal", text, onceKey, event, taskId, actor });

  if (!chain.enabled) return actions;
  // Pause (button, `paseo-tasks relay pause`, or paused in relay.json): runs at work
  // finish their turn and are read as usual; nothing new starts and no agent is prompted.
  const paused = s.state.paused ?? chain.paused;
  if (!s.home) {
    journal(`Задача-дом ${chain.homeTask} не найдена: цепочка не работает.`, `nohome:${chain.id}:${today}`, "error");
    return actions;
  }
  const home = s.home;

  const tasks = s.tasks.filter((t) => t.id !== home.id);
  const byId = new Map(s.tasks.map((t) => [t.id, t]));
  const byKey = new Map(s.tasks.map((t) => [t.key.toUpperCase(), t]));
  const closed = new Set<string>();
  // Tasks whose check failed in this pass (the run is not in taskRuns yet).
  const failedNow = new Set<string>();
  const touched = new Set<string>();
  const busy = new Set<string>();
  let chainWorking = 0;
  let handoffOpen = false;
  let launchesLeft = chain.limits.launchesPerDay - s.runsToday.length;
  const allRuns = (taskId: string) => {
    const known = s.taskRuns.get(taskId) ?? [];
    const open = s.openRuns.filter((r) => r.taskId === taskId && !known.some((k) => k.id === r.id));
    return [...known, ...open];
  };

  const close = (run: RelayRun, outcome: RunOutcome, extra: { detail?: string; reportCommentId?: string | null; suggestion?: string | null } = {}) => {
    closed.add(run.id);
    touched.add(run.taskId);
    actions.push({ kind: "closeRun", runId: run.id, outcome, ...extra });
  };
  // Owner notifications (rule of 2026-12-26, §19d): "decision" — only what the owner must decide,
  // human text, batched; "digest" — automation trouble, one line in a daily digest. The rest is the feed.
  const decision = (task: TaskView, message: string, onceKey: string) =>
    actions.push({ kind: "notify", channel: "decision", taskKey: task.key, message: `«${task.title}» (${task.key}): ${message}`, onceKey });
  const digest = (taskKey: string, message: string, onceKey: string, holdMinutes?: number) =>
    actions.push({ kind: "notify", channel: "digest", taskKey, message, onceKey, ...(holdMinutes ? { holdMinutes } : {}) });
  const setStatus = (task: TaskView, patch: { status?: TaskStatus; add?: LabelKey[]; remove?: LabelKey[] }) => {
    touched.add(task.id);
    actions.push({ kind: "setStatus", taskId: task.id, status: patch.status, addLabels: patch.add, removeLabels: patch.remove });
  };
  const archive = (run: RelayRun, ownWorkspace: boolean) => {
    if (run.agentId) actions.push({ kind: "archiveAgent", runId: run.id, agentId: run.agentId, workspaceId: run.workspaceId, archiveOwnWorkspace: ownWorkspace });
  };
  const presetFor = (name: string) => s.presets.find((p) => p.name === name) ?? null;
  // Providers that refused with "usage limit" (PLG-36): known before this pass, and with this pass's refusals.
  const recentRuns = [...new Map([...[...s.taskRuns.values()].flat(), ...s.openRuns].map((r) => [r.id, r])).values()];
  const openRefusals = new Set(s.openRuns.filter(isLimitRefusal).map((r) => r.id));
  const limitsBefore = providerLimits(recentRuns.filter((r) => !openRefusals.has(r.id)), now);
  const limits = providerLimits(recentRuns, now);
  const limitReported = new Set<string>();
  const chooseCtx = { chain, presets: s.presets, limits, timeZone: tz };
  // A probe after the window is one launch: the rest of this pass treats the provider as out.
  const launchedOn = (choice: { probe?: string }) => {
    const limit = choice.probe ? limits.get(choice.probe) : undefined;
    if (limit) limits.set(limit.provider, { ...limit, state: "out", why: "проба идёт" });
  };
  // A refusal for quota is the provider's, not the task's: one error per provider and window,
  // the task's own line is a note.
  const limitRefusal = (run: RelayRun, task: TaskView | undefined): boolean => {
    if (!run.provider || !isLimitRefusal(run)) return false;
    const provider = providerKey(run.provider);
    const known = limitsBefore.get(provider)?.state === "out" || limitReported.has(provider);
    limitReported.add(provider);
    if (!known) {
      journal(
        `Провайдер ${provider}: лимит провайдера (${(run.lastError ?? run.detail ?? "").slice(0, 120)}). Следующие ${PROVIDER_LIMIT_MINUTES} мин свежие запуски — на заготовках других провайдеров, потом одна проба.`,
        `provider-limit:${provider}:${run.id}`,
        "error",
        task?.id,
      );
    }
    return true;
  };
  // Every launch takes its preset from the one choice point (§19a).
  const choose = (request: PresetRequest) => {
    const choice = choosePreset(request, chooseCtx);
    return typeof choice === "string" ? null : choice;
  };
  const executorWorkspace = (taskId: string): string | null => {
    const fromRuns = allRuns(taskId).filter((r) => r.role === "executor" && r.workspaceId).at(-1)?.workspaceId;
    if (fromRuns) return fromRuns;
    const reviewerAgents = new Set(allRuns(taskId).filter((r) => r.role === "reviewer").map((r) => r.agentId));
    const task = byId.get(taskId);
    return task?.threads.filter((t) => t.workspaceId && !reviewerAgents.has(t.threadId)).at(-1)?.workspaceId ?? null;
  };
  const executorReport = (taskId: string): string | null =>
    allRuns(taskId).filter((r) => r.role === "executor" && r.reportCommentId).at(-1)?.reportCommentId ?? null;

  const reportFields = (run: RelayRun, task: TaskView | undefined) => {
    const last = ownComments(task, run).at(-1);
    const suggestion = last ? parseSuggestion(last.body) : null;
    return {
      reportCommentId: last?.id ?? null,
      suggestion: suggestion ? `${suggestion.key ?? "нет"}${suggestion.why ? ` — ${suggestion.why}` : ""}` : null,
    };
  };

  // ── Executor runs ────────────────────────────────────────────────────
  const onExecutor = (run: RelayRun) => {
    const task = byId.get(run.taskId);
    if (!task) return close(run, "canceled", { detail: "задача удалена" });
    const agent = run.agentId ? s.live.get(run.agentId) : undefined;
    const report = () => reportFields(run, task);
    // The status changed, but the agent is still in its turn (or waits for a permission): it may
    // still write in its folder. The run stays open and keeps its place and the shared folder
    // until the turn ends; the close comes on a later pass (after a restart too: the run is in SQLite).
    const stillAtWork = () => {
      if (!agent || (!WORKING.has(agent.status) && agent.pendingPermissionIds.length === 0)) return false;
      holdSlot(run, task);
      notifyPermissions(task, agent.pendingPermissionIds);
      return true;
    };
    switch (task.status) {
      case "done": {
        const change = lastStatusChange(task, "done");
        if (run.agentId && change?.author.includes(run.agentId)) {
          // In Progress and In Review are different agents: Done is the reviewer's.
          setStatus(task, { status: "in_review" });
          actions.push({
            kind: "comment",
            taskId: task.id,
            onceKey: `done-by-executor:${run.id}`,
            body: "Эстафета: Done ставит проверяющий. Задача возвращена в In Review, проверка запустится сама.",
          });
        }
        if (stillAtWork()) return;
        return close(run, "reported", report());
      }
      case "in_review":
        if (stillAtWork()) return;
        return close(run, "reported", report());
      case "canceled":
        if (stillAtWork()) return;
        return close(run, "canceled", { detail: "задачу отменили" });
      case "on_hold":
        if (stillAtWork()) return;
        return close(run, has(task, "question") ? "question" : "waiting", report());
      case "todo":
        if (stillAtWork()) return;
        // Waits for another task (§15): blocked tasks stay in Todo; stage 1 marks them with `waiting`.
        if (blockedInTodo(task)) return close(run, "waiting", report());
        return close(run, "canceled", { detail: `задачу вернули в ${STATUS_LABELS[task.status]}` });
      case "backlog":
        if (stillAtWork()) return;
        return close(run, "canceled", { detail: `задачу вернули в ${STATUS_LABELS[task.status]}` });
    }
    // In Progress.
    if (run.lastTurn === "canceled") return close(run, "canceled", { detail: "ход остановлен владельцем" });
    if (run.lastTurn === "failed" || agent?.status === "error") {
      const error = run.lastError ?? "ошибка хода";
      close(run, "failed", { detail: error });
      limitRefusal(run, task);
      if (run.attempt < 2) {
        // The retry goes through the queue, so it obeys concurrency, maxAgents, hours and limits.
        setStatus(task, { status: "todo" });
        actions.push({ kind: "putResume", resume: { taskId: task.id, reason: "retry", workspaceId: run.workspaceId, reportCommentId: null, note: error } });
        return;
      }
      twoFailures(task, run.id, error);
      return;
    }
    if (task.stopped) {
      close(run, "stuck", report());
      actions.push({ kind: "comment", taskId: task.id, onceKey: `stuck:${run.id}`, body: "Эстафета: исполнитель застрял (толчок не помог), место освобождено." });
      digest(task.key, `${task.key} «${task.title}»: исполнитель застрял, место освобождено.`, `notify:stuck:${run.id}`);
      return;
    }
    if (!agent) {
      close(run, "silent", { ...report(), detail: "сессия закрыта без отчёта" });
      actions.push({ kind: "comment", taskId: task.id, onceKey: `silent:${run.id}`, body: "Эстафета: сессия исполнителя закрыта без отчёта и статуса." });
      return;
    }
    holdSlot(run, task);
    notifyPermissions(task, agent.pendingPermissionIds);
    if (WORKING.has(agent.status) || agent.pendingPermissionIds.length > 0) return;
    if (run.lastTurn === "completed" && run.lastTurnAt && now - Date.parse(run.lastTurnAt) >= chain.reportGraceMinutes * MINUTE) {
      actions.push({ kind: "send", agentId: agent.id, text: REPORT_REQUEST, onceKey: `report-request:${run.id}`, nudgeTaskId: task.id });
    }
  };

  // Two attempts failed: an automation failure, not the owner's decision. The task waits in Todo
  // and the queue tries again tomorrow (buildQueue skips it today); one digest line.
  const twoFailures = (task: TaskView, runId: string, error: string) => {
    setStatus(task, { status: "todo" });
    journal(`${task.key}: две попытки исполнителя упали (${error}); снова — завтра.`, `two-failures:${runId}`, "error", task.id);
    digest(task.key, `${task.key} «${task.title}»: две попытки исполнителя упали (${error}), повтор завтра.`, `notify:two-failures:${runId}`);
  };

  const holdSlot = (run: RelayRun, task: TaskView) => {
    busy.add(task.id);
    if (run.role !== "handoff") chainWorking += 1;
  };

  // Relay agents should not ask (preset modes); a request is a feed event, and one hanging
  // longer than 30 minutes goes into the daily digest.
  const notifyPermissions = (task: TaskView, ids: readonly string[]) => {
    for (const id of ids) {
      journal(`${task.key}: агент ждёт разрешения.`, `permission:${id}`, "note", task.id);
      digest(task.key, `${task.key} «${task.title}»: агент ждёт разрешения.`, `notify:permission:${id}`, 30);
    }
  };

  // ── Reviewer runs ────────────────────────────────────────────────────
  const onReviewer = (run: RelayRun) => {
    const task = byId.get(run.taskId);
    if (!task) return close(run, "canceled", { detail: "задача удалена" });
    const agent = run.agentId ? s.live.get(run.agentId) : undefined;
    const lastOwn = ownComments(task, run).at(-1);
    const verdict = (lastOwn ? parseVerdict(lastOwn.body) : null) ?? parseVerdict(run.lastMessage ?? "");
    if (verdict) {
      const headNow = s.reviewHeads.get(run.id) ?? null;
      if (run.headBefore && headNow && headNow !== run.headBefore) {
        // An automation failure, never the owner's acceptance: the check runs again in a clean copy.
        // With a copy the guard watches only the reviewer's own commits in it (PLG-28).
        const inCopy = run.headRef?.startsWith('{"copy"') ?? false;
        const what = inCopy ? "проверяющий коммитил в своей копии во время проверки" : "ветка исполнителя изменилась во время проверки";
        close(run, "failed", { detail: what, reportCommentId: lastOwn?.id ?? null });
        journal(`${task.key}: ${what} — вердикт не принят, проверка повторится в чистой копии.`, `head-changed:${run.id}`, "error", task.id);
        failedNow.add(task.id);
      } else if (verdict.verdict === "accepted") {
        close(run, "accepted", { reportCommentId: lastOwn?.id ?? null });
        setStatus(task, { status: "done", remove: ["rework"] });
      } else if (verdict.verdict === "owner") {
        close(run, "owner", { detail: verdict.why, reportCommentId: lastOwn?.id ?? null });
        setStatus(task, { add: ["approve"] });
        decision(task, `проверяющий просит вашей приёмки${verdict.why ? ` — ${verdict.why}` : ""}. Ответьте «да» — задача будет Done, или напишите, что поправить.`, `notify:owner:${run.id}`);
      } else {
        const returns = allRuns(task.id).filter((r) => r.role === "reviewer" && r.outcome === "returned").length + 1;
        close(run, "returned", { reportCommentId: lastOwn?.id ?? null, detail: `возврат ${returns}` });
        if (returns > chain.limits.maxReworks) {
          setStatus(task, { status: "on_hold", add: ["question"], remove: ["rework"] });
          const history = allRuns(task.id)
            .filter((r) => r.role === "reviewer" && (r.outcome === "returned" || r.id === run.id) && (r.reportCommentId || r.id === run.id))
            .map((r, index) => `${index + 1}) комментарий ${r.id === run.id ? lastOwn?.id ?? "—" : r.reportCommentId}`);
          actions.push({
            kind: "comment",
            taskId: task.id,
            onceKey: `rework-limit:${run.id}`,
            body: `Эстафета: проверяющий вернул задачу ${returns}-й раз, а возвратов не больше ${chain.limits.maxReworks}. Третий круг не запускаю — решение за владельцем.\n\nЗамечания по кругам:\n${history.join("\n")}`,
          });
          decision(task, `исполнитель и проверяющий не сошлись за ${returns} круга, замечания — в карточке. Ответьте: «принять как есть», «вернуть: что сделать» или «отменить».`, `notify:rework-limit:${run.id}`);
        } else {
          setStatus(task, { status: "todo", add: ["rework"] });
          actions.push({ kind: "putResume", resume: { taskId: task.id, reason: "rework", workspaceId: executorWorkspace(task.id), reportCommentId: executorReport(task.id), note: lastOwn?.id ?? null } });
        }
      }
      archive(run, false);
      return;
    }
    if (task.status !== "in_review") {
      close(run, "canceled", { detail: `задачу перенесли в ${STATUS_LABELS[task.status]}` });
      archive(run, false);
      return;
    }
    const fail = (why: string) => {
      close(run, "failed", { detail: why });
      if (agent) archive(run, false);
      // One retry on the next preset, through the queue (limits apply); after two the queue waits for tomorrow.
      failedNow.add(task.id);
      const quota = limitRefusal(run, task);
      journal(`${task.key}: проверка не удалась (${why}).`, `review-failed:${run.id}`, quota ? "note" : "error", task.id);
    };
    if (run.lastTurn === "failed" || agent?.status === "error") return fail(run.lastError ?? "ошибка хода");
    if (!agent) return fail("сессия проверяющего закрыта без вердикта");
    holdSlot(run, task);
    notifyPermissions(task, agent.pendingPermissionIds);
    if (WORKING.has(agent.status) || agent.pendingPermissionIds.length > 0) return;
    if (run.lastTurn === "completed") {
      if (run.nudgeTurns === null) {
        actions.push({ kind: "send", agentId: agent.id, text: VERDICT_REQUEST, onceKey: `verdict-request:${run.id}`, nudgeRunId: run.id, nudgeTurns: run.turns });
      } else if (run.turns > run.nudgeTurns || (run.lastTurnAt && now - Date.parse(run.lastTurnAt) > chain.handoffTimeoutMinutes * MINUTE)) {
        // A new turn without a verdict, or no new turn at all after the reminder.
        chainWorking -= 1;
        busy.delete(task.id);
        fail("нет вердикта после напоминания");
      }
      return;
    }
    if (now - Date.parse(run.startedAt) > chain.handoffTimeoutMinutes * MINUTE) {
      chainWorking -= 1;
      busy.delete(task.id);
      fail("проверяющий не начал работу");
    }
  };

  // ── Handoff runs ─────────────────────────────────────────────────────
  const onHandoff = (run: RelayRun) => {
    const agent = run.agentId ? s.live.get(run.agentId) : undefined;
    const lastOwn = ownComments(home, run).at(-1);
    const choice = parseFirstChoice(run.lastMessage ?? "") ?? (lastOwn ? parseFirstChoice(lastOwn.body) : null);
    const turnDone = !agent || (!WORKING.has(agent.status) && agent.pendingPermissionIds.length === 0);
    if (choice && turnDone && run.lastTurn !== "failed") {
      handoffDone(run, lastOwn);
      if (choice.key === null) {
        journal(`Передающий: первой нет${choice.why ? ` — ${choice.why}` : ""}.`, undefined, "choice", undefined, run.agentId ?? undefined);
        actions.push({ kind: "chainState", patch: { firstTaskId: null } });
      } else {
        const task = byKey.get(choice.key);
        const problem = !task
          ? "задачи нет в проектах цепочки"
          : task.id === home.id
            ? "это задача-дом"
            : task.status !== "todo"
              ? `статус ${STATUS_LABELS[task.status]}, а нужен Todo`
              : has(task, "question")
                ? "у задачи метка question"
                : !isReadyTodo(task)
                  ? "задача не готова к работе (owner, epic, waiting или rethink)"
                  : busy.has(task.id)
                  ? "на задаче уже работает агент"
                  : executorDayLimit(s, task.id)
                    ? `сегодня её не запустить: ${executorDayLimit(s, task.id)}`
                    : null;
        if (problem) {
          journal(`Передающий выбрал ${choice.key}, выбор не подходит: ${problem}. Очередь идёт по коду.`, undefined, "choice", task?.id, run.agentId ?? undefined);
          actions.push({ kind: "chainState", patch: { firstTaskId: null } });
        } else {
          journal(`Передающий: первой ${choice.key}${choice.why ? ` — ${choice.why}` : ""}.`, undefined, "choice", task!.id, run.agentId ?? undefined);
          actions.push({ kind: "chainState", patch: { firstTaskId: task!.id } });
        }
      }
      close(run, "choice", { suggestion: choice.key ?? "нет", reportCommentId: lastOwn?.id ?? null });
      if (chain.archiveHandoffAgents) archive(run, true);
      return;
    }
    const fail = (why: string) => {
      close(run, "failed", { detail: why });
      limitRefusal(run, home);
      if (agent) archive(run, true);
      // The retry is launched below with the same limits as a first handoff.
      if (run.attempt < 2) {
        handoffRetryOf = run;
        return;
      }
      handoffDone(run, null);
      journal(`Передающий не справился: ${why}. Очередь идёт по коду.`, undefined, "error");
      digest(home.key, `передающий упал дважды (${why}), очередь шла по коду.`, `notify:handoff-failed:${run.id}`);
    };
    if (run.lastTurn === "failed" || agent?.status === "error") return fail(run.lastError ?? "ошибка хода");
    if (!agent) return fail("сессия передающего закрыта без ответа");
    if (agent.pendingPermissionIds.length > 0) notifyPermissions(home, agent.pendingPermissionIds);
    if (now - Date.parse(run.startedAt) > chain.handoffTimeoutMinutes * MINUTE && agent.pendingPermissionIds.length === 0) {
      return fail(`молчит дольше ${chain.handoffTimeoutMinutes} мин`);
    }
    if (turnDone && run.lastTurn === "completed") {
      handoffDone(run, lastOwn);
      close(run, "none");
      journal("Передающий закончил без строки «Первой:». Очередь идёт по коду.");
      if (chain.archiveHandoffAgents) archive(run, true);
      return;
    }
    handoffOpen = true;
  };

  // Reviewer runs that failed since the task last went to In Review (launch errors included).
  // Failed checks of this In Review stay, today only: after two the queue waits for tomorrow.
  const failedReviews = (task: TaskView) => {
    const since = inReviewSince(task);
    return (s.taskRuns.get(task.id) ?? []).filter((r) => r.role === "reviewer" && r.outcome === "failed" && r.startedAt >= since && dayKey(r.startedAt, tz) === today);
  };
  // A handoff whose first attempt failed (now, or in an earlier pass / before a restart) and was not retried yet.
  let handoffRetryOf: RelayRun | null = (() => {
    const runs = (s.taskRuns.get(home.id) ?? []).filter((r) => r.role === "handoff").sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const last = runs.at(-1);
    const openHandoff = s.openRuns.some((r) => r.role === "handoff");
    return last && !openHandoff && last.outcome === "failed" && last.attempt < 2 ? last : null;
  })();

  const reviewRound = (taskId: string) => allRuns(taskId).filter((r) => r.role === "reviewer" && r.outcome === "returned").length + 1;

  // ── Refill from Backlog (§19b) ───────────────────────────────────────
  const inChain = (task: TaskView) => chain.projects.some((p) => p.toUpperCase() === task.prefix.toUpperCase());
  const readyTodo = tasks.filter((t) => inChain(t) && isReadyTodo(t)).length;
  const backlog = tasks.filter((t) => inChain(t) && t.status === "backlog" && !has(t, "later"));
  const refillWanted = chain.todoMin > 0 && readyTodo < chain.todoMin && backlog.length > 0;
  const refillFingerprint = `${chain.todoMin}|${readyTodo}|${backlog.map((t) => t.id).sort().join(",")}`;
  let refillSeen = s.state.refillSeen;
  const refillAsk = () => (refillWanted ? { todo: readyTodo, min: chain.todoMin } : null);
  // A handoff ended: what it saw is now the refill baseline; its Backlog picks go to the feed.
  function handoffDone(run: RelayRun, lastOwn: CommentView | undefined | null) {
    // Inbox cards it was shown are sorted: moved away, or left to be done in the inbox.
    for (const card of untriagedInbox(s).filter((t) => t.createdAt <= run.startedAt)) {
      journal(`Входящие: ${card.key} разобрана, остаётся в ${card.prefix}.`, `inbox:${card.id}`, "note", card.id, run.agentId ?? undefined);
    }
    if (refillSeen !== refillFingerprint) {
      refillSeen = refillFingerprint;
      actions.push({ kind: "chainState", patch: { refillSeen: refillFingerprint } });
    }
    const picks = [...parseBacklogPicks(run.lastMessage ?? ""), ...(lastOwn ? parseBacklogPicks(lastOwn.body) : [])];
    const seenKeys = new Set<string>();
    for (const pick of picks) {
      if (seenKeys.has(pick.key)) continue;
      seenKeys.add(pick.key);
      const picked = byKey.get(pick.key);
      // Only a task that really left Backlog goes to the feed, once per task (PLG-30): a handoff
      // that named it without moving it, or a later one that names it again, writes nothing new.
      if (picked && picked.status === "backlog") {
        journal(`Передающий назвал ${pick.key} «из бэклога», но задача осталась в Backlog.`, `backlog-unmoved:${run.id}:${pick.key}`, "note", picked.id, run.agentId ?? undefined);
        continue;
      }
      journal(`Из бэклога: ${pick.key}${pick.why ? ` — ${pick.why}` : ""}.`, `backlog:${picked?.id ?? pick.key}`, "backlog", picked?.id, run.agentId ?? undefined);
    }
  }

  for (const run of s.openRuns) {
    if (run.role === "executor") onExecutor(run);
    else if (run.role === "reviewer") onReviewer(run);
    else onHandoff(run);
  }

  // ── Owner acceptance (In Review + approve) ───────────────────────────
  const awaitingOwner = new Set<string>();
  for (const task of tasks) {
    if (task.status !== "in_review" || touched.has(task.id)) continue;
    const since = inReviewSince(task);
    const lastReview = (s.taskRuns.get(task.id) ?? []).filter((r) => r.role === "reviewer" && r.endedAt).at(-1);
    if (!lastReview || lastReview.outcome !== "owner" || lastReview.startedAt < since) continue;
    awaitingOwner.add(task.id);
    // The answer may come in this task or, from a batched message, in another one as «KEY: да».
    const reply = ownerAnswers(s.tasks, task, lastReview.endedAt!)[0];
    if (reply) {
      if (isOwnerYes(reply.text)) {
        setStatus(task, { status: "done", remove: ["approve", "rework"] });
        journal(`${task.key}: владелец принял.`);
      } else {
        setStatus(task, { status: "todo", add: ["rework"], remove: ["approve"] });
        actions.push({ kind: "putResume", resume: { taskId: task.id, reason: "owner-rework", workspaceId: executorWorkspace(task.id), reportCommentId: executorReport(task.id), note: reply.comment.id } });
        journal(`${task.key}: замечания владельца — на доработку.`);
      }
    } else if (!has(task, "approve")) {
      setStatus(task, { status: "done", remove: ["rework"] });
      journal(`${task.key}: владелец снял approve — принято.`);
    }
  }

  // ── Owner's decision carried out (PLG-39) ────────────────────────────
  // The task waited on the owner (On Hold), he answered, then an agent did the work and moved it
  // to In Review: the owner has nothing left to decide there, it goes to the ordinary check.
  // The labels of waiting (approve, question) would hide it from the reviewer for good.
  // An agent that needs the owner again puts the task On Hold (relay-executor), not In Review.
  for (const task of tasks) {
    if (task.status !== "in_review" || touched.has(task.id) || awaitingOwner.has(task.id) || !inChain(task)) continue;
    if (!has(task, "approve") && !has(task, "question")) continue;
    const changes = statusChanges(task);
    const [held, review] = changes.slice(-2);
    if (!held || !review || held.status !== "on_hold" || review.status !== "in_review" || !review.author.startsWith("agent")) continue;
    const answer = ownerAnswers(s.tasks, task, held.at).filter((a) => a.comment.createdAt < review.at).at(-1);
    if (!answer) continue;
    const waiting = (["approve", "question"] as const).filter((key) => has(task, key));
    setStatus(task, { remove: [...waiting] });
    journal(
      `${task.key}: ответ владельца выполнен, задача на обычную проверку — сняты метки ${waiting.join(", ")}.`,
      `owner-decision-done:${task.id}:${review.at}`,
      "status",
      task.id,
    );
  }

  // ── Archive a finished card's workspace (owner: archive what is no longer needed) ──
  // Only cards the relay worked on; old leftovers are the one-time clean-up of §17.
  for (const task of tasks) {
    if (task.status !== "done" && task.status !== "canceled") continue;
    if ((s.taskRuns.get(task.id) ?? []).length === 0 || s.openRuns.some((r) => r.taskId === task.id)) continue;
    const workspaceIds = [...new Set(task.threads.map((t) => t.workspaceId).filter((id): id is string => Boolean(id)))];
    if (workspaceIds.length === 0) continue;
    actions.push({ kind: "archiveCard", taskId: task.id, workspaceIds, agentIds: task.threads.map((t) => t.threadId) });
  }

  // The home task is a service task in Backlog (§10, §10.1): upstream does not nudge
  // it, list it in Needs you or autostart it; On Hold is only for waiting on people.
  if (!["backlog", "done", "canceled"].includes(home.status)) {
    setStatus(home, { status: "backlog" });
    journal(`Задача-дом ${home.key} переведена в Backlog: она служебная.`, `home-backlog:${chain.id}:${home.updatedAt}`, "status", home.id);
  }

  // ── Who is at work ───────────────────────────────────────────────────
  const foreignWriters = new Map<string, number>();
  const launchedWriters = new Map<string, number>();
  const relayAgents = new Set(s.openRuns.map((r) => r.agentId).filter(Boolean));
  const counted = new Set<string>();
  for (const task of tasks) {
    if (task.status === "done" || task.status === "canceled") continue;
    for (const thread of task.threads) {
      const agent = s.live.get(thread.threadId);
      if (!agent || relayAgents.has(agent.id) || counted.has(agent.id)) continue;
      if (WORKING.has(agent.status) || agent.pendingPermissionIds.length > 0) {
        counted.add(agent.id);
        chainWorking += 1;
        busy.add(task.id);
        // Someone at work outside review may be writing in the project's folder.
        if (task.status !== "in_review") foreignWriters.set(task.prefix.toUpperCase(), (foreignWriters.get(task.prefix.toUpperCase()) ?? 0) + 1);
        // A blocked task started by hand: not stopped, only noted (§13).
        if (blockedInTodo(task) || (task.status === "in_progress" && has(task, "waiting"))) {
          journal(`${task.key} запущена вручную, хотя ждёт другую задачу.`, `manual-blocked:${task.id}:${agent.id}`, "note", task.id);
        }
      }
    }
  }
  const boardWorking = () => s.boardWorkingElsewhere + chainWorking + (handoffOpen ? 1 : 0);

  // ── Handoff ──────────────────────────────────────────────────────────
  const hours = inWorkHours(now, chain.workHours);
  const planChanged = chain.planFile !== null && s.planMtime !== null && s.planMtime !== s.state.planMtimeSeen;
  const refillNeeded = refillWanted && refillSeen !== refillFingerprint;
  const inbox = untriagedInbox(s);
  // Owner replies (§10.3): a new owner comment on a task that waits on the owner, or in the home task.
  const replies = ownerReplies(s, has);
  if (s.state.ownerSeen === null) actions.push({ kind: "chainState", patch: { ownerSeen: new Date(now).toISOString() } });
  // Every handoff counts against launchesPerDay and the provider's quota (PLG-30): reports and
  // refill wake it only when its answer can change what runs next.
  // The last choice still waits in Todo (a slot or the shared folder is taken): a new handoff
  // would name it again. Reports wait for the next handoff unless one suggests another ready task.
  // A choice the queue will not start today (runsPerTaskPerDay, two failures) waits for nothing:
  // it holds back neither reports nor refill.
  const launchable = (task: TaskView) => inChain(task) && isReadyTodo(task) && !busy.has(task.id) && executorDayLimit(s, task.id) === null;
  const pendingFirst = (() => {
    const first = s.state.firstTaskId ? byId.get(s.state.firstTaskId) : undefined;
    return first && launchable(first) && !touched.has(first.id) ? first : null;
  })();
  const suggestsOther = (report: RelayRun) => {
    const key = report.suggestion?.trim().split(/\s+/)[0]?.toUpperCase();
    const suggested = key ? byKey.get(key) : undefined;
    return Boolean(suggested && suggested.id !== pendingFirst?.id && launchable(suggested));
  };
  const reportsNeed = s.unhandedReports.length > 0 && (!pendingFirst || s.unhandedReports.some(suggestsOther));
  if (s.unhandedReports.length > 0 && !reportsNeed) {
    const keys = s.unhandedReports.map((r) => byId.get(r.taskId)?.key ?? r.taskId);
    journal(
      `Передающий не нужен: его выбор ${pendingFirst!.key} ещё ждёт запуска. Отчёты ${keys.join(", ")} прочитает следующий.`,
      `handoff-held:${pendingFirst!.id}:${s.unhandedReports.map((r) => r.id).join(",")}`,
      "note",
      pendingFirst!.id,
    );
  }
  // Refill alone: an executor at work brings the handoff with its report (refill goes along),
  // a waiting choice means the queue has work; otherwise not more often than refillEveryMinutes.
  // An empty Todo is refilled at once.
  const executorAtWork = s.openRuns.some((r) => r.role === "executor");
  const lastHandoffAt = [...(s.taskRuns.get(home.id) ?? []), ...s.openRuns]
    .filter((r) => r.role === "handoff")
    .reduce((latest, r) => Math.max(latest, Date.parse(r.startedAt)), 0);
  const refillAlone =
    refillNeeded && (readyTodo === 0 || (!pendingFirst && !executorAtWork && now - lastHandoffAt >= chain.refillEveryMinutes * MINUTE));
  const handoffNeeded = reportsNeed || planChanged || refillAlone || handoffRetryOf !== null || inbox.length > 0 || replies.length > 0;
  const blocked = new Set<"paused" | "hours" | "launches" | "maxAgents">();
  let launched = 0;
  if (handoffNeeded && !handoffOpen) {
    if (paused) blocked.add("paused");
    else if (!hours) blocked.add("hours");
    else if (launchesLeft <= 0) blocked.add("launches");
    else if (boardWorking() >= config.maxAgents) blocked.add("maxAgents");
    else {
      launchesLeft -= 1;
      launched += 1;
      handoffOpen = true;
      const retry = handoffRetryOf;
      const choice = choose(retry ? { role: "handoff", attempt: 2, previous: retry.presetName } : { role: "handoff", attempt: 1 })!;
      launchedOn(choice);
      actions.push({
        kind: "launchHandoff",
        presetName: choice.presetName,
        why: choice.why,
        attempt: retry ? 2 : 1,
        reportRunIds: s.unhandedReports.map((r) => r.id),
        planMtime: s.planMtime,
        refill: refillAsk(),
        ...(inbox.length > 0 ? { inbox: inbox.map((t) => t.id) } : {}),
        ...(replies.length > 0 ? { ownerReplies: replies.map((r) => r.comment.id), ownerSeen: replies.map((r) => r.comment.createdAt).sort().at(-1)! } : {}),
        ...(retry ? { retryOfRunId: retry.id } : {}),
      });
    }
  }

  // ── Queue ────────────────────────────────────────────────────────────
  // Tasks the queue will not start today (runsPerTaskPerDay, two failures): one event per task
  // and day with the reason (PLG-37), and the sleep line names them.
  const deferred: DeferredItem[] = [];
  const queue = buildQueue(s, { exclude: new Set([...busy, ...touched]), awaitingOwner, deferred }).filter((item) => {
    if (item.kind !== "reviewer" || failedReviews(item.task).length + (failedNow.has(item.task.id) ? 1 : 0) < 2) return true;
    // Two failed checks today: not the owner's acceptance; the check is tried again tomorrow.
    deferred.push({ task: item.task, kind: "reviewer", reason: "проверка дважды не удалась" });
    journal(`${item.task.key}: проверка дважды не удалась, снова — завтра.`, `review-twice:${item.task.id}:${today}`, "error", item.task.id);
    digest(item.task.key, `${item.task.key} «${item.task.title}»: агентская проверка дважды не удалась, повтор завтра.`, `notify:review-twice:${item.task.id}:${today}`);
    return false;
  });
  for (const item of deferred) {
    if (item.reason === "проверка дважды не удалась") continue; // its own event above
    const what = item.kind === "reviewer" ? "проверка отложена до завтра" : "запуск исполнителя отложен до завтра";
    journal(`${item.task.key}: ${what} — ${item.reason}.`, `day-limit:${item.task.id}:${today}`, "pause", item.task.id);
  }
  let firstConsumed = false;
  for (const item of queue) {
    if (paused) {
      blocked.add("paused");
      break;
    }
    const urgent = item.group === 1;
    if (item.kind === "executor" && handoffOpen && !urgent) continue;
    if (!hours && !urgent) {
      blocked.add("hours");
      continue;
    }
    if (launchesLeft <= 0) {
      blocked.add("launches");
      break;
    }
    const extra = urgent ? config.urgentExtra : 0;
    if (chainWorking >= chain.concurrency + extra) continue;
    if (boardWorking() >= config.maxAgents + extra) {
      blocked.add("maxAgents");
      continue;
    }
    const failed = item.kind === "reviewer" ? failedReviews(item.task) : [];
    const retry = item.kind === "executor" && item.resume?.reason === "retry";
    const attempt = item.kind === "reviewer" ? failed.length + 1 : retry ? 2 : 1;
    const choice = choosePreset(
      item.kind === "reviewer"
        ? { role: "reviewer", prefix: item.task.prefix, attempt, previous: failed.at(-1)?.presetName ?? null, avoidProvider: executorProviderFor(item.task) }
        : { role: "executor", prefix: item.task.prefix, attempt },
      chooseCtx,
    );
    if (choice === "no-project") {
      journal(`${item.task.key}: нет заготовки исполнителя для проекта ${item.task.prefix}.`, `nopreset:${item.task.id}:${today}`, "error", item.task.id);
      continue;
    }
    if (choice === "no-reviewer") {
      journal(`${item.task.key}: у проекта ${item.task.prefix} нет заготовки проверяющего — проверка не запущена.`, `noreviewer:${item.task.id}:${today}`, "error", item.task.id);
      digest(item.task.key, `у проекта ${item.task.prefix} нет заготовки проверяющего, ${item.task.key} ждёт проверки.`, `notify:noreviewer:${item.task.prefix}:${today}`);
      continue;
    }
    // A project without worktrees works in one shared folder: one executor at a time there.
    if (item.kind === "executor" && !isWorktree(choice.presetName)) {
      const prefix = item.task.prefix.toUpperCase();
      if (writersAt(prefix) > 0) {
        journal(`${prefix}: работа в общей папке проекта, ${item.task.key} ждёт, пока закончит другой исполнитель.`, `shared-folder:${prefix}:${today}`, "note", item.task.id);
        continue;
      }
      launchedWriters.set(prefix, (launchedWriters.get(prefix) ?? 0) + 1);
    }
    if (item.kind === "reviewer") {
      actions.push({ kind: "launchReviewer", taskId: item.task.id, presetName: choice.presetName, why: choice.why, attempt, round: reviewRound(item.task.id), executorWorkspaceId: executorWorkspace(item.task.id), reportCommentId: executorReport(item.task.id) });
    } else {
      actions.push({
        kind: "launchExecutor",
        taskId: item.task.id,
        presetName: choice.presetName,
        why: choice.why,
        attempt,
        reason: retry ? "retry" : item.resume ? "resume" : "queue",
        retryError: retry ? item.resume!.note : null,
        resume: item.resume,
        urgent,
      });
      if (item.task.id === s.state.firstTaskId) firstConsumed = true;
    }
    launchedOn(choice);
    launchesLeft -= 1;
    launched += 1;
    chainWorking += 1;
  }
  if (firstConsumed) actions.push({ kind: "chainState", patch: { firstTaskId: null } });

  function isWorktree(presetName: string): boolean {
    return presetFor(presetName)?.environmentKind === "new-worktree";
  }

  function writersAt(prefix: string): number {
    const relay = s.openRuns.filter((r) => r.role === "executor" && !closed.has(r.id) && byId.get(r.taskId)?.prefix.toUpperCase() === prefix).length;
    return relay + (foreignWriters.get(prefix) ?? 0) + (launchedWriters.get(prefix) ?? 0);
  }

  function executorProviderFor(task: TaskView): string | null {
    const run = allRuns(task.id).filter((r) => r.role === "executor").at(-1);
    if (run?.provider) return run.provider;
    const thread = task.threads.filter((t) => t.presetName).at(-1);
    return (thread?.presetName && presetFor(thread.presetName)?.providerId) || null;
  }

  // ── Pause notices and sleep ──────────────────────────────────────────
  if (paused) {
    for (let i = actions.length - 1; i >= 0; i -= 1) if (actions[i]!.kind === "send") actions.splice(i, 1);
    // The button and the CLI write their own event; the file default is noted here once a day.
    if (s.state.paused === null) journal("Пауза (paused в relay.json): новые запуски не начинаются, работающие доделывают ход.", `paused:${chain.id}:${today}`, "pause");
  }
  if (blocked.has("hours")) journal("Пауза: нерабочие часы.", `pause:hours:${chain.id}:${today}`, "pause");
  if (blocked.has("launches")) {
    journal(`Пауза: лимит запусков ${chain.limits.launchesPerDay} в сутки исчерпан.`, `pause:launches:${chain.id}:${today}`, "pause");
  }
  if (blocked.has("maxAgents")) {
    journal(`Пауза: на доске уже ${config.maxAgents} агентов (maxAgents).`, `pause:max:${chain.id}:${today}`, "pause");
  }
  const openLeft = s.openRuns.some((r) => !closed.has(r.id));
  // Sleep only in a quiet pass: a run closed or a status set now may bring work on the next one.
  const idle = !paused && !openLeft && closed.size === 0 && touched.size === 0 && launched === 0 && queue.length === 0 && !handoffNeeded && chainWorking === 0 && !handoffOpen;
  if (idle && !s.state.asleepSince) {
    const at = new Date(now).toISOString();
    actions.push({ kind: "chainState", patch: { asleepSince: at } });
    const waiting = [...new Set(deferred.map((d) => d.task.key))];
    journal(
      waiting.length > 0 ? `Сон: работы нет до завтра — ${waiting.join(", ")} ждут дневного лимита.` : "Сон: работы нет.",
      undefined,
      "sleep",
    );
  } else if (!paused && !idle && s.state.asleepSince && (launched > 0 || queue.length > 0 || handoffNeeded)) {
    actions.push({ kind: "chainState", patch: { asleepSince: null } });
    journal("Цепочка проснулась: есть работа.", undefined, "sleep");
  }
  const asleep = paused ? Boolean(s.state.asleepSince) : idle || (Boolean(s.state.asleepSince) && launched === 0 && queue.length === 0 && !handoffNeeded);
  actions.push({
    kind: "summary",
    paused,
    asleep,
    working: chainWorking + (handoffOpen ? 1 : 0),
    queued: queue.length,
    blocked: [...blocked],
  });
  return actions;
}

// Todo that waits for another task (§15) or must be rethought before it runs.
// Stage 1 reads the `waiting` label; stage 2 adds open blocked-by rows.
function isBlocked(task: TaskView, has: (task: TaskView, key: LabelKey) => boolean): boolean {
  return task.status === "todo" && (has(task, "waiting") || has(task, "rethink"));
}

// The owner writes from the app ("You") or by Telegram (the bridge's comment header).
export function isOwnerComment(comment: CommentView): boolean {
  return (comment.kind === "user" && comment.authorName === "You") || comment.body.startsWith("**Владелец ответил в Telegram**");
}

// New owner comments the handoff has not seen: on the home task and on tasks that wait on the
// owner (On Hold, question, owner) with nobody of the relay at work on them. In Review + approve
// is the owner's acceptance, read by the code itself.
function ownerReplies(s: ChainSnapshot, has: (task: TaskView, key: LabelKey) => boolean): { task: TaskView; comment: CommentView }[] {
  const since = s.state.ownerSeen;
  if (since === null) return [];
  const out: { task: TaskView; comment: CommentView }[] = [];
  for (const task of s.tasks) {
    if (task.status === "done" || task.status === "canceled") continue;
    const waits = task.id === s.home?.id || task.status === "on_hold" || has(task, "question") || has(task, "owner");
    if (!waits || (task.status === "in_review" && has(task, "approve"))) continue;
    if (s.openRuns.some((r) => r.taskId === task.id && r.role !== "handoff")) continue;
    for (const { comment } of ownerAnswers(s.tasks, task, since)) out.push({ task, comment });
  }
  return out;
}

// Owner comments after `since` meant for `task` (prompts.ts ownerAnswerFor): in the task itself,
// and «KEY: …» lines of a batched answer that landed in another task. Oldest first.
export function ownerAnswers(tasks: readonly TaskView[], task: TaskView, since: string): { comment: CommentView; text: string }[] {
  const out: { comment: CommentView; text: string }[] = [];
  for (const host of tasks) {
    for (const comment of host.comments) {
      if (comment.createdAt <= since || !isOwnerComment(comment)) continue;
      const text = ownerAnswerFor(comment.body, task.key, host.id === task.id);
      if (text !== null) out.push({ comment, text });
    }
  }
  return out.sort((a, b) => a.comment.createdAt.localeCompare(b.comment.createdAt));
}

// Todo cards of the inbox project the handoff has not sorted yet.
function untriagedInbox(s: ChainSnapshot): TaskView[] {
  const inbox = s.chain.inbox?.toUpperCase();
  if (!inbox) return [];
  return s.tasks.filter((t) => t.prefix.toUpperCase() === inbox && t.status === "todo" && t.id !== s.home?.id && !s.inboxTriaged.has(t.id));
}

export interface DeferredItem {
  task: TaskView;
  kind: "executor" | "reviewer";
  reason: string;
}

/**
 * A run that was no work on its task (PLG-37): the provider refused for its usage limit, or the
 * launch itself failed. It does not count against runsPerTaskPerDay; the two-failures rules still
 * see it, so a task is not retried without end.
 */
export function wasNoWork(run: RelayRun): boolean {
  if (isLimitRefusal(run)) return true;
  return run.outcome === "failed" && (run.detail ?? "").startsWith("запуск не удался");
}

// Runs of a role on a task today that count against runsPerTaskPerDay.
function dayRuns(s: ChainSnapshot, taskId: string, role: "executor" | "reviewer"): number {
  const tz = s.chain.workHours?.timezone ?? "UTC";
  const today = dayKey(s.now, tz);
  return s.runsToday.filter((r) => r.taskId === taskId && r.role === role && dayKey(r.startedAt, tz) === today && !wasNoWork(r)).length;
}

/** Why the queue will not start a reviewer on this task today (runsPerTaskPerDay), or null. */
export function reviewerDayLimit(s: ChainSnapshot, taskId: string): string | null {
  const limit = s.chain.limits.runsPerTaskPerDay;
  const started = dayRuns(s, taskId, "reviewer");
  return started >= limit ? `запусков проверяющего сегодня ${started} из ${limit}` : null;
}

/**
 * Why the queue will not start an executor on this task today, or null: runsPerTaskPerDay is used
 * up, or two executor runs failed today (twoFailures, again tomorrow). One rule for the queue, the
 * handoff's choice and the waiting choice (PLG-30). Refusals and launch errors are not counted
 * against the limit (wasNoWork), but they are failures.
 */
export function executorDayLimit(s: ChainSnapshot, taskId: string): string | null {
  const runs = s.runsToday.filter((r) => r.taskId === taskId && r.role === "executor");
  const limit = s.chain.limits.runsPerTaskPerDay;
  const started = dayRuns(s, taskId, "executor");
  if (started >= limit) return `запусков исполнителя сегодня ${started} из ${limit}`;
  if (runs.filter((r) => r.outcome === "failed").length >= 2) return "два запуска исполнителя сегодня не удались";
  return null;
}

export function buildQueue(
  s: ChainSnapshot,
  options: { exclude?: ReadonlySet<string>; awaitingOwner?: ReadonlySet<string>; deferred?: DeferredItem[] } = {},
): QueueItem[] {
  const unsorted = new Set(untriagedInbox(s).map((t) => t.id));
  const { chain, config } = s;
  const label = (key: LabelKey) => labelName(config, key);
  const has = (task: TaskView, key: LabelKey) => task.labels.includes(label(key));
  const resumes = new Map(s.resumes.map((r) => [r.taskId, r]));
  const reviewed = (task: TaskView) => {
    const since = inReviewSince(task);
    const runs = [...(s.taskRuns.get(task.id) ?? []), ...s.openRuns.filter((r) => r.taskId === task.id)];
    // A failed review (launch error, crash) is not a review: the queue retries it, twice at most.
    return runs.some((r) => r.role === "reviewer" && r.startedAt >= since && r.outcome !== "failed");
  };
  const items: QueueItem[] = [];
  for (const task of s.tasks) {
    if (task.id === s.home?.id || options.exclude?.has(task.id) || unsorted.has(task.id)) continue;
    if (!chain.projects.some((p) => p.toUpperCase() === task.prefix.toUpperCase())) continue;
    if (has(task, "epic")) continue; // epics get a lead in stage 4
    if (task.status === "in_review") {
      // Owner's attention is the labels approve, owner and question (owner-zones).
      if (has(task, "approve") || has(task, "owner") || has(task, "question") || options.awaitingOwner?.has(task.id) || reviewed(task)) continue;
      const reviewerLimit = reviewerDayLimit(s, task.id);
      if (reviewerLimit) {
        options.deferred?.push({ task, kind: "reviewer", reason: reviewerLimit });
        continue;
      }
      items.push({ task, kind: "reviewer", group: 2, resume: null });
      continue;
    }
    if (task.status !== "todo" || has(task, "question") || has(task, "owner") || isBlocked(task, has)) continue;
    const executorLimit = executorDayLimit(s, task.id);
    if (executorLimit) {
      options.deferred?.push({ task, kind: "executor", reason: executorLimit });
      continue;
    }
    const resume = resumes.get(task.id) ?? null;
    const group = has(task, "urgent") ? 1 : resume ? 3 : 4;
    items.push({ task, kind: "executor", group, resume });
  }
  const resumeAt = (item: QueueItem) => item.resume?.createdAt ?? "";
  return items.sort((a, b) => {
    if (a.group !== b.group) return a.group - b.group;
    if (a.group === 1) return a.task.createdAt.localeCompare(b.task.createdAt);
    if (a.group === 2) return inReviewSince(a.task).localeCompare(inReviewSince(b.task));
    if (a.group === 3) return resumeAt(a).localeCompare(resumeAt(b));
    const firstA = a.task.id === s.state.firstTaskId ? 0 : 1;
    const firstB = b.task.id === s.state.firstTaskId ? 0 : 1;
    if (firstA !== firstB) return firstA - firstB;
    const rank = priorityRank(a.task.priority) - priorityRank(b.task.priority);
    if (rank !== 0) return rank;
    if (a.task.position !== b.task.position) return a.task.position - b.task.position;
    return a.task.createdAt.localeCompare(b.task.createdAt);
  });
}
