// Fork tests (FORK.md): relay decider and queue, design/README.md §20.
// Numbers in test names are the rows of §20.
import { describe, expect, it } from "vitest";
import { parseRelayConfig, stripJsonComments, type ChainConfig, type RelayConfig } from "../server/relay/config";
import { choosePreset } from "../server/relay/choose";
import { buildQueue, decide, pickReviewPreset, type DeferredItem } from "../server/relay/decide";
import type { Action, ChainSnapshot, CommentView, LiveAgent, TaskView } from "../server/relay/model";
import { handoffInstructions, isOwnerYes, ownerAnswerFor, ownerReplyText, parseBacklogPicks, parseFirstChoice, parseSuggestion, parseVerdict, REPORT_REQUEST, VERDICT_REQUEST } from "../server/relay/prompts";
import type { RelayRun, ResumeRow } from "../server/relay/state";
import { dayKey, inWorkHours } from "../server/relay/time";

const NOW = Date.parse("2026-12-26T10:00:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const MIN = 60_000;

function config(chainPatch: Record<string, unknown> = {}, top: Record<string, unknown> = {}): RelayConfig {
  const parsed = parseRelayConfig(
    JSON.stringify({
      version: 1,
      notifyCommand: ["notify", "{taskKey}", "{message}"],
      maxAgents: 3,
      urgentExtra: 1,
      ...top,
      chains: [
        {
          id: "factory",
          mode: "live",
          projects: ["PLG"],
          homeTask: "PLG-1",
          handoff: { preset: "Handoff", fallbackPreset: "Handoff B" },
          executors: { PLG: { preset: "Dev", fallbackPreset: "Dev B", reviewPresets: ["Review Codex", "Review Claude"] } },
          ...chainPatch,
        },
      ],
    }),
  );
  if (parsed.status !== "ok") throw new Error(parsed.status === "invalid" ? parsed.error : "missing");
  return parsed.config;
}

let seq = 0;
function task(key: string, patch: Partial<TaskView> = {}): TaskView {
  seq += 1;
  return {
    id: `t-${key}`,
    key,
    prefix: key.split("-")[0]!,
    title: `Task ${key}`,
    status: "todo",
    priority: "none",
    position: seq,
    createdAt: iso(60 * MIN - seq * 1000),
    updatedAt: iso(30 * MIN),
    labels: [],
    stopped: false,
    threads: [],
    comments: [],
    ...patch,
  };
}

function comment(patch: Partial<CommentView> & Pick<CommentView, "body">): CommentView {
  seq += 1;
  return { id: `c-${seq}`, kind: "agent", authorName: "agent", threadId: null, createdAt: iso(MIN), ...patch };
}

function run(patch: Partial<RelayRun> & Pick<RelayRun, "role" | "taskId">): RelayRun {
  seq += 1;
  return {
    id: `r-${seq}`,
    chainId: "factory",
    agentId: `a-${seq}`,
    workspaceId: `w-${seq}`,
    presetName: patch.role === "handoff" ? "Handoff" : patch.role === "reviewer" ? "Review Codex" : "Dev",
    provider: patch.role === "reviewer" ? "codex" : "claude",
    attempt: 1,
    reason: null,
    startedAt: iso(20 * MIN),
    endedAt: null,
    outcome: null,
    detail: null,
    reportCommentId: null,
    suggestion: null,
    headBefore: null,
    turns: 0,
    lastTurn: null,
    lastTurnAt: null,
    lastError: null,
    lastMessage: null,
    nudgeTurns: null,
    handedOffTo: null,
    ...patch,
  };
}

const agent = (id: string, status = "running", patch: Partial<LiveAgent> = {}): LiveAgent => ({
  id,
  status,
  pendingPermissionIds: [],
  provider: "claude",
  workspaceId: null,
  updatedAt: iso(MIN),
  ...patch,
});

const home = () => task("PLG-1", { status: "backlog", title: "Home" });

function snap(patch: Partial<ChainSnapshot> & { tasks?: TaskView[]; cfg?: RelayConfig } = {}): ChainSnapshot {
  const cfg = patch.cfg ?? config();
  const tasks = patch.tasks ?? [];
  const h = patch.home === undefined ? tasks.find((t) => t.key === "PLG-1") ?? home() : patch.home;
  const all = h && !tasks.some((t) => t.id === h.id) ? [...tasks, h] : tasks;
  return {
    now: NOW,
    config: cfg,
    chain: cfg.chains[0] as ChainConfig,
    state: { chainId: "factory", asleepSince: null, firstTaskId: null, planMtimeSeen: null, lastJournal: null, refillSeen: null, ownerSeen: "2026-01-01T00:00:00.000Z", paused: null, pausedAt: null, pausedBy: null },
    home: h,
    live: new Map(),
    openRuns: [],
    runsToday: [],
    taskRuns: new Map(),
    resumes: [],
    unhandedReports: [],
    boardWorkingElsewhere: 0,
    planMtime: null,
    inboxTriaged: new Set(),
    presets: [
      { id: "p-dev", name: "Dev", providerId: "claude", fallbackPresetIds: ["p-dev-b"], environmentKind: "new-worktree" },
      { id: "p-dev-b", name: "Dev B", providerId: "codex", fallbackPresetIds: [], environmentKind: "new-worktree" },
      { id: "p-folder", name: "Folder Dev", providerId: "claude", fallbackPresetIds: [], environmentKind: "project-default" },
      { id: "p-rc", name: "Review Codex", providerId: "codex", fallbackPresetIds: [] },
      { id: "p-rl", name: "Review Claude", providerId: "claude", fallbackPresetIds: [] },
      { id: "p-h", name: "Handoff", providerId: "claude", fallbackPresetIds: [] },
      { id: "p-hb", name: "Handoff B", providerId: "codex", fallbackPresetIds: [] },
    ],
    reviewHeads: new Map(),
    dryRun: false,
    ...patch,
    tasks: all,
  } as ChainSnapshot;
}

// The pass summary (for `relay status`) closes every decision; tests read the rest.
const kinds = (actions: Action[]) => actions.filter((a) => a.kind !== "summary").map((a) => a.kind);
const of = <K extends Action["kind"]>(actions: Action[], kind: K) => actions.filter((a): a is Extract<Action, { kind: K }> => a.kind === kind);

describe("relay: parsing the lines the code reads (§19)", () => {
  it("reads «Предлагаю следующим», «Первой», «Вердикт» tolerantly", () => {
    expect(parseSuggestion("Сделано.\n**Предлагаю следующим: plg-7 — нужен API**")).toEqual({ key: "PLG-7", why: "нужен API" });
    expect(parseSuggestion("Предлагаю следующим: нет")).toEqual({ key: null, why: "" });
    expect(parseSuggestion("без строки")).toBeNull();
    expect(parseFirstChoice("Разобрал.\nПервой: PLG-12 — срочно для релиза")).toEqual({ key: "PLG-12", why: "срочно для релиза" });
    expect(parseFirstChoice("Первой: нет — всё ждёт владельца")).toEqual({ key: null, why: "всё ждёт владельца" });
    expect(parseFirstChoice("первой будет PLG-3")).toBeNull();
    expect(parseVerdict("Проверил.\nВердикт: принято")?.verdict).toBe("accepted");
    expect(parseVerdict("- тест падает\nВердикт: вернуть")?.verdict).toBe("returned");
    expect(parseVerdict("Вердикт: приемка владельца — видят пользователи")).toEqual({ verdict: "owner", why: "видят пользователи" });
    expect(parseVerdict("Вердикт принят?")).toBeNull();
  });

  it("recognises the owner's «да» (decision 9)", () => {
    for (const yes of ["да", "Да, всё ок", "ок", "OK.", "принято", "одобряю", "approve"]) expect(isOwnerYes(yes)).toBe(true);
    for (const no of ["дальше так нельзя", "окно не то", "нет", "поправь тест"]) expect(isOwnerYes(no)).toBe(false);
  });

  it("reads relay.json with comments and checks executors per project", () => {
    expect(stripJsonComments('{"a": "//not", // c\n "b": 1 /* x */}')).toBe('{"a": "//not", \n "b": 1 }');
    const bad = parseRelayConfig(JSON.stringify({ version: 1, chains: [{ id: "x", projects: ["DST"], homeTask: "DST-1", handoff: { preset: "H" }, executors: {} }] }));
    expect(bad.status).toBe("invalid");
    const ok = config();
    expect(ok.chains[0]!.concurrency).toBe(1);
    expect(ok.chains[0]!.limits.maxReworks).toBe(2);
    expect(ok.skills.executor).toBe("relay-executor");
  });

  it("knows working hours and the day in the chain's zone", () => {
    const hours = { timezone: "Europe/Moscow", days: [1, 2, 3, 4, 5], from: "08:00", to: "23:00" };
    expect(inWorkHours(Date.parse("2026-12-25T10:00:00Z"), hours)).toBe(true); // Fri 13:00 MSK
    expect(inWorkHours(Date.parse("2026-12-26T10:00:00Z"), hours)).toBe(false); // Saturday
    expect(inWorkHours(Date.parse("2026-12-25T21:30:00Z"), hours)).toBe(false); // 00:30 MSK
    expect(dayKey("2026-12-25T22:30:00Z", "Europe/Moscow")).toBe("2026-12-26");
  });
});

describe("relay: executor runs", () => {
  it("1: the executor reported and set In Review → run closed with the report", () => {
    const r = run({ role: "executor", taskId: "t-PLG-5" });
    const t = task("PLG-5", { status: "in_review", comments: [comment({ threadId: r.agentId, createdAt: iso(5 * MIN), body: "Сделано.\nПредлагаю следующим: PLG-6 — следующий шаг" })] });
    const actions = decide(snap({ tasks: [t], openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!, "idle")]]) }));
    const closeRun = of(actions, "closeRun")[0]!;
    expect(closeRun).toMatchObject({ runId: r.id, outcome: "reported", suggestion: "PLG-6 — следующий шаг" });
    expect(closeRun.reportCommentId).toBe(t.comments[0]!.id);
  });

  it("1: an unread report brings the handoff, and the closed task's review waits for the next pass", () => {
    const report = run({ role: "executor", taskId: "t-PLG-5", endedAt: iso(MIN), outcome: "reported" });
    const actions = decide(snap({ tasks: [task("PLG-5", { status: "in_review" })], unhandedReports: [report] }));
    expect(of(actions, "launchHandoff")[0]).toMatchObject({ presetName: "Handoff", reportRunIds: [report.id] });
    expect(of(actions, "launchReviewer")).toHaveLength(1);
  });

  it("1a: Done set by the executor goes back to In Review", () => {
    const r = run({ role: "executor", taskId: "t-PLG-5" });
    const t = task("PLG-5", { status: "done", comments: [comment({ kind: "system", body: `Status changed to Done by agent (${r.agentId})` })] });
    const actions = decide(snap({ tasks: [t], openRuns: [r] }));
    expect(of(actions, "setStatus")[0]).toMatchObject({ taskId: t.id, status: "in_review" });
    expect(of(actions, "comment")[0]!.body).toContain("Done ставит проверяющий");
    // Done by the owner stays Done.
    const byOwner = task("PLG-5", { status: "done", comments: [comment({ kind: "system", body: "Status changed to Done by You" })] });
    expect(of(decide(snap({ tasks: [byOwner], openRuns: [r] })), "setStatus")).toHaveLength(0);
  });

  it("2: a question to the owner closes the run; nothing else to do → sleep, only in the feed (§19d)", () => {
    const r = run({ role: "executor", taskId: "t-PLG-5" });
    const t = task("PLG-5", { status: "on_hold", labels: ["question"] });
    const first = decide(snap({ tasks: [t], openRuns: [r] }));
    expect(of(first, "closeRun")[0]!.outcome).toBe("question");
    const asleep = decide(snap({ tasks: [t] }));
    expect(of(asleep, "chainState")[0]!.patch.asleepSince).toBeTruthy();
    expect(of(asleep, "notify")).toHaveLength(0);
    expect(of(asleep, "journal").some((j) => j.event === "sleep")).toBe(true);
  });

  it("3, 3a: waiting for a permission (or a question tool) → one notice per request, no second agent", () => {
    const r = run({ role: "executor", taskId: "t-PLG-5" });
    const t = task("PLG-5", { status: "in_progress" });
    const actions = decide(
      snap({ tasks: [t, task("PLG-6")], openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!, "idle", { pendingPermissionIds: ["perm-1"] })]]) }),
    );
    expect(of(actions, "notify")[0]!.onceKey).toBe("notify:permission:perm-1");
    expect(of(actions, "launchExecutor")).toHaveLength(0);
  });

  const retryResume = (note = "quota exceeded"): ResumeRow => ({ taskId: "t-PLG-5", reason: "retry", workspaceId: "w-1", reportCommentId: null, note, createdAt: iso(MIN) });

  it("4: a failed turn → back to Todo with a retry record; the queue retries once on the fallback; a second failure → Todo, tomorrow, digest", () => {
    const r = run({ role: "executor", taskId: "t-PLG-5", lastTurn: "failed", lastError: "quota exceeded" });
    const t = task("PLG-5", { status: "in_progress" });
    const first = decide(snap({ tasks: [t], openRuns: [r] }));
    expect(of(first, "closeRun")[0]!.outcome).toBe("failed");
    expect(of(first, "setStatus")[0]).toMatchObject({ taskId: t.id, status: "todo" });
    expect(of(first, "putResume")[0]!.resume).toMatchObject({ reason: "retry", workspaceId: r.workspaceId, note: "quota exceeded" });
    expect(of(first, "launchExecutor")).toHaveLength(0); // never inline: limits apply
    const retry = decide(snap({ tasks: [task("PLG-5")], resumes: [retryResume()] }));
    expect(of(retry, "launchExecutor")[0]).toMatchObject({ taskId: t.id, presetName: "Dev B", attempt: 2, reason: "retry", retryError: "quota exceeded" });
    const second = decide(snap({ tasks: [t], openRuns: [{ ...r, attempt: 2 }] }));
    expect(of(second, "launchExecutor")).toHaveLength(0);
    expect(of(second, "setStatus")[0]).toMatchObject({ status: "todo" });
    expect(of(second, "setStatus")[0]!.addLabels).toBeUndefined();
    expect(of(second, "notify").map((n) => n.channel)).toEqual(["digest"]);
    const failedToday = [run({ role: "executor", taskId: t.id, outcome: "failed", endedAt: iso(MIN) }), run({ role: "executor", taskId: t.id, outcome: "failed", endedAt: iso(MIN), attempt: 2 })];
    expect(of(decide(snap({ tasks: [task("PLG-5")], runsToday: failedToday })), "launchExecutor")).toHaveLength(0);
  });

  it("4: without a chain fallback the retry takes the preset's own quota fallback", () => {
    const cfg = config({ executors: { PLG: { preset: "Dev", reviewPresets: [] } } });
    expect(of(decide(snap({ cfg, tasks: [task("PLG-5")], resumes: [retryResume()] })), "launchExecutor")[0]!.presetName).toBe("Dev B");
  });

  it("4: a retry obeys concurrency, maxAgents, hours and runsPerTaskPerDay (review blocker 2)", () => {
    const resumes = [retryResume()];
    const tasks = [task("PLG-5")];
    expect(of(decide(snap({ tasks, resumes, cfg: config({ concurrency: 0 }) })), "launchExecutor")).toHaveLength(0);
    expect(of(decide(snap({ tasks, resumes, cfg: config({}, { maxAgents: 0 }) })), "launchExecutor")).toHaveLength(0);
    const night = config({ workHours: { timezone: "UTC", from: "20:00", to: "21:00" } });
    expect(of(decide(snap({ tasks, resumes, cfg: night })), "launchExecutor")).toHaveLength(0);
    const used = [run({ role: "executor", taskId: "t-PLG-5", endedAt: iso(MIN), outcome: "failed", startedAt: iso(2 * MIN) })];
    expect(of(decide(snap({ tasks, resumes, runsToday: used, cfg: config({ limits: { runsPerTaskPerDay: 1 } }) })), "launchExecutor")).toHaveLength(0);
  });

  it("5: upstream Stopped (nudge did not help) → run stuck, comment, one notice, slot free", () => {
    const r = run({ role: "executor", taskId: "t-PLG-5" });
    const actions = decide(snap({ tasks: [task("PLG-5", { status: "in_progress", stopped: true }), task("PLG-6")], openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!, "idle")]]) }));
    expect(of(actions, "closeRun")[0]!.outcome).toBe("stuck");
    expect(of(actions, "notify")).toHaveLength(1);
    expect(of(actions, "launchHandoff")).toHaveLength(0); // the report is read on the next pass
  });

  it("6: a turn ended without a status → after the grace period one «отчитайся» and nudged_at", () => {
    const r = run({ role: "executor", taskId: "t-PLG-5", lastTurn: "completed", lastTurnAt: iso(3 * MIN), turns: 1 });
    const t = task("PLG-5", { status: "in_progress" });
    const live = new Map([[r.agentId!, agent(r.agentId!, "idle")]]);
    const send = of(decide(snap({ tasks: [t], openRuns: [r], live })), "send")[0]!;
    expect(send).toMatchObject({ agentId: r.agentId, text: REPORT_REQUEST, onceKey: `report-request:${r.id}`, nudgeTaskId: t.id });
    const early = decide(snap({ tasks: [t], openRuns: [{ ...r, lastTurnAt: iso(30_000) }], live }));
    expect(of(early, "send")).toHaveLength(0);
  });

  it("13: the owner stopped the turn → canceled, slot free", () => {
    const r = run({ role: "executor", taskId: "t-PLG-5", lastTurn: "canceled" });
    expect(of(decide(snap({ tasks: [task("PLG-5", { status: "in_progress" })], openRuns: [r] })), "closeRun")[0]!.outcome).toBe("canceled");
  });

  it("14: after a restart, runs whose agents are gone close by the task status", () => {
    const reported = run({ role: "executor", taskId: "t-PLG-5" });
    const silent = run({ role: "executor", taskId: "t-PLG-6" });
    const actions = decide(snap({ tasks: [task("PLG-5", { status: "in_review" }), task("PLG-6", { status: "in_progress" })], openRuns: [reported, silent] }));
    expect(of(actions, "closeRun").map((a) => [a.runId, a.outcome])).toEqual([
      [reported.id, "reported"],
      [silent.id, "silent"],
    ]);
  });
});

