import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { providerQuota } from "../server/provider-quota";
import { mergeUsage, readZerosubUsage, zerosubUsageEntries } from "../server/zerosub-usage";

const NOW = Date.parse("2026-12-18T16:00:00Z");
const LATER = "2026-12-20T19:00:00.000Z";

const state = {
  version: 1,
  accounts: [
    { id: "claude-main", family: "claude", signedIn: true, disabled: false },
    { id: "claude-work", family: "claude", signedIn: true, disabled: false },
    { id: "claude-off", family: "claude", signedIn: true, disabled: true },
    { id: "codex-main", family: "codex", signedIn: true, disabled: false },
  ],
};
const usage = {
  "claude-main": { windows: [{ id: "seven_day", usedPercent: 100, resetsAt: LATER }, { id: "weekly_fable", usedPercent: 0, resetsAt: LATER }] },
  "claude-work": { windows: [{ id: "five_hour", usedPercent: 23, resetsAt: LATER }, { id: "weekly_fable", usedPercent: 100, resetsAt: LATER }] },
  "claude-off": { windows: [{ id: "five_hour", usedPercent: 0, resetsAt: LATER }] },
  "codex-main": { windows: [{ id: "primary", usedPercent: 100, resetsAt: LATER }] },
};

describe("ZeroSub usage", () => {
  it("counts every enabled ZeroSub account of a provider", () => {
    const entries = zerosubUsageEntries(state, usage)!;
    expect(entries.filter((e) => e.providerId === "claude")).toHaveLength(2);
    // One Claude account is out for the week, the other still has room.
    expect(providerQuota(entries, "claude", "claude-opus-5-5", NOW)).toBe("available");
    // The Fable window is full only on the account that has weekly room left.
    expect(providerQuota(entries, "claude", "claude-fable-5-2", NOW)).toBe("exhausted");
    expect(providerQuota(entries, "codex", "gpt", NOW)).toBe("exhausted");
  });

  it("replaces Paseo's entries for providers ZeroSub manages and keeps the rest", () => {
    const merged = mergeUsage(
      [
        { providerId: "claude", status: "available", windows: [{ id: "weekly", summary: true, remainingPct: 0, resetsAt: LATER }] },
        { providerId: "glm", status: "available", windows: [] },
      ],
      zerosubUsageEntries(state, usage),
    )!;
    expect(merged.filter((e) => e.providerId === "claude")).toHaveLength(2);
    expect(merged.some((e) => e.providerId === "glm")).toBe(true);
    expect(mergeUsage(null, null)).toBeNull();
  });

  it("ignores missing or unreadable ZeroSub files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zerosub-test-"));
    try {
      expect(await readZerosubUsage(join(dir, "missing"))).toBeNull();
      await mkdir(join(dir, "zs"));
      await writeFile(join(dir, "zs", "state.json"), "{not json");
      await writeFile(join(dir, "zs", "usage.json"), "{}");
      expect(await readZerosubUsage(join(dir, "zs"))).toBeNull();
      expect(zerosubUsageEntries({ accounts: "nope" }, {})).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
