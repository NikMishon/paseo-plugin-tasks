// Relay settings (design/README.md §4). No file means the relay is off.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const workHoursSchema = z.object({
  timezone: z.string().default("UTC"),
  days: z.array(z.number().int().min(1).max(7)).default([1, 2, 3, 4, 5, 6, 7]),
  from: z.string().regex(/^\d{2}:\d{2}$/),
  to: z.string().regex(/^\d{2}:\d{2}$/),
});

const executorSchema = z.object({
  preset: z.string().min(1),
  fallbackPreset: z.string().nullable().default(null),
  // First preset whose provider differs from the executor's is used (§14).
  reviewPresets: z.array(z.string().min(1)).default([]),
});

const chainSchema = z.object({
  id: z.string().min(1),
  enabled: z.boolean().default(true),
  mode: z.enum(["live", "dry-run"]).default("dry-run"),
  paused: z.boolean().default(false),
  concurrency: z.number().int().min(0).default(1),
  // Fewer ready Todo tasks than this → the handoff refills from Backlog (§19b).
  todoMin: z.number().int().min(0).default(3),
  projects: z.array(z.string().min(1)).min(1),
  // Inbox project (UNS): its new cards go to the handoff first, to be moved to their project.
  inbox: z.string().nullable().default(null),
  homeTask: z.string().min(1),
  planFile: z.string().nullable().default(null),
  handoff: z.object({
    preset: z.string().min(1),
    fallbackPreset: z.string().nullable().default(null),
    triageBatch: z.number().int().min(1).default(10),
  }),
  // Epic lead: stage 4, accepted and ignored for now.
  lead: z.unknown().optional(),
  executors: z.record(z.string(), executorSchema),
  limits: z.object({
    launchesPerDay: z.number().int().min(0).default(20),
    runsPerTaskPerDay: z.number().int().min(1).default(3),
    maxReworks: z.number().int().min(0).default(2),
  }).default({ launchesPerDay: 20, runsPerTaskPerDay: 3, maxReworks: 2 }),
  workHours: workHoursSchema.nullable().default(null),
  reportGraceMinutes: z.number().min(0).default(2),
  handoffTimeoutMinutes: z.number().min(1).default(15),
  // Refill alone wakes the handoff at most this often while Todo is not empty (PLG-30).
  refillEveryMinutes: z.number().min(0).default(30),
  askLeadHoldMinutes: z.number().min(1).default(30),
  archiveHandoffAgents: z.boolean().default(true),
});

const DEFAULT_SKILLS = {
  executor: "relay-executor",
  reviewer: "relay-reviewer",
  handoff: "relay-handoff",
  lead: "epic-lead",
};

// One board (owner 2026-12-26): one set of settings for every connected project.
// Project specifics are derived (repo and branch from the Paseo link, worktree or
// shared folder from the executor preset); presets are per role. `byProject` is the
// transitional map to the projects' existing presets until presets go by quota (§19a).
const boardPresetsSchema = z.object({
  executor: z.string().min(1),
  executorFallback: z.string().nullable().default(null),
  reviewers: z.array(z.string().min(1)).default([]),
  handoff: z.string().min(1),
  handoffFallback: z.string().nullable().default(null),
  byProject: z.record(z.string(), z.object({
    executor: z.string().min(1).optional(),
    executorFallback: z.string().nullable().optional(),
    reviewers: z.array(z.string().min(1)).optional(),
  })).default({}),
});

const boardSchema = z.object({
  version: z.literal(2),
  // Key of the board's history in the database (runs, chain state); keep it when editing.
  id: z.string().min(1).default("board"),
  enabled: z.boolean().default(true),
  mode: z.enum(["live", "dry-run"]).default("dry-run"),
  paused: z.boolean().default(false),
  // Default: every project on the board ("*"); a list narrows it.
  projects: z.array(z.string().min(1)).min(1).default(["*"]),
  concurrency: z.number().int().min(0).default(3),
  maxAgents: z.number().int().min(0).default(4),
  urgentExtra: z.number().int().min(0).default(1),
  todoMin: z.number().int().min(0).default(3),
  inbox: z.string().nullable().default(null),
  homeTask: z.string().min(1),
  planFile: z.string().nullable().default(null),
  notifyCommand: z.array(z.string()).min(1).nullable().default(null),
  presets: boardPresetsSchema,
  triageBatch: z.number().int().min(1).default(10),
  limits: z.object({
    launchesPerDay: z.number().int().min(0).default(40),
    runsPerTaskPerDay: z.number().int().min(1).default(3),
    maxReworks: z.number().int().min(0).default(2),
  }).default({ launchesPerDay: 40, runsPerTaskPerDay: 3, maxReworks: 2 }),
  workHours: workHoursSchema.nullable().default(null),
  reportGraceMinutes: z.number().min(0).default(2),
  handoffTimeoutMinutes: z.number().min(1).default(15),
  // Refill alone wakes the handoff at most this often while Todo is not empty (PLG-30).
  refillEveryMinutes: z.number().min(0).default(30),
  askLeadHoldMinutes: z.number().min(1).default(30),
  archiveHandoffAgents: z.boolean().default(true),
  skills: z.record(z.string(), z.string()).optional(),
  labels: z.record(z.string(), z.string()).default({}),
  lead: z.unknown().optional(),
  archive: z.unknown().optional(),
});

export const LABEL_KEYS = ["question", "urgent", "approve", "owner", "rework", "rethink", "waiting", "ask-lead", "bug", "task", "epic", "later"] as const;
export type LabelKey = (typeof LABEL_KEYS)[number];

