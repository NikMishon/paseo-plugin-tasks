// Fork (FORK.md): one workspace per task card. Every agent of a task —
// executor, retry, continuation, reviewer, a manual delegate — starts in the
// task's live workspace; a new one is created only when none is left.
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { TaskThread } from "../types";

type PaseoApi = PluginHandlerContext["paseo"];
type WorkspaceHandle = ReturnType<PaseoApi["workspaces"]["ref"]>;

export interface LiveWorkspace {
  id: string;
  directory: string | null;
  kind: string | null;
  handle: WorkspaceHandle;
}

// Workspace ids of the task's threads, newest first, without repeats.
export function taskWorkspaceIds(threads: readonly Pick<TaskThread, "workspaceId" | "attachedAt">[]): string[] {
  const ids: string[] = [];
  for (const thread of [...threads].sort((a, b) => b.attachedAt.localeCompare(a.attachedAt))) {
    if (thread.workspaceId && !ids.includes(thread.workspaceId)) ids.push(thread.workspaceId);
  }
  return ids;
}

export async function describeWorkspace(paseo: PaseoApi, workspaceId: string): Promise<{ directory: string | null; kind: string | null; archived: boolean } | null> {
  try {
    const ws = (await paseo.workspaces.ref(workspaceId).refresh()) as
      | { workspaceDirectory?: string; projectRootPath?: string; workspaceKind?: string; archivingAt?: string | null; archivedAt?: string | null; status?: string }
      | null;
    if (!ws) return null;
    return {
      directory: ws.workspaceDirectory ?? ws.projectRootPath ?? null,
      kind: ws.workspaceKind ?? null,
      archived: Boolean(ws.archivingAt) || Boolean(ws.archivedAt) || ws.status === "archived",
    };
  } catch {
    return null;
  }
}

// The newest workspace of the task that still exists and is not archived.
export async function liveTaskWorkspace(paseo: PaseoApi, threads: readonly Pick<TaskThread, "workspaceId" | "attachedAt">[], prefer: string | null = null): Promise<LiveWorkspace | null> {
  const ids = taskWorkspaceIds(threads);
  const order = prefer ? [prefer, ...ids.filter((id) => id !== prefer)] : ids;
  for (const id of order) {
    const ws = await describeWorkspace(paseo, id);
    if (ws && !ws.archived) return { id, directory: ws.directory, kind: ws.kind, handle: paseo.workspaces.ref(id) };
  }
  return null;
}

// The workspace delegate starts the agent in (merge point in server/domain.ts):
// a directory asked by the relay (the reviewer's own copy, §14.1), else the
// card's live workspace, else null and delegate creates one as upstream does.
export async function forkTaskWorkspace(
  paseo: PaseoApi,
  threads: readonly Pick<TaskThread, "workspaceId" | "attachedAt">[],
  input: object,
  title: string,
  project: { projectId: string },
): Promise<{ id: string; handle: Pick<WorkspaceHandle, "agents"> } | null> {
  const directory = (input as { forkWorkspaceDirectory?: string }).forkWorkspaceDirectory;
  if (directory) {
    const created = await paseo.workspaces.create({ title, source: { kind: "directory", path: directory, projectId: project.projectId } });
    return { id: created.id, handle: created };
  }
  return liveTaskWorkspace(paseo, threads);
}
