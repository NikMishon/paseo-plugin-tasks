// Gathers the facts for one chain: board, live agents, relay state (§3, §6).
import { statSync } from "node:fs";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { TasksApiStore } from "../domain";
import type { Project, Task } from "../types";
import { labelName, type ChainConfig, type RelayConfig } from "./config";
import type { ChainSnapshot, LiveAgent, PresetView, TaskView } from "./model";
import type { RelayRun, RelayState } from "./state";
import { dayKey } from "./time";

type PaseoApi = PluginHandlerContext["paseo"];

type RawAgent = {
  id: string;
  status: string;
  provider?: string | null;
  workspaceId?: string | null;
  updatedAt: string;
  archivedAt?: string | null;
  pendingPermissions?: readonly { id?: string }[] | null;
};

function toLive(agent: RawAgent): LiveAgent {
  return {
    id: agent.id,
    status: agent.status,
    pendingPermissionIds: (agent.pendingPermissions ?? []).map((p, i) => p.id ?? `${agent.id}:${i}`),
    provider: agent.provider ?? null,
    workspaceId: agent.workspaceId ?? null,
    updatedAt: agent.updatedAt,
  };
}

const PAGE = 200;

// Every page of the agent list; archived and closed agents count as gone.
export async function loadLiveAgents(paseo: PaseoApi): Promise<Map<string, LiveAgent>> {
  const live = new Map<string, LiveAgent>();
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const result = await paseo.agents.list(cursor ? { page: { limit: PAGE, cursor } } : { page: { limit: PAGE } });
    for (const entry of result.entries) {
      const agent = entry.agent as RawAgent;
      if (!agent.archivedAt && agent.status !== "closed") live.set(agent.id, toLive(agent));
    }
    const info = result.pageInfo as { hasMore?: boolean; nextCursor?: string | null } | undefined;
    if (!info?.hasMore || !info.nextCursor) break;
    cursor = info.nextCursor;
  }
  return live;
}

// An agent of an open run missing from the list is asked for directly before
// the run is taken as ended: a gap in the list must not free its slot.
export async function confirmRunAgents(paseo: PaseoApi, live: Map<string, LiveAgent>, agentIds: readonly string[]): Promise<void> {
  for (const id of agentIds) {
    if (live.has(id)) continue;
    try {
      const found = (await paseo.agents.ref(id).refresh())?.agent as RawAgent | undefined;
      if (found && !found.archivedAt && found.status !== "closed") live.set(id, toLive(found));
    } catch {
      // Unknown agent: it is gone.
    }
  }
}

// A launch interrupted by a restart: the run was written, the agent was created and
// attached to the task, but its id never reached the run. Adopt that agent instead of
// taking the run as ended, or a second agent would start for the same step.
export function adoptOrphanRuns(store: TasksApiStore, state: RelayState): number {
  const open = state.listOpenRuns();
  const known = new Set(open.map((r) => r.agentId).filter(Boolean));
  let adopted = 0;
  for (const run of open) {
    if (run.agentId) continue;
    for (const r of state.listRunsForTask(run.taskId)) if (r.agentId) known.add(r.agentId);
    const thread = store.tasks
      .listTaskThreads(run.taskId)
      .filter((t) => !known.has(t.threadId) && t.attachedAt >= run.startedAt)
      .sort((a, b) => a.attachedAt.localeCompare(b.attachedAt))[0];
    if (!thread) continue;
    known.add(thread.threadId);
    state.setRunAgent(run.id, { agentId: thread.threadId, workspaceId: thread.workspaceId, provider: run.provider, presetName: thread.presetName || run.presetName });
    adopted += 1;
  }
  return adopted;
}

export function chainProjects(store: TasksApiStore, chain: ChainConfig): Project[] {
  const wanted = new Set(chain.projects.map((p) => p.toUpperCase()));
  return store.tasks.listProjects().filter((p) => wanted.has(p.prefix.toUpperCase()));
}

// Owner replies wake the chain (§10.3): tasks that wait on the owner carry their comments.
const OWNER_WAIT_LABEL_KEYS = ["question", "owner", "approve"] as const;

function taskView(store: TasksApiStore, task: Task, prefix: string, withComments: boolean, ownerLabels: readonly string[] = []): TaskView {
  const labels = store.tasks.listLabelsForTask(task.id).map((l) => l.name);
  const waitsForOwner = task.status === "on_hold" || labels.some((l) => ownerLabels.includes(l));
  withComments ||= waitsForOwner;
  return {
    id: task.id,
    key: task.key,
    prefix,
    title: task.title,
    status: task.status,
    priority: task.priority,
    position: task.position,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    labels,
    stopped: task.attention === "stopped",
    threads: store.tasks.listTaskThreads(task.id).map((t) => ({
      threadId: t.threadId,
      liveStatus: t.liveStatus,
      workspaceId: t.workspaceId ?? null,
      presetName: t.presetName ?? null,
      attachedAt: t.attachedAt,
    })),
    comments: withComments
      ? store.tasks.listComments(task.id).map((c) => ({
          id: c.id,
          kind: c.kind,
          authorName: c.authorName,
          threadId: c.threadId ?? null,
          body: c.body,
          createdAt: c.createdAt,
        }))
      : [],
  };
}