const relaySchema = z.object({
  version: z.literal(1),
  notifyCommand: z.array(z.string()).min(1).nullable().default(null),
  maxAgents: z.number().int().min(0).default(3),
  urgentExtra: z.number().int().min(0).default(1),
  skills: z.object({
    executor: z.string().default(DEFAULT_SKILLS.executor),
    reviewer: z.string().default(DEFAULT_SKILLS.reviewer),
    handoff: z.string().default(DEFAULT_SKILLS.handoff),
    lead: z.string().default(DEFAULT_SKILLS.lead),
  }).default(DEFAULT_SKILLS),
  labels: z.record(z.string(), z.string()).default({}),
  // Archive: stage 3, accepted and ignored for now.
  archive: z.unknown().optional(),
  chains: z.array(chainSchema).default([]),
}).superRefine((config, ctx) => {
  const ids = new Set<string>();
  for (const chain of config.chains) {
    if (ids.has(chain.id)) ctx.addIssue({ code: "custom", message: `duplicate chain id "${chain.id}"` });
    ids.add(chain.id);
    for (const prefix of chain.projects) {
      if (!chain.executors[prefix] && !chain.executors["*"]) {
        ctx.addIssue({ code: "custom", message: `chain "${chain.id}": no executor preset for project ${prefix}` });
      }
    }
  }
});

// The board is read into the one-chain shape the relay works with.
function boardToRelay(board: z.infer<typeof boardSchema>): unknown {
  const { presets } = board;
  const forProject = (own: z.infer<typeof boardPresetsSchema>["byProject"][string]) => ({
    preset: own.executor ?? presets.executor,
    fallbackPreset: own.executor ? (own.executorFallback ?? null) : presets.executorFallback,
    reviewPresets: own.reviewers ?? presets.reviewers,
  });
  // "*" is every project without an entry of its own (server/relay/board.ts).
  const prefixes = new Set([...board.projects, ...Object.keys(presets.byProject)].map((p) => p.toUpperCase()));
  prefixes.add("*");
  const executors = Object.fromEntries(
    [...prefixes].map((prefix) => [prefix, forProject(prefix === "*" ? {} : presets.byProject[prefix] ?? Object.entries(presets.byProject).find(([k]) => k.toUpperCase() === prefix)?.[1] ?? {})]),
  );
  return {
    version: 1,
    notifyCommand: board.notifyCommand,
    maxAgents: board.maxAgents,
    urgentExtra: board.urgentExtra,
    ...(board.skills ? { skills: board.skills } : {}),
    labels: board.labels,
    archive: board.archive,
    chains: [{
      id: board.id,
      enabled: board.enabled,
      mode: board.mode,
      paused: board.paused,
      concurrency: board.concurrency,
      todoMin: board.todoMin,
      inbox: board.inbox,
      projects: board.projects,
      homeTask: board.homeTask,
      planFile: board.planFile,
      handoff: { preset: presets.handoff, fallbackPreset: presets.handoffFallback, triageBatch: board.triageBatch },
      lead: board.lead,
      executors,
      limits: board.limits,
      workHours: board.workHours,
      reportGraceMinutes: board.reportGraceMinutes,
      handoffTimeoutMinutes: board.handoffTimeoutMinutes,
      refillEveryMinutes: board.refillEveryMinutes,
      askLeadHoldMinutes: board.askLeadHoldMinutes,
      archiveHandoffAgents: board.archiveHandoffAgents,
    }],
  };
}

export type RelayConfig = z.infer<typeof relaySchema>;
export type ChainConfig = RelayConfig["chains"][number];
export type ExecutorConfig = z.infer<typeof executorSchema>;
export type WorkHours = z.infer<typeof workHoursSchema>;

export type RelayConfigResult =
  | { status: "missing" }
  | { status: "invalid"; error: string }
  | { status: "ok"; config: RelayConfig };

export function relayConfigPath(dataDir: string): string {
  return join(dataDir, "relay.json");
}

// relay.json may carry // and /* */ comments (the plan's example does).
export function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

export function parseRelayConfig(text: string): RelayConfigResult {
  let raw: unknown;
  try {
    raw = JSON.parse(stripJsonComments(text));
  } catch (error) {
    return { status: "invalid", error: `relay.json is not valid JSON: ${(error as Error).message}` };
  }
  // version 2: one board (current); version 1: chains (old files keep working).
  if (raw && typeof raw === "object" && (raw as { version?: unknown }).version === 2) {
    const board = boardSchema.safeParse(raw);
    if (!board.success) {
      return {
        status: "invalid",
        error: board.error.issues.map((issue) => `${issue.path.join(".") || "relay.json"}: ${issue.message}`).join("; "),
      };
    }
    raw = boardToRelay(board.data);
  }
  const parsed = relaySchema.safeParse(raw);
  if (!parsed.success) {
    return {
      status: "invalid",
      error: parsed.error.issues.map((issue) => `${issue.path.join(".") || "relay.json"}: ${issue.message}`).join("; "),
    };
  }
  return { status: "ok", config: parsed.data };
}

// Re-read on every reconcile, so edits (concurrency, pause) apply without a restart.
export function readRelayConfig(dataDir: string): RelayConfigResult {
  let text: string;
  try {
    text = readFileSync(relayConfigPath(dataDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    return { status: "invalid", error: `relay.json cannot be read: ${(error as Error).message}` };
  }
  return parseRelayConfig(text);
}

export function labelName(config: RelayConfig, key: LabelKey): string {
  return config.labels[key] ?? key;
}
