import { it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import {
  setupPanel,
  setupAction,
} from "../apps/vscode-extension/src/setupPanel";
import { SetupScreen } from "../apps/vscode-extension/src/SetupScreen";
import { setupProgress, registry } from "../packages/inference-core/src/index";
const app = createRequire(
  new URL("../apps/vscode-extension/package.json", import.meta.url),
);
const { createElement } = app("react"),
  { renderToStaticMarkup } = app("react-dom/server");
const base = {
  type: "setupState",
  page: "welcome",
  message: "",
  detail: [],
  candidates: [],
  agent: false,
  optional: false,
  canInstall: false,
  steps: setupProgress().steps,
};
function render(extra: object = {}) {
  return renderToStaticMarkup(
    createElement(SetupScreen, {
      state: setupPanel.parse({ ...base, ...extra }),
      send: vi.fn(),
    }),
  );
}
it("starts with a local welcome and no composer, send, model or mode controls", () => {
  const html = render();
  expect(html).toContain("Your code. Your AI.");
  expect(html).toContain("get started");
  expect(html).not.toMatch(/<textarea|<select|>Send<|>Verify locally/);
  expect(render({ page: "restricted" })).toContain("Workspace Trust");
  expect(render({ page: "complete", limited: true })).not.toContain(
    "Start coding",
  );
  expect(html).toContain("AI coding agent");
});
it("renders accessible progress and only supported actions", () => {
  const html = render({ page: "working" });
  expect(html).toContain('aria-label="Overall setup progress"');
  expect(html).toContain('aria-live="polite"');
  expect(html).toContain("Cancel");
  expect(html).not.toContain("Start coding");
  const pick = render({
    page: "choose",
    operationId: randomUUID(),
    candidates: [
      { digest: registry[0]!.digest, name: "Local", reason: "fits" },
    ],
  });
  expect(pick).toContain("Verify locally");
  expect(pick).not.toContain("Start coding");
  expect(render({ page: "complete" })).toContain("Start coding");
});
it("rejects arbitrary webview parameters and invalid progress", () => {
  const verify = {
    type: "setup",
    action: "verify",
    operationId: randomUUID(),
    digest: registry[0]!.digest,
    optional: false,
  };
  expect(setupAction.safeParse(verify).success).toBe(true);
  for (const bad of [
    { ...verify, approved: true },
    { ...verify, digest: "latest" },
    { ...verify, operationId: "bad" },
    { type: "setup", action: "scan", path: "C:/user" },
    { type: "setup", action: "grant" },
  ])
    expect(setupAction.safeParse(bad).success).toBe(false);
  expect(setupPanel.safeParse({ ...base, steps: [] }).success).toBe(false);
});

it("guides Mac installation without accepting webview-provided launch targets", () => {
  const html = render({ page: "error", guide: "mac" });
  expect(html).toContain("Download Ollama");
  expect(html).toContain("Open Ollama");
  expect(html).toContain("Detect installation again");
  expect(html).not.toContain("Setup needs attention");
  expect(
    setupAction.safeParse({
      type: "setup",
      action: "openRuntime",
      path: "/tmp/demo",
    }).success,
  ).toBe(false);
  expect(render({ page: "error", resetPreference: true })).toContain(
    "Clear model pin",
  );
});
