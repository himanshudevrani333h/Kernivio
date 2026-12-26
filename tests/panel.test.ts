import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { request, sections, panel } from "../apps/vscode-extension/src/panel";
import { Markdown } from "../apps/vscode-extension/src/Markdown";
vi.mock(
  "@kernivio/chat-engine",
  () => import("../packages/chat-engine/src/index"),
);
const fromApp = createRequire(
  new URL("../apps/vscode-extension/package.json", import.meta.url),
);
it("registers a single movable secondary view and keeps the old view ID", () => {
  const { engines, contributes } = fromApp("./package.json");
  expect(engines.vscode).toBe("^1.106.0");
  const icon = "media/agent.svg";
  expect(contributes.viewsContainers.secondarySidebar[0].id).toMatch(
    /^[a-zA-Z0-9_-]+$/,
  );
  expect(contributes.viewsContainers).toEqual({
    secondarySidebar: [{ id: "kernivio-agent", title: "Kernivio", icon }],
  });
  expect(contributes.views).toEqual({
    "kernivio-agent": [
      { id: "kernivio.status", type: "webview", name: "Kernivio", icon },
    ],
  });
  const svg = readFileSync(fromApp.resolve("./" + icon), "utf8");
  expect(svg).toContain('fill="currentColor"');
  expect(svg).not.toMatch(/<script|href|onload/i);
});
const revision = randomUUID();
it("allows only bounded, host-resolved requests and workspace modes", () => {
  const apply = { type: "apply", revision, turn: 0, block: 1 };
  expect(request.parse(apply)).toEqual(apply);
  for (const value of [
    { ...apply, code: "evil" },
    { ...apply, turn: 20 },
    { ...apply, revision: "" },
    { type: "workspace", path: "../secret" },
    { type: "command", id: "workbench.foo" },
    { type: "send", text: "ok", mode: "agent" },
    { type: "task", mode: "debug", text: "x".repeat(513) },
    { type: "task", mode: "unknown", text: "ok" },
    { type: "draft", id: revision, text: "x".repeat(1501), mode: "ask" },
  ])
    expect(request.safeParse(value).success).toBe(false);
  for (const mode of ["plan", "edit", "debug", "agent"])
    expect(
      request.safeParse({ type: "task", mode, text: "task" }).success,
    ).toBe(true);
  expect(panel.safeParse({ revision, active: "x", busy: false }).success).toBe(
    false,
  );
});
it("renders code as escaped text and only enables actions for closed complete blocks", () => {
  const fence = String.fromCharCode(96).repeat(3);
  const text = [
    "**Good**",
    fence + "ts",
    "const x = '<img src=x onerror=bad>';",
    fence,
    "More",
    fence + "js",
    "incomplete",
  ].join("\r\n");
  expect(sections(text)[1]).toMatchObject({
    language: "ts",
    closed: true,
    body: "const x = '<img src=x onerror=bad>';",
  });
  expect(sections(text).at(-1)?.closed).toBe(false);
  const render = (enabled: boolean) =>
    fromApp("react-dom/server").renderToStaticMarkup(
      fromApp("react").createElement(Markdown, {
        text,
        turn: 0,
        revision,
        enabled,
        post: vi.fn(),
      }),
    );
  const html = render(true);
  expect(html).toContain('class="keyword"');
  expect(html).toContain("&lt;img");
  expect(html).not.toContain("<img");
  expect(html.match(/>Apply/g)).toHaveLength(1);
  expect(render(false)).not.toContain("<button");
});
