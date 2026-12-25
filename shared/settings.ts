import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const tasksSettings = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: z.object({
    autoInjectCliAndMcp: z.boolean().default(true),
    autoInjectInstructions: z.boolean().default(true),
    defaultView: z.enum(["list", "board"]).default("board"),
    showCompletedInBoard: z.boolean().default(true),
    collapsedBoardColumns: z.array(z.string()).default([]),
    hideSubtasksOnBoard: z.boolean().default(false), // fork: epic board (FORK.md)
    reportSilentSubtaskAgents: z.boolean().default(false),
    requireReviewEvidence: z.boolean().default(false),
    allowTaskDelete: z.boolean().default(false),
  }),
});

export type TasksSettingsValues = z.output<typeof tasksSettings.schema>;
