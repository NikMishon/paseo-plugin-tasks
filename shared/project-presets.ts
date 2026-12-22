// Fork (FORK.md): which preset the task panel offers first for a task's project.
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { idSchema } from "./contract";

export const projectRecentPresetsRpc = defineRpc({
  name: "tasks.project_recent_presets",
  input: z.object({ projectId: idSchema }).strict(),
  // Preset names this project's tasks were last dispatched to, most recent first.
  output: z.object({ presetNames: z.array(z.string()) }).strict(),
});

/**
 * Presets in the order the task panel shows them: the project's auto-start
 * preset, then the presets its tasks were last dispatched to (most recent
 * first), then the rest in their usual order. The first one is the default.
 */
export function orderPresetsForProject<P extends { id: string; name: string }>(
  presets: readonly P[],
  project: { autoStartPresetId: string | null } | null | undefined,
  recentPresetNames: readonly string[] = [],
): P[] {
  const ordered: P[] = [];
  const take = (preset: P | undefined) => {
    if (preset && !ordered.includes(preset)) ordered.push(preset);
  };
  take(presets.find((p) => p.id === project?.autoStartPresetId));
  for (const name of recentPresetNames) take(presets.find((p) => p.name === name));
  for (const preset of presets) take(preset);
  return ordered;
}
