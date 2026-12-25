// Facts the pure decider works with, and the actions it returns.
import type { TaskPriority, TaskStatus } from "../../shared/constants";
import type { ChainConfig, LabelKey, RelayConfig } from "./config";
import type { ChainState, EventType, RelayRun, ResumeRow, RunOutcome } from "./state";

export interface CommentView {
  id: string;
  kind: "user" | "agent" | "system";
  authorName: string;
  threadId: string | null;
  body: string;
  createdAt: string;
}

export interface ThreadView {
  threadId: string;
  liveStatus: string;
  workspaceId: string | null;
  presetName: string | null;
  attachedAt: string;
}

export interface TaskView {
  id: string;
  key: string;
  prefix: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  position: number;
  createdAt: string;
  updatedAt: string;
  labels: string[];
  stopped: boolean;
  threads: ThreadView[];
  comments: CommentView[];
}

export interface LiveAgent {
  id: string;
  status: string;
  pendingPermissionIds: string[];
  provider: string | null;
  workspaceId: string | null;
  updatedAt: string;
}

export interface PresetView {
  id: string;
  name: string;
  providerId: string;
  fallbackPresetIds: string[];
  // "new-worktree": every agent in its own worktree; otherwise the project's shared folder.
  environmentKind?: string;
}

export interface ChainSnapshot {
  now: number;
  config: RelayConfig;
  chain: ChainConfig;
  state: ChainState;
  tasks: TaskView[];
  home: TaskView | null;
  live: ReadonlyMap<string, LiveAgent>;
  openRuns: RelayRun[];
  // Runs of this chain started since the start of today (chain time zone).
  runsToday: RelayRun[];
  // All relay runs of the chain's tasks, for review history and rework counts.
  taskRuns: ReadonlyMap<string, RelayRun[]>;
  resumes: ResumeRow[];
  unhandedReports: RelayRun[];
  // Agents at work on other chains' tasks (open runs + other agents), for maxAgents.
  boardWorkingElsewhere: number;
  planMtime: number | null;
  // Inbox cards the handoff has already looked at (chain.inbox).
  inboxTriaged: ReadonlySet<string>;
  presets: PresetView[];
  // Current HEAD of the executor workspace, per open reviewer run.
  reviewHeads: ReadonlyMap<string, string | null>;
  // Journal lines already written today in dry-run, so they are not repeated.
  dryRun: boolean;
}

export type LaunchKind = "executor" | "reviewer" | "handoff";

export type Action =
  | { kind: "closeRun"; runId: string; outcome: RunOutcome; detail?: string; reportCommentId?: string | null; suggestion?: string | null }
  | {
      kind: "launchExecutor";
      taskId: string;
      presetName: string;
      attempt: number;
      reason: "queue" | "retry" | "resume";
      why?: string;
      retryError?: string | null;
      resume?: ResumeRow | null;
      urgent: boolean;
    }
  | { kind: "launchReviewer"; taskId: string; presetName: string; why?: string; attempt: number; round: number; executorWorkspaceId: string | null; reportCommentId: string | null }
  | {
      kind: "launchHandoff";
      presetName: string;
      why?: string;
      attempt: number;
      reportRunIds: string[];
      planMtime: number | null;
      retryOfRunId?: string;
      // Todo below todoMin: the handoff refills from Backlog (§19b).
      refill?: { todo: number; min: number } | null;
      // Inbox cards to sort into their projects (chain.inbox).
      inbox?: string[];
      // Owner comments to read (comment ids) and the newest one's time, the next cursor (§10.3).
      ownerReplies?: string[];
      ownerSeen?: string;
    }
  | { kind: "send"; agentId: string; text: string; onceKey: string; nudgeTaskId?: string; nudgeRunId?: string; nudgeTurns?: number }
  // channel "decision": the owner must decide, sent batched; "digest": automation trouble, daily digest.
  // holdMinutes: counts only while re-emitted for that long (a permission still hanging).
  | { kind: "notify"; channel?: "decision" | "digest"; taskKey: string; message: string; onceKey: string; holdMinutes?: number }
  | { kind: "comment"; taskId: string; body: string; onceKey?: string }
  | { kind: "setStatus"; taskId: string; status?: TaskStatus; addLabels?: LabelKey[]; removeLabels?: LabelKey[] }
  | { kind: "putResume"; resume: Omit<ResumeRow, "createdAt"> }
  | { kind: "ownerAcceptance"; taskId: string; reason: string }
  | { kind: "archiveAgent"; runId: string; agentId: string; workspaceId: string | null; archiveOwnWorkspace: boolean }
  // A Done/Canceled card: its idle agents and its workspace go to the archive (local now, worktree in stage 3).
  | { kind: "archiveCard"; taskId: string; workspaceIds: string[]; agentIds: string[] }
  | { kind: "chainState"; patch: Partial<Omit<ChainState, "chainId">> }
  // What the pass saw, for `relay status` and the board button; act does nothing with it.
  | { kind: "summary"; paused: boolean; asleep: boolean; working: number; queued: number; blocked: ("paused" | "hours" | "launches" | "maxAgents")[] }
  // A journal line is also an event of the feed (§19c): type, task and who decided.
  | { kind: "journal"; text: string; onceKey?: string; event?: EventType; taskId?: string; actor?: string };