describe("relay: queue, limits and sleep", () => {
  it("7: a sleeping chain wakes when work appears", () => {
    const asleep = { chainId: "factory", asleepSince: iso(60 * MIN), firstTaskId: null, planMtimeSeen: null, lastJournal: null, refillSeen: null };
    const actions = decide(snap({ tasks: [task("PLG-5")], state: asleep }));
    expect(of(actions, "launchExecutor")).toHaveLength(1);
    expect(of(actions, "chainState").some((a) => a.patch.asleepSince === null)).toBe(true);
  });

  it("8: a free slot and a non-empty queue → executor without a handoff", () => {
    const actions = decide(snap({ tasks: [task("PLG-5")] }));
    expect(of(actions, "launchHandoff")).toHaveLength(0);
    expect(of(actions, "launchExecutor")[0]).toMatchObject({ taskId: "t-PLG-5", presetName: "Dev", reason: "queue" });
  });

  it("9: outside working hours, daily limit, maxAgents → pause, no launch", () => {
    const night = config({ workHours: { timezone: "UTC", days: [1, 2, 3, 4, 5, 6, 7], from: "12:00", to: "18:00" } });
    const hours = decide(snap({ cfg: night, tasks: [task("PLG-5")] }));
    expect(of(hours, "launchExecutor")).toHaveLength(0);
    expect(of(hours, "notify")).toHaveLength(0);
    expect(of(hours, "journal").some((a) => a.text.includes("нерабочие часы"))).toBe(true);

    const limited = config({ limits: { launchesPerDay: 1 } });
    const spent = decide(snap({ cfg: limited, tasks: [task("PLG-5")], runsToday: [run({ role: "executor", taskId: "t-PLG-9", endedAt: iso(MIN) })] }));
    expect(of(spent, "launchExecutor")).toHaveLength(0);
    expect(of(spent, "notify")).toHaveLength(0);
    expect(of(spent, "journal").some((j) => j.onceKey?.includes("pause:launches"))).toBe(true);

    const full = decide(snap({ tasks: [task("PLG-5")], boardWorkingElsewhere: 3 }));
    expect(of(full, "launchExecutor")).toHaveLength(0);
  });

  it("16: an agent on a chain task started outside the relay counts as working", () => {
    const busy = task("PLG-5", { status: "in_progress", threads: [{ threadId: "manual", liveStatus: "working", workspaceId: null, presetName: "Dev", attachedAt: iso(MIN) }] });
    const actions = decide(snap({ tasks: [busy, task("PLG-6")], live: new Map([["manual", agent("manual")]]) }));
    expect(of(actions, "launchExecutor")).toHaveLength(0);
  });

  it("17, 18: concurrency is read each pass; two free slots take two of three", () => {
    const two = config({ concurrency: 2 });
    const actions = decide(snap({ cfg: two, tasks: [task("PLG-5"), task("PLG-6"), task("PLG-7")] }));
    expect(of(actions, "launchExecutor").map((a) => a.taskId)).toEqual(["t-PLG-5", "t-PLG-6"]);
    // Lowered below the number at work: nobody is stopped, nobody new starts.
    const r1 = run({ role: "executor", taskId: "t-PLG-5" });
    const r2 = run({ role: "executor", taskId: "t-PLG-6" });
    const live = new Map([r1, r2].map((r) => [r.agentId!, agent(r.agentId!)]));
    const lowered = decide(snap({ tasks: [task("PLG-5", { status: "in_progress" }), task("PLG-6", { status: "in_progress" }), task("PLG-7")], openRuns: [r1, r2], live }));
    expect(kinds(lowered)).not.toContain("launchExecutor");
    expect(of(lowered, "closeRun")).toHaveLength(0);
  });

  it("22, 23: an urgent bug may take a slot over the limits, at most urgentExtra of them", () => {
    const r = run({ role: "executor", taskId: "t-PLG-5" });
    const live = new Map([[r.agentId!, agent(r.agentId!)]]);
    const tasks = [task("PLG-5", { status: "in_progress" }), task("PLG-6", { labels: ["urgent", "bug"] }), task("PLG-7")];
    const actions = decide(snap({ tasks, openRuns: [r], live, boardWorkingElsewhere: 2 }));
    expect(of(actions, "launchExecutor").map((a) => [a.taskId, a.urgent])).toEqual([["t-PLG-6", true]]);

    const u = run({ role: "executor", taskId: "t-PLG-6" });
    const live2 = new Map([r, u].map((x) => [x.agentId!, agent(x.agentId!)]));
    const second = decide(snap({ tasks: [task("PLG-5", { status: "in_progress" }), task("PLG-6", { status: "in_progress" }), task("PLG-8", { labels: ["urgent"] })], openRuns: [r, u], live: live2 }));
    expect(of(second, "launchExecutor")).toHaveLength(0);
  });

  it("24: queue order — urgent → reviews → continuations → «Первой» → priority → board order", () => {
    const resume: ResumeRow = { taskId: "t-PLG-4", reason: "rework", workspaceId: "w-x", reportCommentId: null, note: null, createdAt: iso(MIN) };
    const s = snap({
      tasks: [
        task("PLG-2", { priority: "high" }),
        task("PLG-3", { priority: "low" }),
        task("PLG-4", { labels: ["rework"] }),
        task("PLG-5", { status: "in_review" }),
        task("PLG-6", { labels: ["urgent"] }),
        task("PLG-7", { priority: "none" }),
        task("PLG-8", { labels: ["question"] }),
        task("PLG-9", { labels: ["epic"] }),
      ],
      resumes: [resume],
      state: { chainId: "factory", asleepSince: null, firstTaskId: "t-PLG-7", planMtimeSeen: null, lastJournal: null, refillSeen: null },
    });
    expect(buildQueue(s).map((i) => `${i.task.key}:${i.kind}`)).toEqual([
      "PLG-6:executor",
      "PLG-5:reviewer",
      "PLG-4:executor",
      "PLG-7:executor",
      "PLG-2:executor",
      "PLG-3:executor",
    ]);
  });

  it("runsPerTaskPerDay keeps a task from going round in circles", () => {
    const today = [1, 2, 3].map(() => run({ role: "executor", taskId: "t-PLG-5", endedAt: iso(MIN), outcome: "failed" }));
    expect(buildQueue(snap({ tasks: [task("PLG-5")], runsToday: today }))).toHaveLength(0);
  });

  it("68: the home task is a service task in Backlog, never On Hold", () => {
    for (const status of ["in_progress", "on_hold", "todo", "in_review"] as const) {
      const actions = decide(snap({ tasks: [task("PLG-1", { status, title: "Home" })] }));
      expect(of(actions, "setStatus")[0]).toMatchObject({ taskId: "t-PLG-1", status: "backlog" });
      expect(of(actions, "journal").some((j) => j.event === "status" && j.text.includes("Backlog"))).toBe(true);
    }
    expect(of(decide(snap({ tasks: [task("PLG-1", { status: "backlog", title: "Home" })] })), "setStatus")).toHaveLength(0);
  });

  it("missing home does nothing but one journal line", () => {
    expect(kinds(decide(snap({ tasks: [task("PLG-5")], home: null })))).toEqual(["journal"]);
  });

});

