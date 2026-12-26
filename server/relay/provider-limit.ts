// Memory of a provider's "usage limit" refusal (PLG-36). A refused launch says nothing about the
// task: the provider has no quota. For a short window fresh launches go to the next preset of
// another provider; after it one probe; a run that worked clears the memory. Derived from the
// runs in SQLite on every pass, so it survives a restart; the time in the refusal text is not
// trusted (Codex said «try again at 6:10 AM» and worked 45 minutes later).
import type { RelayRun } from "./state";

export const PROVIDER_LIMIT_MINUTES = 30;
// A refusal comes within seconds; a run alive this long without a failure is a working one.
const PROBE_GRACE_MS = 2 * 60_000;
const MINUTE = 60_000;
// An older refusal is forgotten: the provider is chosen as usual, without a probe.
const FORGET_MS = 6 * 60 * MINUTE;

const LIMIT_PATTERNS = [
  /usage limit/i,
  /hit your (?:usage )?limit/i,
  /limit (?:reached|exceeded)/i,
  /rate[ _-]?limit/i,
  /quota/i,
  /too many requests/i,
  /out of credits|insufficient (?:credits|balance)/i,
];

export function isProviderLimitError(text: string | null | undefined): boolean {
  return Boolean(text) && LIMIT_PATTERNS.some((pattern) => pattern.test(text!));
}

export const providerKey = (provider: string) => provider.toLowerCase().split("/")[0]!;

export interface ProviderLimit {
  provider: string;
  // The last refusal: when it came and on which run (the series key for the feed).
  refusedAt: number;
  runId: string;
  // "out": inside the window, or a probe is in flight; "probe": the window is over, one launch may try.
  state: "out" | "probe";
  until: number;
  why: string;
}

const failedAt = (run: RelayRun): number => Date.parse(run.endedAt ?? run.lastTurnAt ?? run.startedAt);

// A run refused by its provider: ended failed with a limit error, or still open with its turn failed so.
export function isLimitRefusal(run: RelayRun): boolean {
  if (run.endedAt) return run.outcome === "failed" && isProviderLimitError(run.lastError ?? run.detail);
  return run.lastTurn === "failed" && isProviderLimitError(run.lastError);
}

// Providers whose last refusal was not followed by a working run, from the relay's own runs.
export function providerLimits(runs: readonly RelayRun[], now: number, minutes = PROVIDER_LIMIT_MINUTES): Map<string, ProviderLimit> {
  const out = new Map<string, ProviderLimit>();
  const byProvider = new Map<string, RelayRun[]>();
  for (const run of runs) {
    if (!run.provider) continue;
    const key = providerKey(run.provider);
    byProvider.set(key, [...(byProvider.get(key) ?? []), run]);
  }
  for (const [provider, list] of byProvider) {
    const refusals = list.filter(isLimitRefusal);
    if (refusals.length === 0) continue;
    const last = refusals.reduce((a, b) => (failedAt(b) > failedAt(a) ? b : a));
    const refusedAt = failedAt(last);
    if (now - refusedAt > FORGET_MS) continue;
    const after = list.filter((r) => r.id !== last.id && !isLimitRefusal(r) && Date.parse(r.startedAt) > refusedAt);
    const worked = (r: RelayRun) =>
      r.endedAt !== null ? r.outcome !== "failed" || r.turns > 0 : r.lastTurn === "completed" || r.turns > 0 || now - Date.parse(r.startedAt) >= PROBE_GRACE_MS;
    if (after.some(worked)) continue;
    const until = refusedAt + minutes * MINUTE;
    const probing = after.some((r) => r.endedAt === null);
    if (now < until || probing) {
      out.set(provider, { provider, refusedAt, runId: last.id, state: "out", until, why: probing ? "проба идёт" : "окно" });
    } else {
      out.set(provider, { provider, refusedAt, runId: last.id, state: "probe", until, why: "окно прошло" });
    }
  }
  return out;
}
