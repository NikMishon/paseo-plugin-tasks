import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { ProviderUsageEntry, ProviderUsageWindow } from "./provider-quota";

// ZeroSub (npm:@kapybara/zerosub) signs in several Claude and Codex accounts.
// Paseo's own usage list only reports the account the CLI is signed in to, so
// ZeroSub's account registry and usage cache are read instead for the
// providers it manages. The files are ZeroSub's internal format: anything that
// does not parse is ignored and Paseo's list is used as before.

const ZEROSUB_DIR = "zerosub";
const STATE_FILE = "state.json";
const USAGE_FILE = "usage.json";

// ZeroSub window IDs that limit every model. Others named "weekly_<model>"
// limit one model and become Paseo-style "weekly_model_<model>" windows.
const SUMMARY_WINDOW_IDS = new Set(["five_hour", "seven_day", "primary", "secondary"]);
const MODEL_WINDOW_PREFIX = "weekly_";

const accountSchema = z
  .object({
    id: z.string(),
    family: z.string(),
    signedIn: z.boolean().optional(),
    disabled: z.boolean().optional(),
  })
  .passthrough();

const stateSchema = z.object({ accounts: z.array(accountSchema) }).passthrough();

const usageWindowSchema = z
  .object({
    id: z.string(),
    usedPercent: z.number().nullish(),
    resetsAt: z.string().nullish(),
  })
  .passthrough();

const usageSchema = z.record(
  z.string(),
  z.object({ windows: z.array(usageWindowSchema).nullish() }).passthrough(),
);

function zerosubDir(): string {
  const configured = process.env.PASEO_HOME?.trim();
  return join(configured ? resolve(configured) : join(homedir(), ".paseo"), ZEROSUB_DIR);
}

function toWindow(window: z.infer<typeof usageWindowSchema>): ProviderUsageWindow {
  const summary = SUMMARY_WINDOW_IDS.has(window.id);
  const id =
    !summary && window.id.startsWith(MODEL_WINDOW_PREFIX)
      ? `weekly_model_${window.id.slice(MODEL_WINDOW_PREFIX.length)}`
      : window.id;
  return {
    id,
    summary,
    usedPct: window.usedPercent ?? null,
    remainingPct: typeof window.usedPercent === "number" ? Math.max(0, 100 - window.usedPercent) : null,
    resetsAt: window.resetsAt ?? null,
  };
}

// One entry per usable ZeroSub account, keyed by its family (claude, codex).
// An account without a usage reading is "unavailable": it does not count.
export function zerosubUsageEntries(stateJson: unknown, usageJson: unknown): ProviderUsageEntry[] | null {
  const state = stateSchema.safeParse(stateJson);
  const usage = usageSchema.safeParse(usageJson);
  if (!state.success || !usage.success) return null;
  return state.data.accounts
    .filter((account) => account.signedIn !== false && account.disabled !== true)
    .map((account) => {
      const reading = usage.data[account.id];
      const windows = reading?.windows ?? [];
      return {
        providerId: account.family,
        status: windows.length > 0 ? "available" : "unavailable",
        windows: windows.map(toWindow),
      };
    });
}

export async function readZerosubUsage(dir = zerosubDir()): Promise<ProviderUsageEntry[] | null> {
  try {
    const [state, usage] = await Promise.all([
      readFile(join(dir, STATE_FILE), "utf8"),
      readFile(join(dir, USAGE_FILE), "utf8"),
    ]);
    return zerosubUsageEntries(JSON.parse(state), JSON.parse(usage));
  } catch {
    return null;
  }
}

// ZeroSub's accounts replace Paseo's entries for the providers it manages.
export function mergeUsage(
  paseo: readonly ProviderUsageEntry[] | null,
  zerosub: readonly ProviderUsageEntry[] | null,
): ProviderUsageEntry[] | null {
  if (!zerosub || zerosub.length === 0) return paseo ? [...paseo] : null;
  const managed = new Set(zerosub.map((entry) => entry.providerId));
  return [...(paseo ?? []).filter((entry) => !managed.has(entry.providerId)), ...zerosub];
}