export function presetViews(store: TasksApiStore): PresetView[] {
  return store.tasks.listPresets().map((p) => ({ id: p.id, name: p.name, providerId: p.providerId, fallbackPresetIds: p.fallbackPresetIds, environmentKind: p.environmentKind }));
}

const WORKING = new Set(["running", "initializing"]);

// Agents at work on a set of projects that the relay did not start (§6, п. 16).
function foreignWorking(store: TasksApiStore, projects: readonly Project[], live: ReadonlyMap<string, LiveAgent>, relayAgents: ReadonlySet<string>, homeKey: string | null): number {
  const counted = new Set<string>();
  for (const project of projects) {
    for (const task of store.tasks.listTasks({ projectId: project.id })) {
      if (task.status === "done" || task.status === "canceled" || task.key === homeKey) continue;
      for (const thread of store.tasks.listTaskThreads(task.id)) {
        const agent = live.get(thread.threadId);
        if (!agent || relayAgents.has(agent.id)) continue;
        if (WORKING.has(agent.status) || agent.pendingPermissionIds.length > 0) counted.add(agent.id);
      }
    }
  }
  return counted.size;
}

export interface SnapshotInput {
  store: TasksApiStore;
  state: RelayState;
  config: RelayConfig;
  chain: ChainConfig;
  live: ReadonlyMap<string, LiveAgent>;
  now: number;
  // Current tip of what the reviewer must not change (executor's branch, §14.1).
  gitHead: (run: RelayRun) => Promise<string | null>;
}

export async function buildSnapshot(input: SnapshotInput): Promise<ChainSnapshot> {
  const { store, state, config, chain, live, now } = input;
  const projects = chainProjects(store, chain);
  const openRuns = state.listOpenRuns(chain.id);
  const openTaskIds = new Set(openRuns.map((r) => r.taskId));
  const homeKey = chain.homeTask.toUpperCase();
  const ownerLabels = OWNER_WAIT_LABEL_KEYS.map((key) => labelName(config, key));

  const tasks: TaskView[] = [];
  for (const project of projects) {
    for (const task of store.tasks.listTasks({ projectId: project.id })) {
      const withComments = openTaskIds.has(task.id) || task.status === "in_review" || task.key.toUpperCase() === homeKey;
      tasks.push(taskView(store, task, project.prefix, withComments, ownerLabels));
    }
  }
  let home = tasks.find((t) => t.key.toUpperCase() === homeKey) ?? null;
  if (!home) {
    // The home task may live outside the chain's projects.
    const found = store.tasks.getTaskByKey(chain.homeTask);
    const project = found ? store.tasks.getProject(found.projectId) : undefined;
    if (found && project) home = taskView(store, found, project.prefix, true);
  }
  // Tasks of open runs outside the chain's projects (moved away) still need facts.
  for (const run of openRuns) {
    if (tasks.some((t) => t.id === run.taskId) || home?.id === run.taskId) continue;
    const task = store.tasks.getTask(run.taskId);
    const project = task ? store.tasks.getProject(task.projectId) : undefined;
    if (task && project) tasks.push(taskView(store, task, project.prefix, true));
  }
  if (home && !tasks.some((t) => t.id === home!.id)) tasks.push(home);

  const tz = chain.workHours?.timezone ?? "UTC";
  const today = dayKey(now, tz);
  const runsToday = state.listRunsSince(chain.id, new Date(now - 2 * 24 * 3600_000).toISOString()).filter((r) => dayKey(r.startedAt, tz) === today);
  const taskRuns = new Map(tasks.map((t) => [t.id, state.listRunsForTask(t.id).filter((r) => r.endedAt !== null)]));

  // maxAgents: everything at work on the other chains' projects.
  const otherChains = config.chains.filter((c) => c.id !== chain.id && c.enabled);
  const allOpen = state.listOpenRuns();
  const relayAgents = new Set(allOpen.map((r) => r.agentId).filter((id): id is string => Boolean(id)));
  let boardWorkingElsewhere = allOpen.filter((r) => r.chainId !== chain.id && otherChains.some((c) => c.id === r.chainId)).length;
  for (const other of otherChains) {
    boardWorkingElsewhere += foreignWorking(store, chainProjects(store, other), live, relayAgents, other.homeTask.toUpperCase());
  }

  let planMtime: number | null = null;
  if (chain.planFile) {
    try {
      planMtime = statSync(chain.planFile).mtimeMs;
    } catch {
      planMtime = null;
    }
  }

  const reviewHeads = new Map<string, string | null>();
  for (const run of openRuns) {
    if (run.role === "reviewer" && run.headBefore) {
      reviewHeads.set(run.id, await input.gitHead(run).catch(() => null));
    }
  }

  return {
    now,
    config,
    chain,
    state: state.getChainState(chain.id),
    tasks,
    home,
    live,
    openRuns,
    runsToday,
    taskRuns,
    resumes: state.listResumes(),
    unhandedReports: state.listUnhandedReports(chain.id),
    boardWorkingElsewhere,
    planMtime,
    inboxTriaged: new Set(
      tasks.filter((t) => chain.inbox && t.prefix.toUpperCase() === chain.inbox.toUpperCase() && state.seen(`inbox:${t.id}`)).map((t) => t.id),
    ),
    presets: presetViews(store),
    reviewHeads,
    dryRun: chain.mode === "dry-run",
  };
}
