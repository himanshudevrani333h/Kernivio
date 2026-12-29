import { z } from "zod";

export const goals = z.enum(["agent", "suggest", "plan", "custom"]);
export const setupAction = z.discriminatedUnion("action", [
  z.strictObject({
    type: z.literal("setup"),
    action: z.enum([
      "status",
      "cancel",
      "enter",
      "limited",
      "manage",
      "downloadRuntime",
      "openRuntime",
      "detectRuntime",
      "resetPreference",
      "install",
      "configure",
      "diagnose",
      "trust",
    ]),
  }),
  z.strictObject({
    type: z.literal("setup"),
    action: z.literal("scan"),
    goal: goals.optional(),
  }),
  z.strictObject({
    type: z.literal("setup"),
    action: z.literal("verify"),
    operationId: z.uuid(),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    optional: z.boolean(),
  }),
]);
export type SetupAction = z.infer<typeof setupAction>;
export const setupPanel = z.strictObject({
  type: z.literal("setupState"),
  page: z.enum([
    "welcome",
    "working",
    "choose",
    "error",
    "complete",
    "chat",
    "restricted",
  ]),
  message: z.string().max(400),
  detail: z.array(z.string().max(360)).max(24),
  operationId: z.uuid().optional(),
  candidates: z
    .array(
      z.strictObject({
        digest: z.string().regex(/^[a-f0-9]{64}$/),
        name: z.string().max(80),
        reason: z.string().max(160),
      }),
    )
    .max(8),
  steps: z
    .array(
      z.strictObject({
        name: z.string().max(80),
        status: z.enum([
          "pending",
          "in progress",
          "completed",
          "paused",
          "cancelled",
          "skipped",
          "action required",
          "failed",
        ]),
        reason: z.string().max(160).optional(),
      }),
    )
    .length(8),
  agent: z.boolean(),
  goal: goals.optional(),
  limited: z.boolean().optional(),
  limitation: z.string().max(300).optional(),
  optional: z.boolean(),
  canInstall: z.boolean(),
  guide: z.enum(["mac", "windows", "linux"]).optional(),
  resetPreference: z.boolean().optional(),
  transfer: z
    .strictObject({
      name: z.string().max(80),
      completed: z.number().int().nonnegative(),
      total: z.number().int().positive().nullable(),
      bytesPerSecond: z.number().nonnegative().nullable(),
      remainingSeconds: z.number().nonnegative().nullable(),
    })
    .optional(),
});
export type SetupPanel = z.infer<typeof setupPanel>;
