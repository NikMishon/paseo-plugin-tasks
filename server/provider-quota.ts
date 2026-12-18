import type { Preset } from "./types";

// One account's quota as Paseo's provider usage list reports it. A provider
// can appear several times: one entry per signed-in account (ZeroSub adds
// accounts this way). Providers without a usage source do not appear at all.
export interface ProviderUsageWindow {
  id?: string | null;
  remainingPct?: number | null;
  usedPct?: number | null;
  summary?: boolean | null;
  resetsAt?: string | null;
}

export interface ProviderUsageEntry {
  providerId: string;
  status: string;
  windows?: readonly ProviderUsageWindow[] | null;
}

export type ProviderQuota = "available" | "exhausted" | "unknown";

const MODEL_WINDOW_PREFIX = "weekly_model_";

// Counts a window when it limits every model (the summary 5-hour and weekly
// windows) or the preset's own model ("weekly_model_fable" for a Fable model).
function windowApplies(window: ProviderUsageWindow, modelId: string): boolean {
  if (window.summary) return true;
  const id = window.id ?? "";
  if (!id.startsWith(MODEL_WINDOW_PREFIX)) return false;
  const model = id.slice(MODEL_WINDOW_PREFIX.length).toLowerCase();
  return model.length > 0 && modelId.toLowerCase().includes(model);
}

function windowIsFull(window: ProviderUsageWindow, now: number): boolean {
  // A reading taken before its window reset says nothing about the new window.
  if (window.resetsAt) {
    const resetsAt = Date.parse(window.resetsAt);
    if (Number.isFinite(resetsAt) && resetsAt <= now) return false;
  }
  if (typeof window.remainingPct === "number") return window.remainingPct <= 0;
  if (typeof window.usedPct === "number") return window.usedPct >= 100;
  return false;
}

// `providerId` is a usage source ID: the provider's own ID for built-in sources
// (claude, codex), or a plugin's source (glm-usage reports "glm" for a Z.AI
// provider), which a preset names in quotaSourceId.
// A provider is exhausted when it has at least one readable account and every
// readable account has a full window that applies to the model. Accounts whose
// usage cannot be read (signed out, expired login) do not count either way.
export function providerQuota(
  usage: readonly ProviderUsageEntry[],
  providerId: string,
  modelId: string,
  now: number,
): ProviderQuota {
  const accounts = usage.filter(
    (entry) => entry.providerId === providerId && entry.status === "available",
  );
  if (accounts.length === 0) return "unknown";
  const exhausted = accounts.every((entry) =>
    (entry.windows ?? []).some((window) => windowApplies(window, modelId) && windowIsFull(window, now)),
  );
  return exhausted ? "exhausted" : "available";
}

export interface QuotaChoice {
  preset: Preset;
  /** Presets passed over because their provider was out of quota, in order. */
  skipped: Preset[];
}

// Picks the first preset in [primary, ...primary's fallbacks] whose provider
// still has quota. Unknown quota counts as room. When every preset is out,
// the primary runs anyway: its provider may recover or switch accounts itself.
export function choosePresetByQuota(
  primary: Preset,
  getPreset: (id: string) => Preset | undefined,
  usage: readonly ProviderUsageEntry[] | null,
  now: number,
): QuotaChoice {
  if (!usage || primary.fallbackPresetIds.length === 0) return { preset: primary, skipped: [] };
  const chain = [
    primary,
    ...primary.fallbackPresetIds
      .map(getPreset)
      .filter((preset): preset is Preset => preset !== undefined && preset.id !== primary.id),
  ];
  const skipped: Preset[] = [];
  for (const preset of chain) {
    const source = preset.quotaSourceId ?? preset.providerId;
    if (providerQuota(usage, source, preset.modelId, now) !== "exhausted") {
      return { preset, skipped };
    }
    skipped.push(preset);
  }
  return { preset: primary, skipped: [] };
}

export function describeQuotaChoice(choice: QuotaChoice): string {
  if (choice.skipped.length === 0) return "";
  const names = choice.skipped.map((preset) => `${preset.name} (${preset.providerId})`).join(", ");
  return ` · ${names} out of quota, used fallback`;
}
