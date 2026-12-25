// Fork: relay pause / status RPCs for the board button (FORK.md, design §4.1).
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const relayStatusSchema = z.object({
  state: z.enum(["off", "error", "running", "paused", "asleep", "no-quota"]),
  label: z.string(),
  paused: z.boolean(),
  working: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  pausedAt: z.string().nullable(),
  pausedBy: z.string().nullable(),
  // Where the pause comes from: the button/CLI (database) or relay.json.
  source: z.enum(["button", "file"]).nullable(),
  detail: z.string().nullable(),
  // Time of the last relay pass the counts come from.
  at: z.string().nullable(),
});

export type RelayStatus = z.infer<typeof relayStatusSchema>;

export const relayStatusRpc = defineRpc({
  name: "tasks.relay_status",
  input: z.object({}).strict(),
  output: relayStatusSchema,
});

export const relaySetPausedRpc = defineRpc({
  name: "tasks.relay_set_paused",
  input: z.object({ paused: z.boolean() }).strict(),
  output: relayStatusSchema,
});