describe("relay: handoff", () => {
  const live = (r: RelayRun, status = "idle") => new Map([[r.agentId!, agent(r.agentId!, status)]]);

  it("10: «Первой: нет» and an empty queue → choice recorded, agent archived, sleep", () => {
    const r = run({ role: "handoff", taskId: "t-PLG-1", lastTurn: "completed", turns: 1, lastMessage: "Смотрел план.\nПервой: нет — всё ждёт владельца" });
    const actions = decide(snap({ openRuns: [r], live: live(r) }));
    expect(of(actions, "closeRun")[0]).toMatchObject({ outcome: "choice", suggestion: "нет" });
    // The handoff's service workspace is not needed after its answer.
    expect(of(actions, "archiveAgent")[0]).toMatchObject({ agentId: r.agentId, archiveOwnWorkspace: true });
  });

  it("12: a valid choice goes first; an unfit one is ignored with a journal line", () => {
    const ok = run({ role: "handoff", taskId: "t-PLG-1", lastTurn: "completed", lastMessage: "Первой: PLG-7 — разблокирует релиз" });
    const tasks = [task("PLG-5", { priority: "high" }), task("PLG-7"), task("PLG-8", { status: "done" })];
    const good = decide(snap({ tasks, openRuns: [ok], live: live(ok) }));
    expect(of(good, "chainState").find((a) => "firstTaskId" in a.patch)!.patch.firstTaskId).toBe("t-PLG-7");
    const bad = run({ ...ok, id: "r-bad", lastMessage: "Первой: PLG-8" });
    const unfit = decide(snap({ tasks, openRuns: [bad], live: live(bad) }));
    expect(of(unfit, "journal").some((a) => a.text.includes("не подходит"))).toBe(true);
    expect(of(unfit, "chainState").find((a) => "firstTaskId" in a.patch)!.patch.firstTaskId).toBeNull();
  });

  it("11: the handoff failed → one retry on its fallback; failed again → notice", () => {
    const r = run({ role: "handoff", taskId: "t-PLG-1", lastTurn: "failed", lastError: "boom" });
    const first = decide(snap({ openRuns: [r] }));
    expect(of(first, "launchHandoff")[0]).toMatchObject({ presetName: "Handoff B", attempt: 2, retryOfRunId: r.id });
    const second = decide(snap({ openRuns: [{ ...r, attempt: 2 }] }));
    expect(of(second, "launchHandoff")).toHaveLength(0);
    expect(of(second, "notify")).toHaveLength(1);
  });

  it("11: a handoff silent past the timeout counts as failed", () => {
    const r = run({ role: "handoff", taskId: "t-PLG-1", startedAt: iso(20 * MIN) });
    expect(of(decide(snap({ openRuns: [r], live: live(r, "running") })), "closeRun")[0]!.outcome).toBe("failed");
  });

  it("25: while the handoff works, ordinary executors wait; urgent bugs and reviews start", () => {
    const r = run({ role: "handoff", taskId: "t-PLG-1", startedAt: iso(MIN) });
    const tasks = [task("PLG-5"), task("PLG-6", { labels: ["urgent"] }), task("PLG-7", { status: "in_review" })];
    const actions = decide(snap({ cfg: config({ concurrency: 3 }), tasks, openRuns: [r], live: live(r, "running") }));
    expect(of(actions, "launchExecutor").map((a) => a.taskId)).toEqual(["t-PLG-6"]);
    expect(of(actions, "launchReviewer").map((a) => a.taskId)).toEqual(["t-PLG-7"]);
  });

  it("the plan file changed → a handoff", () => {
    const actions = decide(snap({ cfg: config({ planFile: "/tmp/PLAN.md" }), planMtime: 42 }));
    expect(of(actions, "launchHandoff")[0]!.planMtime).toBe(42);
  });
});

describe("relay: review in In Review (§14)", () => {
  const reviewerRun = (patch: Partial<RelayRun> = {}) => run({ role: "reviewer", taskId: "t-PLG-5", ...patch });
  const inReview = (comments: CommentView[] = [], patch: Partial<TaskView> = {}) =>
    task("PLG-5", { status: "in_review", comments: [comment({ kind: "system", body: "Status changed to In Review by agent (a-x)", createdAt: iso(30 * MIN) }), ...comments], ...patch });

  it("26, 26a: any task in In Review gets a reviewer of another provider, in the executor's workspace", () => {
    const exec = run({ role: "executor", taskId: "t-PLG-5", endedAt: iso(25 * MIN), outcome: "reported", provider: "claude", workspaceId: "w-exec", reportCommentId: "c-rep" });
    const actions = decide(snap({ tasks: [inReview()], taskRuns: new Map([["t-PLG-5", [exec]]]) }));
    expect(of(actions, "launchReviewer")[0]).toMatchObject({ taskId: "t-PLG-5", presetName: "Review Codex", executorWorkspaceId: "w-exec", reportCommentId: "c-rep", round: 1 });
    const fromCodex = decide(snap({ tasks: [inReview()], taskRuns: new Map([["t-PLG-5", [{ ...exec, provider: "codex" }]]]) }));
    expect(of(fromCodex, "launchReviewer")[0]!.presetName).toBe("Review Claude");
    expect(pickReviewPreset(["Only"], "claude", () => ({ providerId: "claude" }))).toBe("Only");
  });

  it("26b: no review presets → an error in the feed and the digest, never the owner's acceptance", () => {
    const cfg = config({ executors: { PLG: { preset: "Dev", reviewPresets: [] } } });
    const actions = decide(snap({ cfg, tasks: [inReview()] }));
    expect(of(actions, "ownerAcceptance")).toHaveLength(0);
    expect(of(actions, "setStatus")).toHaveLength(0);
    expect(of(actions, "notify").map((n) => n.channel)).toEqual(["digest"]);
  });

  it("27: «Вердикт: принято» → Done, reviewer archived but not the executor's workspace", () => {
    const r = reviewerRun();
    const t = inReview([comment({ threadId: r.agentId, body: "Тесты 40/40.\nВердикт: принято" })]);
    const actions = decide(snap({ tasks: [t], openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!, "idle")]]) }));
    expect(of(actions, "closeRun")[0]!.outcome).toBe("accepted");
    expect(of(actions, "setStatus")[0]).toMatchObject({ status: "done", removeLabels: ["rework"] });
    expect(of(actions, "archiveAgent")[0]!.archiveOwnWorkspace).toBe(false);
  });

  it("27a: «приёмка владельца» → approve and one notice; then «да» → Done, remarks → rework, label removed → Done", () => {
    const r = reviewerRun();
    const t = inReview([comment({ threadId: r.agentId, body: "Вердикт: приёмка владельца — видят пользователи" })]);
    const actions = decide(snap({ tasks: [t], openRuns: [r] }));
    expect(of(actions, "setStatus")[0]!.addLabels).toEqual(["approve"]);
    expect(of(actions, "notify")).toEqual([expect.objectContaining({ channel: "decision", message: expect.stringContaining("«Task PLG-5» (PLG-5): проверяющий просит вашей приёмки") })]);

    const done = { ...r, endedAt: iso(10 * MIN), outcome: "owner" as const, startedAt: iso(20 * MIN) };
    const runs = new Map([["t-PLG-5", [done]]]);
    const yes = decide(snap({ tasks: [inReview([comment({ kind: "user", authorName: "You", body: "Да", createdAt: iso(MIN) })], { labels: ["approve"] })], taskRuns: runs }));
    expect(of(yes, "setStatus")[0]).toMatchObject({ status: "done" });
    const remarks = decide(snap({ tasks: [inReview([comment({ kind: "user", authorName: "You", body: "Кнопка не та", createdAt: iso(MIN) })], { labels: ["approve"] })], taskRuns: runs }));
    expect(of(remarks, "setStatus")[0]).toMatchObject({ status: "todo", addLabels: ["rework"], removeLabels: ["approve"] });
    expect(of(remarks, "putResume")[0]!.resume.reason).toBe("owner-rework");
    const removed = decide(snap({ tasks: [inReview()], taskRuns: runs }));
    expect(of(removed, "setStatus")[0]).toMatchObject({ status: "done" });
    const waiting = decide(snap({ tasks: [inReview([], { labels: ["approve"] })], taskRuns: runs }));
    expect(of(waiting, "setStatus")).toHaveLength(0);
    expect(of(waiting, "launchReviewer")).toHaveLength(0);
  });

  it("28: «Вердикт: вернуть» → Todo + rework + continuation in the same workspace, first in the queue", () => {
    const exec = run({ role: "executor", taskId: "t-PLG-5", endedAt: iso(25 * MIN), outcome: "reported", workspaceId: "w-exec", reportCommentId: "c-rep" });
    const r = reviewerRun();
    const verdict = comment({ threadId: r.agentId, body: "- тест не покрывает пустой ввод\nВердикт: вернуть" });
    const actions = decide(snap({ tasks: [inReview([verdict])], openRuns: [r], taskRuns: new Map([["t-PLG-5", [exec]]]) }));
    expect(of(actions, "setStatus")[0]).toMatchObject({ status: "todo", addLabels: ["rework"] });
    expect(of(actions, "putResume")[0]!.resume).toMatchObject({ reason: "rework", workspaceId: "w-exec", reportCommentId: "c-rep", note: verdict.id });

    const resume: ResumeRow = { taskId: "t-PLG-5", reason: "rework", workspaceId: "w-exec", reportCommentId: "c-rep", note: verdict.id, createdAt: iso(MIN) };
    const next = decide(snap({ tasks: [task("PLG-5", { labels: ["rework"] }), task("PLG-6", { priority: "urgent" })], resumes: [resume] }));
    expect(of(next, "launchExecutor")[0]).toMatchObject({ taskId: "t-PLG-5", reason: "resume", resume });
  });

  it("28a: the third «вернуть» starts no new round: question with the history, one notice", () => {
    const returned = [1, 2].map((n) => run({ role: "reviewer", taskId: "t-PLG-5", endedAt: iso((50 - n) * MIN), outcome: "returned", reportCommentId: `c-ret-${n}` }));
    const r = reviewerRun();
    const actions = decide(snap({ tasks: [inReview([comment({ threadId: r.agentId, body: "Вердикт: вернуть" })])], openRuns: [r], taskRuns: new Map([["t-PLG-5", returned]]) }));
    expect(of(actions, "setStatus")[0]).toMatchObject({ status: "on_hold", addLabels: ["question"] });
    expect(of(actions, "comment")[0]!.body).toContain("c-ret-1");
    expect(of(actions, "putResume")).toHaveLength(0);
    expect(of(actions, "notify")).toHaveLength(1);
  });

  it("28b: the executor's branch changed during the check → verdict not taken, the check runs again; never the owner", () => {
    const r = reviewerRun({ headBefore: "aaa" });
    const t = inReview([comment({ threadId: r.agentId, body: "Вердикт: принято" })]);
    const actions = decide(snap({ tasks: [t], openRuns: [r], reviewHeads: new Map([[r.id, "bbb"]]) }));
    expect(of(actions, "closeRun")[0]!.outcome).toBe("failed");
    expect(of(actions, "setStatus")).toHaveLength(0);
    expect(of(actions, "notify")).toHaveLength(0);
    // Next pass: the check runs again, in a clean copy.
    const failed = { ...r, endedAt: iso(MIN), outcome: "failed" as const };
    expect(of(decide(snap({ tasks: [inReview()], taskRuns: new Map([["t-PLG-5", [failed]]]) })), "launchReviewer")).toHaveLength(1);
  });

  it("28c, 28d: no verdict → one reminder; still none → retry on the next preset; failed twice → tomorrow, digest", () => {
    const r = reviewerRun({ lastTurn: "completed", turns: 1 });
    const live = new Map([[r.agentId!, agent(r.agentId!, "idle")]]);
    const ask = decide(snap({ tasks: [inReview()], openRuns: [r], live }));
    expect(of(ask, "send")[0]).toMatchObject({ text: VERDICT_REQUEST, nudgeRunId: r.id, nudgeTurns: 1 });
    const still = decide(snap({ tasks: [inReview()], openRuns: [{ ...r, nudgeTurns: 1, turns: 2 }], live }));
    expect(of(still, "closeRun")[0]).toMatchObject({ outcome: "failed", detail: "нет вердикта после напоминания" });
    expect(of(still, "launchReviewer")).toHaveLength(0); // the retry goes through the queue
    const failed = { ...r, endedAt: iso(MIN), outcome: "failed" as const };
    const retry = decide(snap({ tasks: [inReview()], taskRuns: new Map([["t-PLG-5", [failed]]]) }));
    expect(of(retry, "launchReviewer")[0]).toMatchObject({ presetName: "Review Claude", attempt: 2 });
    const twice = decide(snap({ tasks: [inReview()], openRuns: [{ ...r, attempt: 2, lastTurn: "failed" }], taskRuns: new Map([["t-PLG-5", [failed]]]) }));
    expect(of(twice, "ownerAcceptance")).toHaveLength(0);
    expect(of(twice, "launchReviewer")).toHaveLength(0);
    const after = decide(snap({ tasks: [inReview()], taskRuns: new Map([["t-PLG-5", [failed, { ...failed, id: "r-2", attempt: 2 }]]]) }));
    expect(of(after, "launchReviewer")).toHaveLength(0);
    expect(of(after, "notify").map((n) => n.channel)).toEqual(["digest"]);
  });

  it("28c: reminded, but no new turn ever comes → the reviewer fails after handoffTimeoutMinutes (review blocker 4)", () => {
    const r = reviewerRun({ lastTurn: "completed", turns: 1, nudgeTurns: 1, lastTurnAt: iso(2 * 60 * MIN) });
    const live = new Map([[r.agentId!, agent(r.agentId!, "idle")]]);
    expect(of(decide(snap({ tasks: [inReview()], openRuns: [r], live })), "closeRun")[0]).toMatchObject({ outcome: "failed" });
    const fresh = { ...r, lastTurnAt: iso(MIN) };
    expect(of(decide(snap({ tasks: [inReview()], openRuns: [fresh], live })), "closeRun")).toHaveLength(0);
  });

  it("a finished review is not repeated; a failed one (launch error too) is retried once, then tomorrow (review blocker 3)", () => {
    const done = run({ role: "reviewer", taskId: "t-PLG-5", startedAt: iso(20 * MIN), endedAt: iso(15 * MIN), outcome: "canceled" });
    expect(buildQueue(snap({ tasks: [inReview()], taskRuns: new Map([["t-PLG-5", [done]]]) }))).toHaveLength(0);
    const launchError = run({ role: "reviewer", taskId: "t-PLG-5", agentId: null, startedAt: iso(20 * MIN), endedAt: iso(20 * MIN), outcome: "failed", detail: "запуск не удался" });
    expect(of(decide(snap({ tasks: [inReview()], taskRuns: new Map([["t-PLG-5", [launchError]]]) })), "launchReviewer")[0]).toMatchObject({ attempt: 2 });
    const two = [launchError, { ...launchError, id: "r-x", attempt: 2 }];
    const owner = decide(snap({ tasks: [inReview()], taskRuns: new Map([["t-PLG-5", two]]) }));
    expect(of(owner, "launchReviewer")).toHaveLength(0);
    expect(of(owner, "ownerAcceptance")).toHaveLength(0);
    // Yesterday's failures do not count: the check is tried again.
    const old = two.map((r) => ({ ...r, startedAt: iso(26 * 3600_000), endedAt: iso(26 * 3600_000) }));
    const t = inReview([], { comments: [] });
    expect(of(decide(snap({ tasks: [{ ...t, createdAt: iso(30 * 3600_000) }], taskRuns: new Map([["t-PLG-5", old]]) })), "launchReviewer")).toHaveLength(1);
  });

  it("a failed handoff is retried once through the limits, also after a restart", () => {
    const failed = run({ role: "handoff", taskId: "t-PLG-1", endedAt: iso(MIN), outcome: "failed" });
    const retry = of(decide(snap({ taskRuns: new Map([["t-PLG-1", [failed]]]) })), "launchHandoff")[0]!;
    expect(retry).toMatchObject({ attempt: 2, presetName: "Handoff B", retryOfRunId: failed.id });
    const night = config({ workHours: { timezone: "UTC", from: "20:00", to: "21:00" } });
    expect(of(decide(snap({ cfg: night, taskRuns: new Map([["t-PLG-1", [failed]]]) })), "launchHandoff")).toHaveLength(0);
    const second = { ...failed, id: "r-y", attempt: 2, startedAt: iso(30 * 1000) };
    expect(of(decide(snap({ taskRuns: new Map([["t-PLG-1", [failed, second]]]) })), "launchHandoff")).toHaveLength(0);
  });
});

