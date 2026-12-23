import { Markdown } from "./Markdown";
import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { action, view, type View, attachmentKind } from "@kernivio/chat-engine";
import type { z } from "zod";
declare function acquireVsCodeApi(): {
  postMessage(data: unknown): void;
};
const api = acquireVsCodeApi();
function post(data: z.infer<typeof action>) {
  api.postMessage(action.parse(data));
}
export function Chat() {
  const [state, set] = useState<View>();
  const [input, change] = useState("");
  const bottom = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  const message = useRef<HTMLTextAreaElement>(null);
  const primary = useRef<HTMLButtonElement>(null);
  const busy = useRef(false);
  const restoreFocus = useRef(false);
  const stick = useRef(true);
  const sent = useRef(false);
  const drafts = useRef(new Map<string, string>());
  const active = useRef("");
  function write(text: string) {
    change(text);
    drafts.current.set(active.current, text);
  }
  useEffect(() => {
    function receive(e: MessageEvent) {
      const parsed = view.safeParse(e.data);
      if (!parsed.success) return;
      const next = parsed.data;
      if (next.active !== active.current) {
        active.current = next.active;
        for (const id of drafts.current.keys())
          if (!next.sessions.some((s) => s.id === id))
            drafts.current.delete(id);
        change(drafts.current.get(next.active) ?? "");
        sent.current = false;
      }
      if (sent.current) {
        if (next.busy) write("");
        sent.current = false;
      }
      // A disabled or removed control loses focus before layout effects run.
      // Leave readers who moved to the transcript or elsewhere undisturbed.
      if (busy.current !== next.busy) {
        restoreFocus.current = !!composer.current?.contains(
          document.activeElement,
        );
        busy.current = next.busy;
      }
      set(next);
    }
    window.addEventListener("message", receive);
    post({ type: "ready" });
    return () => window.removeEventListener("message", receive);
  }, []);
  useLayoutEffect(() => {
    if (restoreFocus.current) {
      restoreFocus.current = false;
      (state?.busy ? primary : message).current?.focus();
    }
  }, [state]);
  useEffect(() => {
    if (stick.current) bottom.current?.scrollIntoView({ block: "nearest" });
  }, [state?.turns.length, state?.turns.at(-1)?.answer]);
  const disabled = !state?.active || state.busy;
  function send() {
    if (disabled || !input.trim()) return;
    stick.current = true;
    sent.current = true;
    post({ type: "send", text: input.trim() });
  }
  return (
    <div className="chat">
      <header>
        <select
          aria-label="Conversation history"
          value={state?.active ?? ""}
          disabled={disabled}
          onChange={(e) => post({ type: "select", id: e.target.value })}
        >
          {state?.sessions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title}
            </option>
          ))}
        </select>
        <button disabled={disabled} onClick={() => post({ type: "new" })}>
          + New
        </button>
        <button disabled={disabled} onClick={() => post({ type: "delete" })}>
          Delete
        </button>
      </header>
      <div
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 45;
        }}
        className="thread"
        role="log"
        tabIndex={0}
        aria-busy={!!state?.busy}
        aria-label="Conversation"
      >
        {!state?.turns.length && (
          <div className="intro">
            <h2>Ask Kernivio</h2>
            <p>
              Ask about code or attach context from your editor. Messages stay
              local.
            </p>
            <small>
              For edits, select code and right-click to preview a change.
            </small>
          </div>
        )}
        {state?.turns.map((turn, i) => (
          <article key={i}>
            <div className="question">
              <small>{turn.labels.join(" · ")}</small>
              <div className="line">{turn.question}</div>
            </div>
            <div className="answer">
              <strong className="author">Kernivio</strong>
              <Markdown text={turn.answer} />
              {state.busy && i === state.turns.length - 1 ? (
                <small>Generating…</small>
              ) : turn.status !== "complete" ? (
                <small>
                  {turn.status === "limited"
                    ? "Output limit reached"
                    : turn.status === "failed"
                      ? "Response failed"
                      : "Stopped"}
                </small>
              ) : null}
            </div>
          </article>
        ))}
        <div ref={bottom} />
      </div>
      {state?.notice && <p role="status">{state.notice}</p>}
      <div className="composer" ref={composer}>
        {state?.labels.map((label, index) => (
          <button
            className="chip"
            aria-label={"Remove attachment " + label}
            key={index}
            disabled={disabled}
            onClick={() => {
              message.current?.focus();
              post({ type: "detach", index });
            }}
          >
            {label} ×
          </button>
        ))}
        <textarea
          ref={message}
          aria-label="Message Kernivio"
          aria-describedby="kernivio-message-help"
          placeholder="Ask about your code…"
          rows={3}
          value={input}
          disabled={disabled}
          maxLength={1500}
          onChange={(e) => write(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              send();
            }
          }}
        />
        <footer>
          <select
            value=""
            aria-label="Attach context"
            disabled={disabled}
            onChange={(e) =>
              post({
                type: "attach",
                kind: attachmentKind.parse(e.target.value),
              })
            }
          >
            <option value="" disabled>
              + Context
            </option>
            {attachmentKind.options.map((k) => (
              <option key={k} value={k}>
                {k === "terminal"
                  ? "Terminal excerpt"
                  : k[0]?.toUpperCase() + k.slice(1)}
              </option>
            ))}
          </select>
          {state?.canRetry && !state.busy && (
            <button
              disabled={!!state.labels.length}
              onClick={() => post({ type: "retry" })}
            >
              Retry
            </button>
          )}
          {state?.busy ? (
            <button
              ref={primary}
              className="primary"
              onClick={() => post({ type: "stop" })}
            >
              Stop
            </button>
          ) : (
            <button
              className="primary"
              disabled={disabled || !input.trim()}
              onClick={send}
            >
              Send
            </button>
          )}
        </footer>
      </div>
      <small id="kernivio-message-help">
        {state?.model || "Local Ollama"} · Enter to send · Shift+Enter for
        newline
      </small>
    </div>
  );
}
