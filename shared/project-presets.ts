// Fork (FORK.md): which preset the task panel offers first for a task's project.
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { idSchema } from "./contract";

export const projectRecentPresetsRpc = defineRpc({
  name: "tasks.project_recent_presets",
  input: z.object({ projectId: idSchema }).strict(),
  // Ids of the presets this project's tasks were last started with, most recent first.
  output: z.object({ presetIds: z.array(z.string()) }).strict(),
});

/**
 * Presets in the order the task panel shows them: the project's auto-start
 * preset, then the presets its tasks were last started with (most recent
 * first), then the rest in their usual order.
 */
export function orderPresetsForProject<P extends { id: string }>(
  presets: readonly P[],
  project: { autoStartPresetId: string | null } | null | undefined,
  recentPresetIds: readonly string[] = [],
): P[] {
  const ordered: P[] = [];
  const take = (preset: P | undefined) => {
    if (preset && !ordered.includes(preset)) ordered.push(preset);
  };
  take(presets.find((p) => p.id === project?.autoStartPresetId));
  for (const id of recentPresetIds) take(presets.find((p) => p.id === id));
  for (const preset of presets) take(preset);
  return ordered;
}

/** What the panel knows of one query: React Query's status and, once loaded, its data. */
export type Loaded<T> = { status: "pending" | "error" | "success"; data?: T };

/** A React Query result as Loaded: data kept from an earlier fetch counts as loaded even if a refetch failed. */
export function loaded<Q extends { status: Loaded<unknown>["status"]; data?: unknown }, T>(
  query: Q,
  pick: (data: NonNullable<Q["data"]>) => T,
): Loaded<T> {
  return query.data === undefined || query.data === null
    ? { status: query.status === "success" ? "pending" : query.status }
    : { status: "success", data: pick(query.data as NonNullable<Q["data"]>) };
}

/**
 * The task panel's preset list and the preset Dispatch would use. A preset
 * picked by hand on this task wins. Otherwise the default is chosen only once
 * the data deciding it has arrived — the preset list, the projects (auto-start
 * preset) and, unless that settles it, the project's recent presets; until then
 * there is no default and Dispatch stays off, so another project's preset that
 * happens to be first in the list is never started by accident.
 */
export function presetPanelState<P extends { id: string }>(input: {
  presets: Loaded<readonly P[]>;
  project: Loaded<{ autoStartPresetId: string | null } | null | undefined>;
  recent: Loaded<readonly string[]>;
  taskId: string;
  picked: { taskId: string; presetId: string } | null;
}): { presets: P[]; activePresetId: string | null; waiting: "loading" | "error" | null } {
  const { presets, project, recent } = input;
  const pickedPresetId = input.picked?.taskId === input.taskId ? input.picked.presetId : null;
  const ordered = orderPresetsForProject(presets.data ?? [], project.data, recent.data ?? []);
  if (pickedPresetId && ordered.some((p) => p.id === pickedPresetId)) {
    return { presets: ordered, activePresetId: pickedPresetId, waiting: null };
  }
  const autoStartId = project.data?.autoStartPresetId;
  const needed: Loaded<unknown>[] = [presets, project];
  const autoStartSettles =
    presets.status === "success" && project.status === "success" && ordered.some((p) => p.id === autoStartId);
  if (!autoStartSettles) needed.push(recent);
  if (needed.every((q) => q.status === "success")) {
    return { presets: ordered, activePresetId: ordered[0]?.id ?? null, waiting: null };
  }
  return { presets: ordered, activePresetId: null, waiting: needed.some((q) => q.status === "error") ? "error" : "loading" };
}