describe("relay: one preset choice point, Todo refill, feed events (§19a–§19c)", () => {
  const ctx = () => {
    const s = snap();
    return { chain: s.chain, presets: s.presets };
  };

  it("59: every launch takes its preset from choosePreset, with the reason", () => {
    expect(choosePreset({ role: "executor", prefix: "PLG", attempt: 1 }, ctx())).toMatchObject({ presetName: "Dev", providerId: "claude", why: "заготовка проекта PLG" });
    expect(choosePreset({ role: "executor", prefix: "PLG", attempt: 2, previous: "Dev" }, ctx())).toMatchObject({ presetName: "Dev B" });
    expect(choosePreset({ role: "executor", prefix: "DST", attempt: 1 }, ctx())).toBe("no-project");
    expect(choosePreset({ role: "reviewer", prefix: "PLG", attempt: 1, avoidProvider: "codex/gpt-6" }, ctx())).toMatchObject({ presetName: "Review Claude", why: expect.stringContaining("другой провайдер") });
    expect(choosePreset({ role: "reviewer", prefix: "PLG", attempt: 2, previous: "Review Codex" }, ctx())).toMatchObject({ presetName: "Review Claude" });
    expect(choosePreset({ role: "handoff", attempt: 1 }, ctx())).toMatchObject({ presetName: "Handoff" });
    expect(choosePreset({ role: "handoff", attempt: 2 }, ctx())).toMatchObject({ presetName: "Handoff B" });
    // No configured fallback: the preset's own first quota fallback, else the same one.
    const own = config({ executors: { PLG: { preset: "Dev" } }, handoff: { preset: "Handoff" } }).chains[0]!;
    expect(choosePreset({ role: "executor", prefix: "PLG", attempt: 2 }, { chain: own, presets: ctx().presets })).toMatchObject({ presetName: "Dev B" });
    expect(choosePreset({ role: "handoff", attempt: 2 }, { chain: own, presets: ctx().presets })).toMatchObject({ presetName: "Handoff" });
    expect(choosePreset({ role: "reviewer", prefix: "PLG", attempt: 1 }, { chain: own, presets: ctx().presets })).toBe("no-reviewer");

    const launch = of(decide(snap({ tasks: [task("PLG-5")] })), "launchExecutor")[0]!;
    expect(launch).toMatchObject({ presetName: "Dev", why: "заготовка проекта PLG" });
  });

  const backlogBoard = () => [task("PLG-5"), task("PLG-6", { status: "backlog" }), task("PLG-7", { status: "backlog", labels: ["later"] })];

  it("60: Todo below todoMin with Backlog work → the handoff is woken with the count", () => {
    const actions = decide(snap({ tasks: backlogBoard() }));
    const handoff = of(actions, "launchHandoff")[0]!;
    expect(handoff.refill).toEqual({ todo: 1, min: 3 });
    expect(of(actions, "launchExecutor")).toHaveLength(0); // the handoff's pass comes first
    // Enough in Todo, or todoMin 0 → no refill.
    expect(of(decide(snap({ tasks: [...backlogBoard(), task("PLG-8"), task("PLG-9")] })), "launchHandoff")).toHaveLength(0);
    expect(of(decide(snap({ tasks: backlogBoard(), cfg: config({ todoMin: 0 }) })), "launchHandoff")).toHaveLength(0);
  });

  it("61: once a handoff saw this Todo/Backlog, it is not woken again until something changes", () => {
    const tasks = backlogBoard();
    const handoffRun = run({ role: "handoff", taskId: "t-PLG-1", lastTurn: "completed", lastMessage: "Из бэклога: PLG-6 — нужна по плану\nПервой: нет" });
    const closing = decide(snap({ tasks, openRuns: [handoffRun] }));
    const seen = of(closing, "chainState").find((a) => "refillSeen" in a.patch)!.patch.refillSeen!;
    expect(seen).toBeTruthy();
    expect(of(closing, "launchHandoff")).toHaveLength(0);
    const state = { chainId: "factory", asleepSince: null, firstTaskId: null, planMtimeSeen: null, lastJournal: null, refillSeen: seen };
    const quiet = decide(snap({ tasks, state }));
    expect(of(quiet, "launchHandoff")).toHaveLength(0);
    expect(of(quiet, "launchExecutor")).toHaveLength(1);
    // A new Backlog task changes the fingerprint → woken again.
    expect(of(decide(snap({ tasks: [...tasks, task("PLG-10", { status: "backlog" })], state })), "launchHandoff")).toHaveLength(1);
    // So does a different todoMin.
    expect(of(decide(snap({ tasks, state, cfg: config({ todoMin: 2 }) })), "launchHandoff")).toHaveLength(1);
  });

  it("62: only `later` tasks in Backlog → no refill, the chain may sleep", () => {
    const actions = decide(snap({ tasks: [task("PLG-7", { status: "backlog", labels: ["later"] })] }));
    expect(of(actions, "launchHandoff")).toHaveLength(0);
    expect(of(actions, "chainState").some((a) => a.patch.asleepSince)).toBe(true);
  });

  it("63: «Из бэклога: KEY — почему» lines become backlog events, once per key", () => {
    expect(parseBacklogPicks("Разобрал.\n- Из бэклога: plg-6 — нужна по плану\n**Из беклога:** PLG-8 — снялась причина\nПервой: PLG-6")).toEqual([
      { key: "PLG-6", why: "нужна по плану" },
      { key: "PLG-8", why: "снялась причина" },
    ]);
    const handoffRun = run({ role: "handoff", taskId: "t-PLG-1", lastTurn: "completed", lastMessage: "Из бэклога: PLG-6 — нужна по плану\nИз бэклога: PLG-6 — повтор\nПервой: нет" });
    // The handoff moved PLG-6 to Todo during its turn.
    const moved = [task("PLG-5"), task("PLG-6"), task("PLG-7", { status: "backlog", labels: ["later"] })];
    const journals = of(decide(snap({ tasks: moved, openRuns: [handoffRun] })), "journal").filter((j) => j.event === "backlog");
    expect(journals).toEqual([expect.objectContaining({ text: "Из бэклога: PLG-6 — нужна по плану.", taskId: "t-PLG-6", actor: handoffRun.agentId, onceKey: "backlog:t-PLG-6" })]);
  });

  it("PLG-30: one task goes to the feed «Из бэклога» once — not when it stayed in Backlog, not again from the next handoff", () => {
    // 21:40: the handoff named DST-27 but did not move it → no backlog event, a note instead.
    const first = run({ role: "handoff", taskId: "t-PLG-1", lastTurn: "completed", lastMessage: "Из бэклога: PLG-6 — нужна по плану\nПервой: нет" });
    const unmoved = of(decide(snap({ tasks: backlogBoard(), openRuns: [first] })), "journal");
    expect(unmoved.filter((j) => j.event === "backlog")).toHaveLength(0);
    expect(unmoved.find((j) => j.text.includes("осталась в Backlog"))).toMatchObject({ event: "note", taskId: "t-PLG-6" });
    // 21:47: the next handoff moved it → the event; a third one naming it again has the same once key.
    const moved = [task("PLG-5"), task("PLG-6"), task("PLG-7", { status: "backlog", labels: ["later"] })];
    const keys = [run({ ...first, id: "r-second" }), run({ ...first, id: "r-third" })].map(
      (r) => of(decide(snap({ tasks: moved, openRuns: [r] })), "journal").find((j) => j.event === "backlog")!.onceKey,
    );
    expect(keys).toEqual(["backlog:t-PLG-6", "backlog:t-PLG-6"]);
  });
});

