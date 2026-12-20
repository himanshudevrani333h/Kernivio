import { z } from "zod";
export const settings = z.strictObject({ logging: z.boolean().default(false) });
export const status = z.strictObject({
  trusted: z.boolean(),
  logging: z.boolean(),
  invalid: z.boolean(),
});
export type Status = z.infer<typeof status>;
export interface WorkspacePort {
  isTrusted(): boolean;
  loggingPreference(): unknown;
}
export interface EventSink {
  appendLine(line: string): void;
}
export function snapshot(port: WorkspacePort): Status {
  const parsed = settings.safeParse({ logging: port.loggingPreference() });
  return {
    trusted: port.isTrusted(),
    logging: parsed.success && parsed.data.logging,
    invalid: !parsed.success,
  };
}
// Never serialize arbitrary messages, exceptions or configuration.
export function logStatus(sink: EventSink, current: Status): void {
  if (current.logging && !current.invalid)
    sink.appendLine(current.trusted ? "status: trusted" : "status: restricted");
}
