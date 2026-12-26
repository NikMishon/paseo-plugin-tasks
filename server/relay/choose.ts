// The one place that picks a preset for a relay launch (design/README.md §19a).
// Every launch — executor, its retry and resume, reviewer and its retry,
// handoff and its retry — asks here. Stage 1 reads the per-project presets of
// relay.json and the presets' own fallbacks; the role-preset step (PLG-19)
// replaces only this function with role → provider by quota.
import type { ChainConfig } from "./config";
import type { PresetView } from "./model";
import { providerKey, type ProviderLimit } from "./provider-limit";
import { clock } from "./time";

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
  // The provider is tried again after its limit window (PLG-36): one probe per pass.
  probe?: string;
}

export interface ChooseContext {
  chain: ChainConfig;
  presets: readonly PresetView[];
  // Providers that refused with "usage limit" lately (PLG-36, provider-limit.ts).
  limits?: ReadonlyMap<string, ProviderLimit>;
  timeZone?: string;
}

export type PresetMiss = "no-project" | "no-reviewer";

export function choosePreset(request: PresetRequest, ctx: ChooseContext): PresetChoice | PresetMiss {
  const choice = chooseByConfig(request, ctx);
  if (typeof choice === "string" || !ctx.limits || ctx.limits.size === 0) return choice;
  return avoidLimited(choice, request, ctx);
}

// The preset by relay.json alone, before the memory of provider refusals.
function chooseByConfig(request: PresetRequest, ctx: ChooseContext): PresetChoice | PresetMiss {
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

const providerOf = providerKey;

// A provider that refused with "usage limit" is not tried on the next task (PLG-36): inside its
// window the launch goes to the first other preset of the role whose provider is not out.
function avoidLimited(choice: PresetChoice, request: PresetRequest, ctx: ChooseContext): PresetChoice {
  const limits = ctx.limits!;
  const byName = (name: string) => ctx.presets.find((p) => p.name === name) ?? null;
  const limitOf = (name: string) => {
    const provider = byName(name)?.providerId;
    return provider ? limits.get(providerOf(provider)) ?? null : null;
  };
  const limit = limitOf(choice.presetName);
  if (!limit) return choice;
  const at = (ms: number) => clock(ms, ctx.timeZone ?? "UTC");
  if (limit.state === "probe") {
    return { ...choice, probe: limit.provider, why: `${choice.why}; проба ${limit.provider} после лимита провайдера (отказ в ${at(limit.refusedAt)})` };
  }
  const reason = `у ${limit.provider} лимит провайдера (отказ в ${at(limit.refusedAt)}), ${limit.why === "проба идёт" ? "идёт проба" : `снова пробую после ${at(limit.until)}`}`;
  const pool = candidates(request, ctx).filter((name) => name !== choice.presetName && byName(name) && limitOf(name)?.state !== "out");
  // A reviewer still prefers a provider other than the executor's.
  const avoid = request.role === "reviewer" && request.avoidProvider ? providerOf(request.avoidProvider) : null;
  const other = pool.find((name) => !avoid || providerOf(byName(name)!.providerId) !== avoid) ?? pool[0];
  if (!other) return { ...choice, why: `${choice.why}; ${reason}, другой заготовки нет` };
  const next = limitOf(other);
  return {
    presetName: other,
    providerId: byName(other)?.providerId ?? null,
    why: `«${choice.presetName}» пропущена: ${reason}`,
    ...(next?.state === "probe" ? { probe: next.provider } : {}),
  };
}

// Presets of the role in order of preference: the configured ones, then the preset's own fallbacks.
function candidates(request: PresetRequest, ctx: ChooseContext): string[] {
  const ownFallbacks = (name: string | null) => {
    const preset = name ? ctx.presets.find((p) => p.name === name) : undefined;
    return (preset?.fallbackPresetIds ?? []).map((id) => ctx.presets.find((p) => p.id === id)?.name).filter((n): n is string => Boolean(n));
  };
  const chainOf = (preset: string, fallback: string | null) => [preset, ...(fallback ? [fallback] : []), ...ownFallbacks(preset), ...ownFallbacks(fallback)];
  let list: string[];
  if (request.role === "handoff") list = chainOf(ctx.chain.handoff.preset, ctx.chain.handoff.fallbackPreset);
  else {
    const cfg = request.prefix ? ctx.chain.executors[request.prefix] : undefined;
    if (!cfg) return [];
    list = request.role === "executor" ? chainOf(cfg.preset, cfg.fallbackPreset) : [...cfg.reviewPresets];
  }
  return [...new Set(list)];
}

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