describe("relay: fewer handoff launches (PLG-30)", () => {
  const stateWith = (patch: Partial<ChainSnapshot["state"]>): ChainSnapshot["state"] => ({
    chainId: "factory", asleepSince: null, firstTaskId: null, planMtimeSeen: null, lastJournal: null, refillSeen: null,
    ownerSeen: "2026-01-01T00:00:00.000Z", paused: null, pausedAt: null, pausedBy: null, ...patch,
  });
  // PLG-5 and PLG-6 in Todo (2 of 3), PLG-7 in Backlog; PLG-4 runs in the project's shared folder.
  const board = () => [task("PLG-4", { status: "in_progress" }), task("PLG-5"), task("PLG-6"), task("PLG-7", { status: "backlog" })];
  const folderCfg = () => config({ concurrency: 2, executors: { PLG: { preset: "Folder Dev", reviewPresets: ["Review Codex"] } } });
  const working = () => run({ role: "executor", taskId: "t-PLG-4", startedAt: iso(5 * MIN) });
  const lastHandoff = (msAgo: number) => run({ role: "handoff", taskId: "t-PLG-1", startedAt: iso(msAgo), endedAt: iso(msAgo - MIN), outcome: "choice", suggestion: "PLG-5" });

  it("the queue did not change and the last choice is not launched yet → no second handoff only for refill", () => {
    const exec = working();
    const s = snap({
      cfg: folderCfg(),
      tasks: board(),
      openRuns: [exec],
      live: new Map([[exec.agentId!, agent(exec.agentId!)]]),
      taskRuns: new Map([["t-PLG-1", [lastHandoff(10 * MIN)]]]),
      state: stateWith({ firstTaskId: "t-PLG-5" }),
    });
    const actions = decide(s);
    expect(of(actions, "launchHandoff")).toHaveLength(0);
    // The choice waits for the shared folder; nothing else starts in it.
    expect(of(actions, "launchExecutor")).toHaveLength(0);
    // Without the waiting choice the executor at work still holds the refill back: its report brings it.
    expect(of(decide({ ...s, state: stateWith({}) }), "launchHandoff")).toHaveLength(0);
  });

  it("refill alone waits refillEveryMinutes after the last handoff; an empty Todo is refilled at once", () => {
    const tasks = [task("PLG-5"), task("PLG-7", { status: "backlog" })];
    const recent = snap({ tasks, cfg: config({ concurrency: 0 }), taskRuns: new Map([["t-PLG-1", [lastHandoff(10 * MIN)]]]) });
    expect(of(decide(recent), "launchHandoff")).toHaveLength(0);
    const later = snap({ tasks, cfg: config({ concurrency: 0 }), taskRuns: new Map([["t-PLG-1", [lastHandoff(31 * MIN)]]]) });
    expect(of(decide(later), "launchHandoff")[0]!.refill).toEqual({ todo: 1, min: 3 });
    const empty = snap({ tasks: [task("PLG-7", { status: "backlog" })], taskRuns: new Map([["t-PLG-1", [lastHandoff(MIN)]]]) });
    expect(of(decide(empty), "launchHandoff")[0]!.refill).toEqual({ todo: 0, min: 3 });
  });

  it("a report brings the refill along: one handoff for both", () => {
    const report = run({ role: "executor", taskId: "t-PLG-4", endedAt: iso(MIN), outcome: "reported", suggestion: "нет" });
    const tasks = [task("PLG-4", { status: "in_review" }), task("PLG-5"), task("PLG-7", { status: "backlog" })];
    const launch = of(decide(snap({ tasks, unhandedReports: [report], taskRuns: new Map([["t-PLG-1", [lastHandoff(5 * MIN)]]]) })), "launchHandoff");
    expect(launch).toHaveLength(1);
    expect(launch[0]).toMatchObject({ reportRunIds: [report.id], refill: { todo: 1, min: 3 } });
  });

  it("while the last choice waits, reports wait for the next handoff — unless one suggests another ready task", () => {
    const exec = working();
    const base = {
      cfg: folderCfg(),
      tasks: [...board(), task("PLG-8", { status: "in_review" }), task("PLG-9", { priority: "high" as const })],
      openRuns: [exec],
      live: new Map([[exec.agentId!, agent(exec.agentId!)]]),
      state: stateWith({ firstTaskId: "t-PLG-5" }),
    };
    const quiet = run({ role: "executor", taskId: "t-PLG-8", endedAt: iso(MIN), outcome: "reported", suggestion: "нет — всё" });
    const held = decide(snap({ ...base, unhandedReports: [quiet] }));
    expect(of(held, "launchHandoff")).toHaveLength(0);
    expect(of(held, "journal").find((j) => j.text.startsWith("Передающий не нужен"))).toMatchObject({ event: "note", taskId: "t-PLG-5" });
    // Suggesting the waiting choice itself, or a task that is not ready, changes nothing.
    for (const suggestion of ["PLG-5 — она", "PLG-4 — уже в работе", "PLG-7 — в бэклоге"]) {
      expect(of(decide(snap({ ...base, unhandedReports: [{ ...quiet, suggestion }] })), "launchHandoff")).toHaveLength(0);
    }
    // Another ready Todo task → the handoff weighs it against the waiting choice.
    const other = { ...quiet, suggestion: "PLG-9 — баг high" };
    expect(of(decide(snap({ ...base, unhandedReports: [other] })), "launchHandoff")[0]).toMatchObject({ reportRunIds: [other.id] });
    // The choice was launched (In Progress) → reports bring the handoff as before.
    const launched = base.tasks.map((t) => (t.key === "PLG-5" ? { ...t, status: "in_progress" as const } : t));
    expect(of(decide(snap({ ...base, tasks: launched, unhandedReports: [quiet] })), "launchHandoff")).toHaveLength(1);
  });

  it("a task In Progress can not be named first", () => {
    const r = run({ role: "handoff", taskId: "t-PLG-1", lastTurn: "completed", lastMessage: "Первой: PLG-5 — срочная, уже в работе" });
    const tasks = [task("PLG-5", { status: "in_progress", priority: "urgent" }), task("PLG-6")];
    const actions = decide(snap({ tasks, openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!, "idle")]]) }));
    expect(of(actions, "journal").find((j) => j.event === "choice")!.text).toContain("выбор не подходит: статус In Progress");
    expect(of(actions, "chainState").find((a) => "firstTaskId" in a.patch)!.patch.firstTaskId).toBeNull();
    // Nor a Todo task that waits for another one or the owner.
    for (const labels of [["waiting"], ["owner"]]) {
      const waiting = [task("PLG-5", { labels }), task("PLG-6")];
      const unfit = decide(snap({ tasks: waiting, openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!, "idle")]]) }));
      expect(of(unfit, "chainState").find((a) => "firstTaskId" in a.patch)!.patch.firstTaskId).toBeNull();
    }
  });

  // Review round 1: a choice the queue will not start today (two failures, runsPerTaskPerDay) must not
  // hold back reports and refill, or the chain falls asleep with work on the board.
  const failedRun = (msAgo: number) =>
    run({ role: "executor", taskId: "t-PLG-5", startedAt: iso(msAgo), endedAt: iso(msAgo - MIN), outcome: "failed", detail: "ошибка хода" });
  const doneRun = (msAgo: number) =>
    run({ role: "executor", taskId: "t-PLG-5", startedAt: iso(msAgo), endedAt: iso(msAgo - MIN), outcome: "reported" });
  for (const [why, runsToday] of [
    ["two failed runs today", [failedRun(90 * MIN), failedRun(60 * MIN)]],
    ["runsPerTaskPerDay used up", [doneRun(150 * MIN), doneRun(120 * MIN), doneRun(90 * MIN)]],
  ] as const) {
    it(`a choice the queue will not start today (${why}) holds back neither reports nor refill; the chain does not sleep`, () => {
      const tasks = [task("PLG-5"), task("PLG-7", { status: "backlog" }), task("PLG-8", { status: "done" })];
      const report = run({ role: "executor", taskId: "t-PLG-8", endedAt: iso(MIN), outcome: "reported", suggestion: "нет" });
      const base = { tasks, runsToday: [...runsToday], state: stateWith({ firstTaskId: "t-PLG-5" }) };
      expect(buildQueue(snap(base))).toEqual([]);
      const withReport = decide(snap({ ...base, unhandedReports: [report] }));
      expect(of(withReport, "launchHandoff")).toHaveLength(1);
      expect(of(withReport, "journal").some((j) => j.text.startsWith("Передающий не нужен"))).toBe(false);
      expect(of(withReport, "chainState").some((a) => a.patch.asleepSince)).toBe(false);
      // Refill alone, refillEveryMinutes after the last handoff: the stuck choice does not hold it back.
      const refill = decide(snap({ ...base, taskRuns: new Map([["t-PLG-1", [lastHandoff(31 * MIN)]]]) }));
      expect(of(refill, "launchHandoff")[0]).toMatchObject({ refill: { todo: 1, min: 3 } });
      // The handoff can not name it first again today.
      const h = run({ role: "handoff", taskId: "t-PLG-1", lastTurn: "completed", lastMessage: "Первой: PLG-5 — срочно" });
      const answer = decide(snap({ ...base, openRuns: [h], live: new Map([[h.agentId!, agent(h.agentId!, "idle")]]) }));
      expect(of(answer, "journal").find((j) => j.event === "choice")!.text).toContain("выбор не подходит: сегодня её не запустить");
      expect(of(answer, "chainState").find((a) => "firstTaskId" in a.patch)!.patch.firstTaskId).toBeNull();
    });
  }

  it("one failed run today is not a limit: the choice waiting for the shared folder still holds the handoff back", () => {
    const exec = working();
    const s = snap({
      cfg: folderCfg(),
      tasks: [...board(), task("PLG-8", { status: "in_review" })],
      openRuns: [exec],
      live: new Map([[exec.agentId!, agent(exec.agentId!)]]),
      runsToday: [failedRun(60 * MIN)],
      unhandedReports: [run({ role: "executor", taskId: "t-PLG-8", endedAt: iso(MIN), outcome: "reported", suggestion: "нет" })],
      state: stateWith({ firstTaskId: "t-PLG-5" }),
    });
    const actions = decide(s);
    expect(of(actions, "launchHandoff")).toHaveLength(0);
    expect(of(actions, "journal").some((j) => j.text.startsWith("Передающий не нужен: его выбор PLG-5"))).toBe(true);
  });

  it("the handoff is told its waiting choice and that In Progress is not a choice", () => {
    const text = handoffInstructions({ chain: "factory", skill: "relay-handoff", planFile: null, projects: ["PLG"], limits: "", board: [], reports: [], queue: [], journal: [], pendingFirst: "PLG-5" });
    expect(text).toContain("Прошлый выбор PLG-5 ещё ждёт запуска");
    expect(text).toContain("Задачу In Progress не называй");
    expect(handoffInstructions({ chain: "factory", skill: "relay-handoff", planFile: null, projects: ["PLG"], limits: "", board: [], reports: [], queue: [], journal: [] })).not.toContain("Прошлый выбор");
  });
});

describe("relay: blocked tasks stay in Todo, On Hold only for people (owner's correction to decision 14)", () => {
  it("65: Todo with `waiting` or `rethink` is not queued and not counted for todoMin", () => {
    const tasks = [task("PLG-5", { labels: ["waiting"] }), task("PLG-6", { labels: ["rethink"] }), task("PLG-7")];
    expect(buildQueue(snap({ tasks })).map((i) => i.task.key)).toEqual(["PLG-7"]);
    // Two of three Todo tasks are blocked: below todoMin 2 → refill from Backlog.
    const withBacklog = [...tasks, task("PLG-8", { status: "backlog" })];
    expect(of(decide(snap({ tasks: withBacklog, cfg: config({ todoMin: 2 }) })), "launchHandoff")[0]!.refill).toEqual({ todo: 1, min: 2 });
  });

  it("66: the executor marked its task `waiting` and put it back to Todo → run closed as waiting, report to the handoff", () => {
    const r = run({ role: "executor", taskId: "t-PLG-5", agentId: "a-5" });
    const t = task("PLG-5", { labels: ["waiting"], comments: [comment({ body: "Ждёт PLG-9: нужен API.\nПредлагаю следующим: PLG-9", threadId: "a-5", createdAt: iso(MIN) })] });
    const closeAction = of(decide(snap({ tasks: [t], openRuns: [r] })), "closeRun")[0]!;
    expect(closeAction).toMatchObject({ outcome: "waiting", suggestion: "PLG-9" });
  });

  it("67: an agent started by hand on a blocked task keeps its place, one note in the feed", () => {
    const t = task("PLG-5", { status: "in_progress", labels: ["waiting"], threads: [{ threadId: "m-1", liveStatus: "working", workspaceId: null, presetName: "Dev", attachedAt: iso(MIN) }] });
    const actions = decide(snap({ tasks: [t, task("PLG-6")], live: new Map([["m-1", agent("m-1")]]) }));
    expect(of(actions, "launchExecutor")).toHaveLength(0); // concurrency 1 is taken
    expect(of(actions, "journal").filter((j) => j.onceKey === "manual-blocked:t-PLG-5:m-1")).toHaveLength(1);
  });
});

describe("relay: finished cards are archived (owner 2026-12-26)", () => {
  const thread = (id: string, ws: string) => ({ threadId: id, liveStatus: "idle", workspaceId: ws, presetName: "Dev", attachedAt: iso(MIN) });
  it("Done or Canceled card the relay worked on → archiveCard with its workspace and agents; untouched or open cards are left", () => {
    const worked = run({ role: "executor", taskId: "t-PLG-5", endedAt: iso(MIN), outcome: "reported" });
    const done = task("PLG-5", { status: "done", threads: [thread("a-1", "w-1"), thread("a-2", "w-1")] });
    const actions = decide(snap({ tasks: [done], taskRuns: new Map([["t-PLG-5", [worked]]]) }));
    expect(of(actions, "archiveCard")).toEqual([{ kind: "archiveCard", taskId: "t-PLG-5", workspaceIds: ["w-1"], agentIds: ["a-1", "a-2"] }]);
    const old = task("PLG-6", { status: "done", threads: [thread("a-3", "w-3")] });
    expect(of(decide(snap({ tasks: [old] })), "archiveCard")).toHaveLength(0);
    const open = run({ role: "reviewer", taskId: "t-PLG-5" });
    expect(of(decide(snap({ tasks: [done], taskRuns: new Map([["t-PLG-5", [worked]]]), openRuns: [open] })), "archiveCard")).toHaveLength(0);
  });
});

describe("relay: pause from the button or the CLI (owner 2026-12-26)", () => {
  const pausedState = (paused: boolean | null) => ({
    chainId: "factory", asleepSince: null, firstTaskId: null, planMtimeSeen: null, lastJournal: null, refillSeen: null,
    paused, pausedAt: paused === null ? null : iso(MIN), pausedBy: paused === null ? null : "владелец, кнопка",
  });
  const summaryOf = (actions: Action[]) => of(actions, "summary")[0]!;

  it("69: paused in the database → nothing starts, the queue is counted, no sleep", () => {
    const tasks = [task("PLG-5"), task("PLG-6", { status: "in_review" })];
    const actions = decide(snap({ tasks, state: pausedState(true), unhandedReports: [run({ role: "executor", taskId: "t-PLG-5", endedAt: iso(MIN) })] }));
    expect(actions.filter((a) => a.kind.startsWith("launch"))).toHaveLength(0);
    expect(of(actions, "chainState").some((a) => "asleepSince" in a.patch)).toBe(false);
    expect(summaryOf(actions)).toMatchObject({ paused: true, queued: 2, working: 0 });
    expect(summaryOf(actions).blocked).toContain("paused");
    // The button wrote its own event; the decider does not repeat it.
    expect(of(actions, "journal").filter((j) => j.event === "pause")).toHaveLength(0);
  });

  it("70: paused → a running agent finishes, its run is still read; no prompt is sent", () => {
    const done = run({ role: "executor", taskId: "t-PLG-5", lastTurn: "completed", lastTurnAt: iso(3 * MIN), turns: 1 });
    const t5 = task("PLG-5", { status: "in_progress" });
    const live = new Map([[done.agentId!, agent(done.agentId!, "idle")]]);
    expect(of(decide(snap({ tasks: [t5], openRuns: [done], live })), "send")).toHaveLength(1);
    const paused = decide(snap({ tasks: [t5], openRuns: [done], live, state: pausedState(true) }));
    expect(of(paused, "send")).toHaveLength(0);

    const working = run({ role: "executor", taskId: "t-PLG-6" });
    const t6 = task("PLG-6", { status: "in_review" });
    const actions = decide(snap({ tasks: [t6], openRuns: [working], live: new Map([[working.agentId!, agent(working.agentId!, "idle")]]), state: pausedState(true) }));
    expect(of(actions, "closeRun")).toHaveLength(1);
    expect(of(actions, "launchReviewer")).toHaveLength(0);
  });

  it("71: relay.json gives the default, the database overrides it", () => {
    const tasks = [task("PLG-5")];
    const fromFile = decide(snap({ cfg: config({ paused: true }), tasks }));
    expect(of(fromFile, "launchExecutor")).toHaveLength(0);
    expect(of(fromFile, "journal").find((j) => j.event === "pause")!.text).toContain("relay.json");
    expect(of(decide(snap({ cfg: config({ paused: true }), tasks, state: pausedState(false) })), "launchExecutor")).toHaveLength(1);
    expect(of(decide(snap({ tasks, state: pausedState(true) })), "launchExecutor")).toHaveLength(0);
  });

  it("72: the summary counts agents at work and the daily limit", () => {
    const r = run({ role: "executor", taskId: "t-PLG-5" });
    const actions = decide(snap({ tasks: [task("PLG-5", { status: "in_progress" }), task("PLG-6")], openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!)]]) }));
    expect(summaryOf(actions)).toMatchObject({ paused: false, asleep: false, working: 1 });
    const limit = decide(snap({ cfg: config({ limits: { launchesPerDay: 1 } }), tasks: [task("PLG-6")], runsToday: [run({ role: "executor", taskId: "t-PLG-9", endedAt: iso(MIN) })] }));
    expect(summaryOf(limit).blocked).toContain("launches");
    expect(summaryOf(decide(snap({ tasks: [] }))).asleep).toBe(true);
  });
});

