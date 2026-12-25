// The one place that picks a preset for a relay launch (design/README.md §19a).
// Every launch — executor, its retry and resume, reviewer and its retry,
// handoff and its retry — asks here. Stage 1 reads the per-project presets of
// relay.json and the presets' own fallbacks; the role-preset step (PLG-19)
// replaces only this function with role → provider by quota.
import type { ChainConfig } from "./config";
import type { PresetView } from "./model";

export type LaunchRole = "executor" | "reviewer" | "handoff";

export interface PresetRequest {
  role: LaunchRole;
  // Project prefix of the task (executor, reviewer).
  prefix?: string;
  // 1 for a fresh launch, 2 for the retry after a failure.
  attempt: number;
  // Preset of the run being retried.
  previous?: string | null;
  // Reviewer: the executor's provider, checked by another one when possible.
  avoidProvider?: string | null;
}

export interface PresetChoice {
  presetName: string;
  providerId: string | null;
  // Why this preset: goes to the event feed with the launch (§19c).
  why: string;
}

export interface ChooseContext {
  chain: ChainConfig;
  presets: readonly PresetView[];
}

export type PresetMiss = "no-project" | "no-reviewer";

export function choosePreset(request: PresetRequest, ctx: ChooseContext): PresetChoice | PresetMiss {
  const byName = (name: string) => ctx.presets.find((p) => p.name === name) ?? null;
  const pick = (presetName: string, why: string): PresetChoice => ({ presetName, providerId: byName(presetName)?.providerId ?? null, why });
  // Retry: the configured fallback, else the preset's own first quota fallback, else the same one.
  const retry = (base: string, fallback: string | null): PresetChoice => {
    if (fallback) return pick(fallback, "повтор: запасная заготовка из relay.json");
    const own = byName(base)?.fallbackPresetIds[0];
    const ownName = own ? ctx.presets.find((p) => p.id === own)?.name : undefined;
    return ownName ? pick(ownName, "повтор: первая запасная заготовки") : pick(base, "повтор: запасной нет, та же заготовка");
  };

  if (request.role === "handoff") {
    const { preset, fallbackPreset } = ctx.chain.handoff;
    return request.attempt > 1 ? retry(preset, fallbackPreset) : pick(preset, "заготовка передающего");
  }
  const cfg = request.prefix ? ctx.chain.executors[request.prefix] ?? null : null;
  if (!cfg) return "no-project";
  if (request.role === "executor") {
    return request.attempt > 1 ? retry(cfg.preset, cfg.fallbackPreset) : pick(cfg.preset, `заготовка проекта ${request.prefix}`);
  }
  if (cfg.reviewPresets.length === 0) return "no-reviewer";
  if (request.attempt > 1) {
    const next = nextReviewPreset(cfg.reviewPresets, request.previous ?? null)!;
    return pick(next, "повтор проверки: следующая заготовка из списка");
  }
  const name = pickReviewPreset(cfg.reviewPresets, request.avoidProvider ?? null, byName);
  const other = request.avoidProvider && byName(name)?.providerId.toLowerCase() !== providerOf(request.avoidProvider);
  return pick(name, other ? `другой провайдер, чем у исполнителя (${request.avoidProvider})` : "первая из списка проверяющих");
}

const providerOf = (provider: string) => provider.toLowerCase().split("/")[0]!;

export function nextReviewPreset(list: readonly string[], current: string | null): string | null {
  if (list.length === 0) return null;
  const index = current ? list.indexOf(current) : -1;
  return list[(index + 1) % list.length] ?? null;
}

// First review preset whose provider differs from the executor's: Codex checks Claude and back.
export function pickReviewPreset(
  list: readonly string[],
  executorProvider: string | null,
  presetFor: (name: string) => { providerId: string } | null,
): string {
  if (executorProvider) {
    const other = list.find((name) => {
      const preset = presetFor(name);
      return preset && preset.providerId.toLowerCase() !== providerOf(executorProvider);
    });
    if (other) return other;
  }
  return list[0]!;
}
