import { it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import {
  action,
  lineReviewComment,
  lineReviewRequest,
  Conversations,
  fresh,
  history,
  messages,
  replacement,
  type Turn,
} from "../packages/chat-engine/src/index";
import { Ollama, registry } from "../packages/inference-core/src/index";
import { Markdown } from "../apps/vscode-extension/src/Markdown";
it("limits review inputs and rejects model-supplied locations or controls", () => {
  expect(lineReviewRequest("return a/b").prompt).toContain("return a/b");
  for (const line of [" ", "a\nb", "界".repeat(334)])
    expect(() => lineReviewRequest(line)).toThrow();
  expect(lineReviewComment('{"comment":" Check zero. "}')).toBe("Check zero.");
  for (const comment of ["", "a\nb", "x\u202ey", "a".repeat(513)])
    expect(() => lineReviewComment(JSON.stringify({ comment }))).toThrow();
  expect(() => lineReviewComment('{"comment":"test","line":2}')).toThrow();
});
const requireFromApp = createRequire(
  new URL("../apps/vscode-extension/package.json", import.meta.url),
);
const { renderToStaticMarkup } = requireFromApp("react-dom/server");
const { createElement } = requireFromApp("react");
const signal = new AbortController().signal;
function memory() {
  let saved: string | undefined;
  return {
    read: async () => saved,
    write: async (value: string) => {
      saved = value;
    },
  };
}
const done = { truncated: false };
const success = async () => done;
const quiet = () => {};
it("persists turns without raw attachment fields and isolates retry state", async () => {
  const store = memory();
  const chat = await Conversations.load(store, randomUUID());
  const items = [{ label: "Selection", body: "private fixture" }];
  await chat.send(
    "Explain",
    items,
    false,
    signal,
    async (input, emit) => {
      expect(input.at(-1)?.content).toContain("private fixture");
      emit("First ");
      emit("second");
      return done;
    },
    quiet,
  );
  expect(chat.retry()).toEqual(items);
  expect(await store.read()).not.toContain("private fixture");
  const restored = await Conversations.load(store, randomUUID());
  expect(restored.data).toEqual(chat.data);
  expect(restored.retry()).toBeUndefined();
  expect(restored.session.turns[0]?.answer).toBe("First second");
});
it("does not silently reset invalid history", async () => {
  const store = memory();
  await store.write("invalid");
  await expect(Conversations.load(store, randomUUID())).rejects.toThrow();
  expect(await store.read()).toBe("invalid");
  const invalid = fresh(randomUUID());
  invalid.active = randomUUID();
  expect(history.safeParse(invalid).success).toBe(false);
});
it("records a partial cancellation, prevents late chunks and replaces on retry", async () => {
  const chat = await Conversations.load(memory(), randomUUID());
  const abort = new AbortController();
  await chat.send(
    "Ask",
    [],
    false,
    abort.signal,
    async (_, emit) => {
      emit("partial");
      abort.abort();
      emit("late");
      return done;
    },
    quiet,
  );
  expect(chat.session.turns[0]).toMatchObject({
    answer: "partial",
    status: "stopped",
  });
  await chat.send(
    "Ask",
    [],
    true,
    signal,
    async (input, emit) => {
      expect(input).toHaveLength(2);
      emit("new");
      return done;
    },
    quiet,
  );
  expect(chat.session.turns).toHaveLength(1);
  expect(chat.session.turns[0]).toMatchObject({
    status: "complete",
    answer: "new",
  });
});
it("bounds history and excludes failed turns", async () => {
  const chat = await Conversations.load(memory(), randomUUID());
  for (let i = 0; i < 21; i++)
    await chat.send("turn " + i, [], false, signal, success, quiet);
  expect(chat.session.turns).toHaveLength(20);
  await expect(
    chat.send(
      "fail",
      [],
      false,
      signal,
      async () => {
        throw Error("offline");
      },
      quiet,
    ),
  ).rejects.toThrow();
  expect(chat.session.turns.at(-1)?.status).toBe("failed");
  expect(
    messages("next", [], chat.session.turns).map((m) => m.content),
  ).not.toContain("fail");
});
it("keeps role boundaries, limits UTF-8 bytes, rejects oversized attachments", () => {
  const prior: Turn = {
    question: "old",
    answer: "漢".repeat(2000),
    labels: [],
    status: "complete",
  };
  const result = messages("latest", [], [prior]);
  expect(result.map((m) => m.role)).toEqual([
    "system",
    "user",
    "assistant",
    "user",
  ]);
  expect(
    result.reduce((n, m) => n + Buffer.byteLength(m.content) + 16, 0),
  ).toBeLessThanOrEqual(1536);
  expect(() =>
    messages("test", [{ label: "file", body: "a".repeat(1600) }], []),
  ).toThrow(/large/);
  expect(messages("edit", [], [prior], true)).toHaveLength(2);
});
it.each([
  { type: "execute", command: "anything" },
  { type: "attach", kind: "selection", path: "outside" },
  { type: "send", text: " " },
  { type: "detach", index: -1 },
  { type: "delete", id: "other" },
  { type: "send", text: "a".repeat(1501) },
])("rejects untrusted message %#", (data) =>
  expect(action.safeParse(data).success).toBe(false),
);
const fence = String.fromCharCode(96).repeat(3);
it("renders streaming markdown and code as inert text", () => {
  const raw =
    '# Heading\n**bold**\n<img src="file:bad" onerror="bad"> [x](command:bad)\n' +
    fence +
    "ts\n<script>x</script>";
  const html = renderToStaticMarkup(createElement(Markdown, { text: raw }));
  expect(html).toContain("<strong>bold</strong>");
  expect(html).toContain("<pre");
  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toMatch(/<(script|img|a)\b/);
});
it("unwraps one code fence and rejects partial, empty, ambiguous or hidden edits", () => {
  const sample = fence + "ts\n  return x;\n" + fence;
  expect(replacement(sample, false)).toBe("  return x;");
  expect(replacement(sample.replaceAll("\n", "\r\n"), false)).toBe(
    "  return x;",
  );
  for (const text of [
    fence + sample,
    "first\rsecond",
    "first\r",
    fence + "\u202ets\nvalue\n" + fence,
    sample + sample,
    sample + " explanation",
    " ",
    "x\u202e",
    fence + "ts\nx",
  ])
    expect(() => replacement(text, false)).toThrow();
  expect(() => replacement("x", true)).toThrow();
});
it("checks digest before chat and never sends prompts to a remote alias", async () => {
  const model = registry[0]!;
  const mock = vi.fn(async () =>
    Response.json({ models: [{ ...model, remote_host: "remote" }] }),
  );
  await expect(
    new Ollama(mock).chat(model, messages("hello", [], []), signal, quiet),
  ).rejects.toThrow(/blocked/);
  expect(mock).toHaveBeenCalledTimes(1);
});
it("rejects incomplete chat without reporting success", async () => {
  const model = registry[0]!;
  const provider = new Ollama(async (url) =>
    String(url).endsWith("tags")
      ? Response.json({ models: [model] })
      : Response.json({
          message: { role: "assistant", content: "partial" },
          done: false,
        }),
  );
  await expect(
    provider.chat(model, messages("hello", [], []), signal, quiet),
  ).rejects.toThrow(/Incomplete/);
});