describe("relay: one board for every project (owner 2026-12-26)", () => {
  const boardFile = (patch: Record<string, unknown> = {}) =>
    parseRelayConfig(`// board\n${JSON.stringify({
      version: 2,
      id: "factory",
      mode: "live",
      projects: ["PLG", "PRO", "DST"],
      homeTask: "PLG-1",
      presets: {
        executor: "Folder Dev",
        reviewers: ["Review Codex", "Review Claude"],
        handoff: "Handoff",
        byProject: { DST: { executor: "Dev", executorFallback: "Dev B" }, PRO: { reviewers: ["Review Claude"] } },
      },
      ...patch,
    })}`);

  it("75: version 2 is one board: shared settings, presets per role, the project map derived", () => {
    const parsed = boardFile();
    if (parsed.status !== "ok") throw new Error(parsed.status === "invalid" ? parsed.error : "missing");
    const chain = parsed.config.chains[0]!;
    expect(parsed.config.chains).toHaveLength(1);
    expect(chain).toMatchObject({ id: "factory", concurrency: 3, todoMin: 3, limits: { launchesPerDay: 40 }, handoff: { preset: "Handoff", triageBatch: 10 } });
    expect(parsed.config.maxAgents).toBe(4);
    expect(chain.executors.PLG).toEqual({ preset: "Folder Dev", fallbackPreset: null, reviewPresets: ["Review Codex", "Review Claude"] });
    expect(chain.executors.DST).toEqual({ preset: "Dev", fallbackPreset: "Dev B", reviewPresets: ["Review Codex", "Review Claude"] });
    expect(chain.executors.PRO).toEqual({ preset: "Folder Dev", fallbackPreset: null, reviewPresets: ["Review Claude"] });
    expect(boardFile({ projects: [] }).status).toBe("invalid");
    expect(boardFile({ presets: { executor: "Dev" } }).status).toBe("invalid");
    // The old one-chain format is still read.
    expect(config().chains[0]!.id).toBe("factory");
  });

  it("76: a project in a shared folder gets one executor at a time; worktree projects get several", () => {
    const parsed = boardFile();
    if (parsed.status !== "ok") throw new Error("config");
    const cfg = parsed.config;
    const tasks = [task("PLG-5"), task("PLG-6"), task("PRO-2"), task("DST-7"), task("DST-8")];
    const many = { ...cfg, chains: [{ ...cfg.chains[0]!, concurrency: 9 }], maxAgents: 9 } as RelayConfig;
    const launched = of(decide(snap({ cfg: many, tasks })), "launchExecutor").map((a) => a.taskId);
    expect(launched).toEqual(["t-PLG-5", "t-PRO-2", "t-DST-7", "t-DST-8"]);

    // A relay executor still at work on PLG-5 holds the PLG folder.
    const r = run({ role: "executor", taskId: "t-PLG-5" });
    const busy = decide(snap({ cfg: many, tasks: [task("PLG-5", { status: "in_progress" }), task("PLG-6")], openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!)]]) }));
    expect(of(busy, "launchExecutor")).toHaveLength(0);
    expect(of(busy, "journal").some((j) => j.text.includes("общей папке"))).toBe(true);

    // So does an agent started by hand on a PLG task; one on a task in review does not.
    const byHand = (status: TaskView["status"]) =>
      decide(snap({ cfg: many, tasks: [task("PLG-9", { status, threads: [{ threadId: "h1", liveStatus: "running", workspaceId: null, presetName: null, attachedAt: iso(MIN) }] }), task("PLG-6")], live: new Map([["h1", agent("h1")]]) }));
    expect(of(byHand("in_progress"), "launchExecutor")).toHaveLength(0);
    expect(of(byHand("in_review"), "launchExecutor").map((a) => a.taskId)).toEqual(["t-PLG-6"]);
  });
});

describe("relay: the owner's labels keep agents away (owner-zones)", () => {
  it("77: In Review or Todo with owner or question gets no agent", () => {
    const cfg = config();
    const tasks = [
      task("PLG-5", { status: "in_review", labels: ["owner"] }),
      task("PLG-6", { status: "in_review", labels: ["question"] }),
      task("PLG-7", { status: "todo", labels: ["owner"] }),
      task("PLG-8", { status: "in_review" }),
    ];
    expect(buildQueue(snap({ cfg, tasks })).map((i) => i.task.key)).toEqual(["PLG-8"]);
  });
});

describe("relay: the inbox project goes through the handoff (owner 2026-12-26)", () => {
  const cfg = config({ projects: ["PLG", "UNS"], inbox: "UNS", executors: { PLG: { preset: "Dev" }, UNS: { preset: "Dev" } } });

  it("79: a new inbox card wakes the handoff and waits for it; once sorted it goes to the queue", () => {
    const card = task("UNS-3");
    const first = decide(snap({ cfg, tasks: [card] }));
    expect(of(first, "launchExecutor")).toHaveLength(0);
    expect(of(first, "launchHandoff")[0]).toMatchObject({ inbox: ["t-UNS-3"] });

    const h = run({ role: "handoff", taskId: "t-PLG-1", startedAt: iso(MIN), lastTurn: "completed", turns: 1, lastMessage: "Первой: нет — входящие разобраны" });
    const closed = decide(snap({ cfg, tasks: [card], openRuns: [h], live: new Map([[h.agentId!, agent(h.agentId!, "idle")]]) }));
    expect(of(closed, "journal").find((j) => j.onceKey === "inbox:t-UNS-3")).toMatchObject({ event: "note" });

    const sorted = decide(snap({ cfg, tasks: [card], inboxTriaged: new Set(["t-UNS-3"]) }));
    expect(of(sorted, "launchExecutor").map((a) => a.taskId)).toEqual(["t-UNS-3"]);
  });
});

describe("relay: an owner reply wakes a sleeping chain (§10.3)", () => {
  const seen = (ownerSeen: string | null, asleepSince: string | null = iso(60 * MIN)) => ({
    chainId: "factory", asleepSince, firstTaskId: null, planMtimeSeen: null, lastJournal: null, refillSeen: null,
    ownerSeen, paused: null, pausedAt: null, pausedBy: null,
  });
  const answered = (body: string, patch: Partial<CommentView> = {}) =>
    task("PLG-5", { status: "on_hold", labels: ["question"], comments: [comment({ kind: "user", authorName: "You", body, createdAt: iso(MIN), ...patch })] });

  it("81: first pass only sets the cursor; a new owner comment then wakes the handoff with the reply", () => {
    const first = decide(snap({ tasks: [answered("Да, делай")], state: seen(null) }));
    expect(of(first, "launchHandoff")).toHaveLength(0);
    expect(of(first, "chainState").some((a) => typeof a.patch.ownerSeen === "string")).toBe(true);

    const woke = decide(snap({ tasks: [answered("Да, делай")], state: seen(iso(10 * MIN)) }));
    const handoff = of(woke, "launchHandoff")[0]!;
    expect(handoff.ownerReplies).toHaveLength(1);
    expect(handoff.ownerSeen).toBe(iso(MIN));
    expect(of(woke, "chainState").some((a) => a.patch.asleepSince === null)).toBe(true);
  });

  it("82: a Telegram reply counts, a cli or agent comment does not; old replies and tasks at work do not", () => {
    const tg = answered("**Владелец ответил в Telegram** (основной аккаунт → рабочий аккаунт)\n\nда", { kind: "user", authorName: "cli" });
    expect(of(decide(snap({ tasks: [tg], state: seen(iso(10 * MIN)) })), "launchHandoff")).toHaveLength(1);
    expect(of(decide(snap({ tasks: [answered("заметка", { authorName: "cli" })], state: seen(iso(10 * MIN)) })), "launchHandoff")).toHaveLength(0);
    expect(of(decide(snap({ tasks: [answered("да")], state: seen(iso(0)) })), "launchHandoff")).toHaveLength(0);
    const r = run({ role: "executor", taskId: "t-PLG-5" });
    const atWork = decide(snap({ tasks: [answered("да")], openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!)]]), state: seen(iso(10 * MIN)) }));
    expect(of(atWork, "launchHandoff")).toHaveLength(0);
    // In the home task the owner's word wakes the chain too.
    const homeReply = task("PLG-1", { status: "backlog", title: "Home", comments: [comment({ kind: "user", authorName: "You", body: "займитесь PRO", createdAt: iso(MIN) })] });
    expect(of(decide(snap({ tasks: [homeReply], state: seen(iso(10 * MIN)) })), "launchHandoff")).toHaveLength(1);
  });
});

describe("relay: the owner's answer is read as he wrote it (live PLG-3, PLG-9)", () => {
  it("85: a Telegram «да» and «апрув» accept; a cli comment of an agent is not the owner", () => {
    const tg = "**Владелец ответил в Telegram** (основной аккаунт → рабочий аккаунт, получено плагином Telegram)\n\n> 26.12 02:05: да\n\nЭто ответ владельца — равносилен его комментарию в задаче.";
    expect(ownerReplyText(tg)).toBe("да");
    expect(isOwnerYes(ownerReplyText(tg))).toBe(true);
    expect(isOwnerYes("апрув")).toBe(true);
    expect(isOwnerYes("Кнопка не та")).toBe(false);

    const r = run({ role: "reviewer", taskId: "t-PLG-5", endedAt: iso(10 * MIN), outcome: "owner", startedAt: iso(20 * MIN) });
    const runs = new Map([["t-PLG-5", [r]]]);
    const withReply = (c: CommentView) => task("PLG-5", { status: "in_review", labels: ["approve"], comments: [c] });
    const viaTelegram = decide(snap({ tasks: [withReply(comment({ kind: "user", authorName: "cli", body: tg, createdAt: iso(MIN) }))], taskRuns: runs }));
    expect(of(viaTelegram, "setStatus")[0]).toMatchObject({ status: "done" });
    const byAgentCli = decide(snap({ tasks: [withReply(comment({ kind: "user", authorName: "cli", body: "Учёл замечание", createdAt: iso(MIN) }))], taskRuns: runs }));
    expect(of(byAgentCli, "setStatus")).toHaveLength(0);
  });
});

