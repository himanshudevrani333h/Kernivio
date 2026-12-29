import { action, view } from "@kernivio/chat-engine";
import { z } from "zod";

import { mode, modeMap } from "./modes";
export { mode, type Mode } from "./modes";
const workspaceMode = mode.exclude(["ask"]);
const reference = {
  revision: z.string().uuid(),
  turn: z.number().int().min(0).max(19),
  block: z.number().int().min(0).max(2047),
};
export const request = z.union([
  action,
  z.strictObject({
    type: z.literal("draft"),
    id: z.string().uuid(),
    text: z.string().max(1500),
    mode,
  }),
  z.strictObject({
    type: z.literal("task"),
    mode: workspaceMode,
    text: z.string().trim().min(1).max(512),
  }),
  z.strictObject({ type: z.literal("apply"), ...reference }),
  z.strictObject({
    type: z.enum(["implement", "editPlan"]),
    revision: reference.revision,
    turn: reference.turn,
  }),
  z.strictObject({ type: z.enum(["configureAgent", "diagnoseAgent"]) }),
  z.strictObject({ type: z.literal("copy"), ...reference }),
  z.strictObject({
    type: z.enum([
      "models",
      "choose",
      "settings",
      "workspace",
      "refresh",
      "hardware",
      "activity",
    ]),
  }),
]);
export type Request = z.infer<typeof request>;
export const panel = view.extend({
  active: z.union([z.literal(""), z.string().uuid()]),
  sessions: z
    .array(z.strictObject({ id: z.string().uuid(), title: z.string().max(48) }))
    .max(10),
  labels: z.array(z.string().max(200)).max(5),
  turns: view.shape.turns.max(20),
  revision: z.string().uuid(),
  draft: z.string().max(1500),
  mode,
  workspace: z.boolean(),
  modes: modeMap.optional(),
  agentModel: z.string().max(80).optional(),
  activity: z.array(z.string().max(240)).max(20),
  runtime: z.strictObject({
    status: z.enum(["Checking", "Connected", "Offline", "Unavailable"]),
    selection: z.string().max(80),
    detail: z.string().max(240),
    count: z.number().int().nonnegative(),
  }),
});
export type Panel = z.infer<typeof panel>;

// Identical offsets in both processes. Never accept replacement text or paths
// from the browser. An unfinished fence is display-only during streaming.
export function sections(text: string) {
  const chunks: { body: string; language?: string; closed?: boolean }[] = [];
  let language: string | undefined;
  let lines: string[] = [];
  for (const line of text.replaceAll("\r\n", "\n").split("\n")) {
    const fence = /^\s*\x60{3}([^\x60]*)$/.exec(line);
    if (fence && language === undefined) {
      if (lines.length) chunks.push({ body: lines.join("\n") });
      lines = [];
      language = fence[1]!.trim().slice(0, 40) || "code";
    } else if (fence && !fence[1]!.trim()) {
      chunks.push({
        body: lines.join("\n"),
        language: language!,
        closed: true,
      });
      lines = [];
      language = undefined;
    } else lines.push(line);
  }
  if (lines.length || language !== undefined)
    chunks.push(
      language === undefined
        ? { body: lines.join("\n") }
        : { body: lines.join("\n"), language, closed: false },
    );
  return chunks;
}
