import { expect, it } from "vitest";
import {
  snapshot,
  settings,
  status,
  logStatus,
} from "../packages/foundation/src/index";
it.each([undefined, false, true, "secret", null])(
  "handles preference %s",
  (value) => {
    const state = snapshot({
      isTrusted: () => false,
      loggingPreference: () => value,
    });
    expect(state).toEqual({
      trusted: false,
      logging: value === true,
      invalid: value !== undefined && typeof value !== "boolean",
    });
    const lines: string[] = [];
    logStatus({ appendLine: (line) => lines.push(line) }, state);
    expect(lines).toEqual(value === true ? ["status: restricted"] : []);
  },
);
it("rejects additional settings and malformed state", () => {
  expect(settings.safeParse({ token: "secret" }).success).toBe(false);
  expect(
    status.safeParse({ logging: false, trusted: "yes", invalid: false })
      .success,
  ).toBe(false);
});