describe("relay: an executor keeps its place until its turn ends (PLG-2 review round 1, defect 1)", () => {
  const shared = (top: Record<string, unknown> = {}) =>
    config({ concurrency: 1, executors: { PLG: { preset: "Folder Dev", reviewPresets: ["Review Codex"] } } }, { maxAgents: 1, ...top });

  it("87: In Review while the agent still runs: the run stays open, no second executor in the shared folder", () => {
    const r = run({ role: "executor", taskId: "t-PLG-2" });
    const tasks = [task("PLG-2", { status: "in_review" }), task("PLG-3")];
    const running = decide(snap({ cfg: shared(), tasks, openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!)]]) }));
    expect(of(running, "closeRun")).toHaveLength(0);
    expect(of(running, "launchExecutor")).toHaveLength(0);
    expect(of(running, "launchReviewer")).toHaveLength(0);
    expect(of(running, "summary")[0]).toMatchObject({ working: 1 });

    // A permission request holds the place too.
    const asking = decide(snap({ cfg: shared(), tasks, openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!, "idle", { pendingPermissionIds: ["p-1"] })]]) }));
    expect(of(asking, "closeRun")).toHaveLength(0);
    expect(of(asking, "launchExecutor")).toHaveLength(0);

    // The turn ended: the run closes and the place is free again.
    const idle = decide(snap({ cfg: shared(), tasks, openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!, "idle")]]) }));
    expect(of(idle, "closeRun")[0]).toMatchObject({ runId: r.id, outcome: "reported" });
    expect(of(idle, "launchExecutor").map((a) => a.taskId)).toEqual(["t-PLG-3"]);
  });

  it("88: the same for every status change; Done by the executor goes back to In Review at once, the close waits", () => {
    for (const patch of [
      { status: "on_hold" as const, labels: ["question"] },
      { status: "todo" as const, labels: ["waiting"] },
      { status: "canceled" as const },
      { status: "backlog" as const },
    ]) {
      const r = run({ role: "executor", taskId: "t-PLG-2" });
      const actions = decide(snap({ cfg: shared(), tasks: [task("PLG-2", patch), task("PLG-3")], openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!)]]) }));
      expect(of(actions, "closeRun")).toHaveLength(0);
      expect(of(actions, "launchExecutor")).toHaveLength(0);
    }
    const r = run({ role: "executor", taskId: "t-PLG-2" });
    const doneBySelf = task("PLG-2", { status: "done", comments: [comment({ kind: "system", body: `Status changed to Done by agent (${r.agentId})` })] });
    const actions = decide(snap({ cfg: shared(), tasks: [doneBySelf, task("PLG-3")], openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!)]]) }));
    expect(of(actions, "setStatus")[0]).toMatchObject({ taskId: "t-PLG-2", status: "in_review" });
    expect(of(actions, "closeRun")).toHaveLength(0);
    expect(of(actions, "launchExecutor")).toHaveLength(0);
  });

  it("89: with worktrees too, the running executor counts against concurrency", () => {
    const r = run({ role: "executor", taskId: "t-PLG-2" });
    const actions = decide(snap({ cfg: config({ concurrency: 1 }), tasks: [task("PLG-2", { status: "in_review" }), task("PLG-3")], openRuns: [r], live: new Map([[r.agentId!, agent(r.agentId!)]]) }));
    expect(of(actions, "launchExecutor")).toHaveLength(0);
    expect(of(actions, "summary")[0]).toMatchObject({ working: 1 });
  });
});

describe("relay: «KEY: да» from a batched message (PLG-2 review round 1, defect 2)", () => {
  const tg = (text: string) =>
    `**Владелец ответил в Telegram** (основной аккаунт → рабочий аккаунт, получено плагином Telegram)\n\n> 26.12 02:05: ${text.replace(/\n/g, "\n> ")}\n\nЭто ответ владельца — равносилен его комментарию в задаче.`;

  it("90: the answer for a task is its key line, or the unaddressed text in its own card", () => {
    expect(ownerAnswerFor(tg("PLG-5: да"), "PLG-5", true)).toBe("да");
    expect(ownerAnswerFor(tg("plg-5 — апрув"), "PLG-5", false)).toBe("апрув");
    expect(ownerAnswerFor(tg("да"), "PLG-5", true)).toBe("да");
    expect(ownerAnswerFor(tg("да"), "PLG-5", false)).toBeNull();
    expect(ownerAnswerFor(tg("PLG-6: да"), "PLG-5", true)).toBeNull();
    const batch = tg("PLG-5: поправь кнопку\nи цвет\nPLG-6: да");
    expect(ownerAnswerFor(batch, "PLG-5", true)).toBe("поправь кнопку\nи цвет");
    expect(ownerAnswerFor(batch, "PLG-6", false)).toBe("да");
    expect(isOwnerYes(ownerAnswerFor(tg("PLG-5: поправь"), "PLG-5", true)!)).toBe(false);
    expect(ownerAnswerFor("PLG-5: да", "PLG-5", true)).toBe("да");
  });

  const awaiting = (key: string, comments: CommentView[] = []) => task(key, { status: "in_review", labels: ["approve"], comments });
  const ownerRun = (key: string) => run({ role: "reviewer", taskId: `t-${key}`, endedAt: iso(10 * MIN), outcome: "owner", startedAt: iso(20 * MIN) });
  const fromBridge = (text: string) => comment({ kind: "user", authorName: "cli", body: tg(text), createdAt: iso(MIN) });

  it("91: «KEY: да» in the bridge's format accepts; «KEY: поправь» is a remark", () => {
    const runs = new Map([["t-PLG-5", [ownerRun("PLG-5")]]]);
    const yes = decide(snap({ tasks: [awaiting("PLG-5", [fromBridge("PLG-5: да")])], taskRuns: runs }));
    expect(of(yes, "setStatus")[0]).toMatchObject({ taskId: "t-PLG-5", status: "done" });
    const fix = decide(snap({ tasks: [awaiting("PLG-5", [fromBridge("PLG-5: поправь кнопку")])], taskRuns: runs }));
    expect(of(fix, "setStatus")[0]).toMatchObject({ taskId: "t-PLG-5", status: "todo", addLabels: ["rework"] });
  });

  it("92: one reply to a batch lands in the first task and answers each task by its key", () => {
    const runs = new Map([["t-PLG-5", [ownerRun("PLG-5")]], ["t-PLG-6", [ownerRun("PLG-6")]]]);
    const both = decide(snap({ tasks: [awaiting("PLG-5", [fromBridge("PLG-5: поправь кнопку\nPLG-6: да")]), awaiting("PLG-6")], taskRuns: runs }));
    expect(of(both, "setStatus").find((a) => a.taskId === "t-PLG-5")).toMatchObject({ status: "todo", addLabels: ["rework"] });
    expect(of(both, "setStatus").find((a) => a.taskId === "t-PLG-6")).toMatchObject({ status: "done" });

    // Only the second key answered: the first task still waits for its answer.
    const second = decide(snap({ tasks: [awaiting("PLG-5", [fromBridge("PLG-6: апрув")]), awaiting("PLG-6")], taskRuns: runs }));
    expect(of(second, "setStatus").find((a) => a.taskId === "t-PLG-5")).toBeUndefined();
    expect(of(second, "setStatus").find((a) => a.taskId === "t-PLG-6")).toMatchObject({ status: "done" });
  });

  it("93: a «KEY: …» line for a waiting task wakes the handoff even when it landed in another card", () => {
    const runs = new Map([["t-PLG-5", [ownerRun("PLG-5")]]]);
    const reply = fromBridge("PLG-7: делай вариант А");
    const actions = decide(snap({ tasks: [awaiting("PLG-5", [reply]), task("PLG-7", { status: "on_hold", labels: ["question"] })], taskRuns: runs, state: { chainId: "factory", asleepSince: null, firstTaskId: null, planMtimeSeen: null, lastJournal: null, refillSeen: null, ownerSeen: iso(10 * MIN), paused: null, pausedAt: null, pausedBy: null } }));
    expect(of(actions, "launchHandoff")[0]?.ownerReplies).toEqual([reply.id]);
    // Not for PLG-5: its acceptance is untouched.
    expect(of(actions, "setStatus").find((a) => a.taskId === "t-PLG-5")).toBeUndefined();
  });
});

describe("relay: a provider out of quota is not tried on every task (PLG-36)", () => {
  const LIMIT = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 6:10 AM.";
  const cfg = () => config({ concurrency: 5 }, { maxAgents: 6 });
  const inReview = (key: string) =>
    task(key, { status: "in_review", comments: [comment({ kind: "system", body: "Status changed to In Review by agent (a-x)", createdAt: iso(60 * MIN) })] });
  const exec = (key: string) => run({ role: "executor", taskId: `t-${key}`, startedAt: iso(90 * MIN), endedAt: iso(61 * MIN), outcome: "reported", provider: "claude" });
  // Codex refused a check `ago` ms ago (ended, in the history).
  const refused = (key: string, ago: number) =>
    run({ role: "reviewer", taskId: `t-${key}`, startedAt: iso(ago + 8000), endedAt: iso(ago), lastTurn: "failed", lastTurnAt: iso(ago), outcome: "failed", detail: LIMIT, lastError: LIMIT });
  const history = (...runs: RelayRun[]) => {
    const map = new Map<string, RelayRun[]>();
    for (const r of runs) map.set(r.taskId, [...(map.get(r.taskId) ?? []), r]);
    return map;
  };
  const reviewers = (actions: Action[]) => Object.fromEntries(of(actions, "launchReviewer").map((a) => [a.taskId, a]));
  const errors = (actions: Action[]) => of(actions, "journal").filter((j) => j.event === "error");

  it("knows a provider's limit message", async () => {
    const { isProviderLimitError } = await import("../server/relay/provider-limit");
    expect(isProviderLimitError(LIMIT)).toBe(true);
    expect(isProviderLimitError("Claude AI usage limit reached|1767000000")).toBe(true);
    expect(isProviderLimitError("You've hit your limit · resets 5am")).toBe(true);
    expect(isProviderLimitError("ошибка хода")).toBe(false);
    expect(isProviderLimitError(null)).toBe(false);
  });

  it("a check refused by the provider's limit → the next fresh check of another task in the window goes straight to another provider, the reason in the launch", () => {
    // The refusal is seen in this pass: the open run of PLG-5 failed seconds ago.
    const open = run({ role: "reviewer", taskId: "t-PLG-5", startedAt: iso(10_000), lastTurn: "failed", lastTurnAt: iso(2000), lastError: LIMIT });
    const now = decide(snap({ cfg: cfg(), tasks: [inReview("PLG-5"), inReview("PLG-6")], openRuns: [open], taskRuns: history(exec("PLG-5"), exec("PLG-6")) }));
    expect(of(now, "closeRun")[0]).toMatchObject({ runId: open.id, outcome: "failed" });
    const launched = reviewers(now);
    expect(launched["t-PLG-6"]).toMatchObject({ presetName: "Review Claude", attempt: 1 });
    expect(launched["t-PLG-6"]!.why).toMatch(/«Review Codex» пропущена: у codex лимит провайдера \(отказ в 09:59\), снова пробую после 10:29/);
    // A later pass, still inside the window: a new task's check also skips Codex.
    const later = decide(snap({ cfg: cfg(), tasks: [inReview("PLG-7")], taskRuns: history(exec("PLG-7"), refused("PLG-5", 20 * MIN)) }));
    expect(reviewers(later)["t-PLG-7"]).toMatchObject({ presetName: "Review Claude", why: expect.stringContaining("лимит провайдера") });
    // Executors and the handoff skip the provider too, when they have a preset of another one.
    const claudeOut = run({ role: "executor", taskId: "t-PLG-9", provider: "claude", startedAt: iso(6 * MIN), endedAt: iso(5 * MIN), outcome: "failed", detail: "Claude AI usage limit reached" });
    const devRun = decide(snap({ cfg: cfg(), tasks: [task("PLG-8")], taskRuns: history(claudeOut) }));
    expect(of(devRun, "launchExecutor")[0]).toMatchObject({ presetName: "Dev B", why: expect.stringContaining("«Dev» пропущена") });
  });

  it("the window is over → one probe of the provider; while it runs others skip it; after a working run the order is as before", () => {
    const old = refused("PLG-5", 31 * MIN);
    const probe = decide(snap({ cfg: cfg(), tasks: [inReview("PLG-6"), inReview("PLG-7")], taskRuns: history(old, exec("PLG-6"), exec("PLG-7")) }));
    const launched = reviewers(probe);
    expect(launched["t-PLG-6"]).toMatchObject({ presetName: "Review Codex", why: expect.stringContaining("проба codex после лимита провайдера") });
    expect(launched["t-PLG-7"]).toMatchObject({ presetName: "Review Claude", why: expect.stringContaining("идёт проба") }); // one probe, not two
    // The probe started 30 s ago and has not answered yet: a new check still skips Codex.
    const probing = run({ role: "reviewer", taskId: "t-PLG-6", startedAt: iso(30_000) });
    const live = new Map([[probing.agentId!, agent(probing.agentId!, "running", { provider: "codex" })]]);
    const waiting = decide(snap({ cfg: cfg(), tasks: [inReview("PLG-6"), inReview("PLG-8")], openRuns: [probing], live, taskRuns: history(old, exec("PLG-6"), exec("PLG-8")) }));
    expect(reviewers(waiting)["t-PLG-8"]).toMatchObject({ presetName: "Review Claude" });
    // The probe worked (a turn done): Codex is first again, with the usual reason.
    const worked = { ...probing, turns: 1, lastTurn: "completed" as const, lastTurnAt: iso(10_000) };
    const back = decide(snap({ cfg: cfg(), tasks: [inReview("PLG-6"), inReview("PLG-8")], openRuns: [worked], live, taskRuns: history(old, exec("PLG-6"), exec("PLG-8")) }));
    expect(reviewers(back)["t-PLG-8"]).toMatchObject({ presetName: "Review Codex", why: "другой провайдер, чем у исполнителя (claude)" });
    // And once the probe check is over (accepted), too.
    const accepted = { ...probing, endedAt: iso(5000), outcome: "accepted" as const, turns: 1 };
    const after = decide(snap({ cfg: cfg(), tasks: [inReview("PLG-8")], taskRuns: history(old, accepted, exec("PLG-8")) }));
    expect(reviewers(after)["t-PLG-8"]).toMatchObject({ presetName: "Review Codex" });
    // The probe was refused again: a new window from that refusal.
    const again = refused("PLG-6", MIN);
    const closedAgain = decide(snap({ cfg: cfg(), tasks: [inReview("PLG-8")], taskRuns: history(old, again, exec("PLG-8")) }));
    expect(reviewers(closedAgain)["t-PLG-8"]).toMatchObject({ presetName: "Review Claude" });
    // A refusal older than six hours is forgotten: no probe, the usual reason.
    const ancient = decide(snap({ cfg: cfg(), tasks: [inReview("PLG-8")], taskRuns: history(refused("PLG-5", 7 * 60 * MIN), exec("PLG-8")) }));
    expect(reviewers(ancient)["t-PLG-8"]).toMatchObject({ presetName: "Review Codex", why: "другой провайдер, чем у исполнителя (claude)" });
  });

  it("a series of refusals of one provider inside the window → one error in the feed, not one per task", () => {
    const failing = (key: string) => run({ role: "reviewer", taskId: `t-${key}`, startedAt: iso(10_000), lastTurn: "failed", lastTurnAt: iso(2000), lastError: LIMIT });
    // Two checks launched before the first refusal fail in the same pass.
    const both = decide(snap({ cfg: cfg(), tasks: [inReview("PLG-5"), inReview("PLG-6")], openRuns: [failing("PLG-5"), failing("PLG-6")] }));
    expect(errors(both)).toHaveLength(1);
    expect(errors(both)[0]!.text).toMatch(/^Провайдер codex: лимит провайдера/);
    expect(of(both, "journal").filter((j) => j.text.includes("проверка не удалась")).map((j) => j.event)).toEqual(["note", "note"]);
    // One more refusal in a later pass, inside the window: a note, no second error.
    const next = decide(snap({ cfg: cfg(), tasks: [inReview("PLG-7")], openRuns: [failing("PLG-7")], taskRuns: history(refused("PLG-5", 5 * MIN), refused("PLG-6", 5 * MIN)) }));
    expect(errors(next)).toHaveLength(0);
    expect(of(next, "journal").find((j) => j.text.includes("PLG-7: проверка не удалась"))?.event).toBe("note");
    // Other failures of a check stay errors.
    const other = run({ role: "reviewer", taskId: "t-PLG-5", startedAt: iso(10_000), lastTurn: "failed", lastTurnAt: iso(2000), lastError: "ошибка хода" });
    expect(errors(decide(snap({ cfg: cfg(), tasks: [inReview("PLG-5")], openRuns: [other] }))).map((j) => j.text)).toEqual(["PLG-5: проверка не удалась (ошибка хода)."]);
  });
});

