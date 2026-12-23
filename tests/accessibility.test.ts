import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";

// Resolve React from the webview package so both the component and renderer
// use the same installation. CI can run this before building workspace packages.
const fromWebview = createRequire(
  new URL("../apps/vscode-extension/package.json", import.meta.url),
);
vi.mock(
  "@kernivio/chat-engine",
  () => import("../packages/chat-engine/src/index"),
);
it("renders a keyboard-scrollable conversation and associated composer instructions", async () => {
  vi.stubGlobal("acquireVsCodeApi", () => ({ postMessage: vi.fn() }));
  try {
    const { Chat } = await import("../apps/vscode-extension/src/ChatPanel");
    const { createElement } = fromWebview("react");
    const { renderToStaticMarkup } = fromWebview("react-dom/server");
    const html = renderToStaticMarkup(createElement(Chat));
    const log = html.match(/<div[^>]*role="log"[^>]*>/)?.[0];
    expect(log).toMatch(/tabindex="0"/i);
    expect(log).toContain('aria-label="Conversation"');
    expect(log).toContain('aria-busy="false"');
    expect(html).toMatch(
      /<textarea[^>]*aria-describedby="kernivio-message-help"/,
    );
    expect(html).toMatch(/id="kernivio-message-help"[^>]*>[^<]*Shift\+Enter/);
    expect(html).toContain('aria-label="Attach context"');
    expect(html).toContain('aria-label="Conversation history"');
  } finally {
    vi.unstubAllGlobals();
  }
});