describe("relay: the owner's decision carried out goes to the ordinary check (PLG-39, live PLG-31)", () => {
  const tg = "**Владелец ответил в Telegram** (основной аккаунт → рабочий аккаунт, получено плагином Telegram)\n\n> 26.12 03:08: 300 поставь\n\nЭто ответ владельца — равносилен его комментарию в задаче.";
  const sys = (body: string, createdAt: string) => comment({ kind: "system", authorName: "agent", body, createdAt });
  // PLG-31: proposal On Hold with approve + question → the owner answers → an agent does it → In Review.
  const proposal = (patch: { answer?: CommentView | null; review?: CommentView | null; labels?: string[] } = {}) =>
    task("PLG-31", {
      status: patch.review === null ? "on_hold" : "in_review",
      labels: patch.labels ?? ["question", "approve", "task"],
      comments: [
        sys("Status changed to On Hold by agent (e07e5f7b)", iso(40 * MIN)),
        ...(patch.answer === null ? [] : [patch.answer ?? comment({ kind: "user", authorName: "cli", body: tg, createdAt: iso(38 * MIN) })]),
        comment({ kind: "agent", body: "launchesPerDay 40 → 300, коммит 40a8b00", createdAt: iso(37 * MIN) }),
        ...(patch.review === null ? [] : [patch.review ?? sys("Status changed to In Review by agent (a2021c2d)", iso(37 * MIN))]),
      ],
    });

  it("an agent did the work on the owner's answer → approve and question removed, then the reviewer's queue", () => {
    const actions = decide(snap({ tasks: [proposal()] }));
    expect(of(actions, "setStatus")).toEqual([{ kind: "setStatus", taskId: "t-PLG-31", status: undefined, addLabels: undefined, removeLabels: ["approve", "question"] }]);
    expect(of(actions, "journal").find((j) => j.onceKey?.startsWith("owner-decision-done:"))).toMatchObject({ event: "status", taskId: "t-PLG-31" });
    // Not in this pass's queue (touched); with the labels gone it is next pass's check.
    expect(of(actions, "launchReviewer")).toHaveLength(0);
    const after = proposal({ labels: ["task"] });
    expect(buildQueue(snap({ tasks: [after] })).map((q) => [q.task.key, q.kind])).toEqual([["PLG-31", "reviewer"]]);
    expect(of(decide(snap({ tasks: [after] })), "launchReviewer").map((a) => a.taskId)).toEqual(["t-PLG-31"]);
    // Before: the task waited for the owner forever.
    expect(buildQueue(snap({ tasks: [proposal()] }))).toHaveLength(0);
  });

  it("only one label of waiting → only that one is removed; an answer from the app counts too", () => {
    const app = comment({ kind: "user", authorName: "You", body: "делай второй вариант", createdAt: iso(38 * MIN) });
    expect(of(decide(snap({ tasks: [proposal({ answer: app, labels: ["question"] })] })), "setStatus")[0]).toMatchObject({ removeLabels: ["question"] });
  });

  it("still the owner's: no answer, answer after the move, moved by the owner, still On Hold, acceptance by the reviewer's verdict", () => {
    const none = (t: TaskView, extra: Partial<ChainSnapshot> = {}) => expect(of(decide(snap({ tasks: [t], ...extra })), "setStatus")).toHaveLength(0);
    none(proposal({ answer: null }));
    none(proposal({ answer: comment({ kind: "user", authorName: "cli", body: tg, createdAt: iso(30 * MIN) }) }));
    none(proposal({ review: sys("Status changed to In Review by You", iso(37 * MIN)) }));
    none(proposal({ review: null }));
    // In Review → In Review + approve by the reviewer's verdict: the owner's acceptance code reads it.
    const accepting = task("PLG-31", {
      status: "in_review",
      labels: ["approve"],
      comments: [sys("Status changed to In Review by agent (x)", iso(30 * MIN))],
    });
    const verdict = run({ role: "reviewer", taskId: "t-PLG-31", startedAt: iso(25 * MIN), endedAt: iso(20 * MIN), outcome: "owner" });
    none(accepting, { taskRuns: new Map([["t-PLG-31", [verdict]]]) });
  });
});

describe("relay: the daily limit of a task is said, refusals are not counted (PLG-37, live PLG-2, PLG-28)", () => {
  const LIMIT = "You’ve hit your usage limit. Upgrade to Pro or try again at 6:10 AM.";
  const sys = (body: string, createdAt: string) => comment({ kind: "system", authorName: "agent", body, createdAt });
  const inReview = (key: string) =>
    task(key, { status: "in_review", comments: [sys("Status changed to In Review by agent (a-x)", iso(30 * MIN))] });
  const reviewer = (taskId: string, startedAt: string, patch: Partial<RelayRun> = {}) =>
    run({ role: "reviewer", taskId, startedAt, endedAt: startedAt, outcome: "failed", ...patch });

  it("the reviewer's daily limit used up → one event with the key and the reason, once a day", () => {
    // PLG-2: three real checks today, the last two failed («ветка исполнителя изменилась»), task still In Review.
    const t = inReview("PLG-2");
    const runs = [
      reviewer(t.id, iso(150 * MIN), { outcome: "returned" }),
      reviewer(t.id, iso(25 * MIN), { detail: "ветка исполнителя изменилась", provider: "claude", presetName: "Review Claude" }),
      // An earlier check of this round, still counted by runsPerTaskPerDay.
      reviewer(t.id, iso(200 * MIN), { outcome: "returned" }),
    ];
    const s = snap({ tasks: [t], runsToday: runs, taskRuns: new Map([[t.id, runs]]) });
    const deferred: DeferredItem[] = [];
    expect(buildQueue(s, { deferred })).toHaveLength(0);
    expect(deferred.map((d) => [d.task.key, d.kind, d.reason])).toEqual([["PLG-2", "reviewer", "запусков проверяющего сегодня 3 из 3"]]);
    const actions = decide(s);
    expect(of(actions, "launchReviewer")).toHaveLength(0);
    const events = of(actions, "journal").filter((j) => j.onceKey?.startsWith("day-limit:"));
    expect(events).toEqual([
      expect.objectContaining({
        text: "PLG-2: проверка отложена до завтра — запусков проверяющего сегодня 3 из 3.",
        onceKey: `day-limit:${t.id}:${dayKey(NOW, "UTC")}`,
        event: "pause",
        taskId: t.id,
      }),
    ]);
    // The next pass of the same day gives the same once-key: the feed keeps one line (act, relay_once).
    expect(of(decide(s), "journal").filter((j) => j.onceKey?.startsWith("day-limit:")).map((j) => j.onceKey)).toEqual([events[0]!.onceKey]);
  });

  it("an executor's daily limit is said the same way", () => {
    const t = task("PLG-5");
    const runs = [1, 2, 3].map((i) => run({ role: "executor", taskId: t.id, startedAt: iso(i * 60 * MIN), endedAt: iso(i * 60 * MIN - MIN), outcome: "reported" }));
    const events = of(decide(snap({ tasks: [t], runsToday: runs })), "journal").filter((j) => j.onceKey?.startsWith("day-limit:"));
    expect(events.map((j) => j.text)).toEqual(["PLG-5: запуск исполнителя отложен до завтра — запусков исполнителя сегодня 3 из 3."]);
  });

  it("two reviewer runs refused for the provider's limit and one real check → the task stays in the review queue", () => {
    // PLG-28: Codex refused, Claude returned it, the executor reworked, In Review again, Codex refused.
    const t = inReview("PLG-28");
    const runs = [
      reviewer(t.id, iso(120 * MIN), { lastError: LIMIT, detail: LIMIT }),
      reviewer(t.id, iso(110 * MIN), { outcome: "returned", provider: "claude", presetName: "Review Claude" }),
      run({ role: "executor", taskId: t.id, startedAt: iso(100 * MIN), endedAt: iso(31 * MIN), outcome: "reported" }),
      reviewer(t.id, iso(20 * MIN), { lastError: LIMIT, detail: LIMIT }),
    ];
    const s = snap({ tasks: [t], runsToday: runs, taskRuns: new Map([[t.id, runs]]) });
    expect(buildQueue(s).map((q) => [q.task.key, q.kind])).toEqual([["PLG-28", "reviewer"]]);
    const actions = decide(s);
    // Codex is out for its limit: the check goes to Claude.
    expect(of(actions, "launchReviewer")).toEqual([expect.objectContaining({ taskId: t.id, presetName: "Review Claude" })]);
    expect(of(actions, "journal").some((j) => j.onceKey?.startsWith("day-limit:"))).toBe(false);
    // A launch error is no work on the task either; three real checks are the limit.
    const launchError = runs.map((r) => (r.lastError ? { ...r, lastError: null, detail: "запуск не удался: daemon busy" } : r));
    expect(buildQueue(snap({ tasks: [t], runsToday: launchError, taskRuns: new Map([[t.id, launchError]]) }))).toHaveLength(1);
    const real = runs.map((r) => (r.lastError ? { ...r, lastError: null, detail: "ветка исполнителя изменилась" } : r));
    expect(buildQueue(snap({ tasks: [t], runsToday: real, taskRuns: new Map([[t.id, real]]) }))).toHaveLength(0);
  });

  it("two refused executor runs are still two failures: again tomorrow, with the reason", () => {
    const t = task("PLG-5");
    const runs = [1, 2].map((i) => run({ role: "executor", taskId: t.id, startedAt: iso(i * 30 * MIN), endedAt: iso(i * 30 * MIN), outcome: "failed", lastError: LIMIT }));
    const events = of(decide(snap({ tasks: [t], runsToday: runs })), "journal").filter((j) => j.onceKey?.startsWith("day-limit:"));
    expect(events.map((j) => j.text)).toEqual(["PLG-5: запуск исполнителя отложен до завтра — два запуска исполнителя сегодня не удались."]);
  });

  it("only tasks held by the daily limit in the queue → the sleep line names them", () => {
    const a = inReview("PLG-2");
    const b = inReview("PLG-28");
    const runsA = [1, 2, 3].map((i) => reviewer(a.id, iso((40 + i) * MIN), { outcome: "returned" }));
    const runsB = [1, 2].map((i) => reviewer(b.id, iso((5 + i) * MIN), { detail: "ветка исполнителя изменилась" }));
    const s = snap({ tasks: [a, b], runsToday: [...runsA, ...runsB], taskRuns: new Map([[a.id, runsA], [b.id, runsB]]) });
    const sleep = of(decide(s), "journal").filter((j) => j.event === "sleep").map((j) => j.text);
    expect(sleep).toEqual(["Сон: работы нет до завтра — PLG-2, PLG-28 ждут дневного лимита."]);
    // Without such tasks the line is as before.
    expect(of(decide(snap({ tasks: [] })), "journal").filter((j) => j.event === "sleep").map((j) => j.text)).toEqual(["Сон: работы нет."]);
  });
});
