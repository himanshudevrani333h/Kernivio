import { Markdown } from "./Markdown";
import { useState, useRef, useEffect, useLayoutEffect } from "react";
import { attachmentKind } from "@kernivio/chat-engine";
import {
  request,
  panel,
  mode,
  type Mode,
  type Request,
  type Panel,
} from "./panel";

declare function acquireVsCodeApi(): { postMessage(data: unknown): void };
export const api = acquireVsCodeApi();
function post(data: Request) {
  api.postMessage(request.parse(data));
}
const icons = {
  send: "M12 20V4m-7 7 7-7 7 7",
  stop: "M6 6h12v12H6z",
  trash: "M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
  code: "M8 6l-6 6 6 6m8-12 6 6-6 6M14 4l-4 16",
  test: "M9 3h6m-5 0v7L4 20h16l-6-10V3m-6 11h8",
  fix: "M4 12h16m-9-8H6v16h5m4-12 5 4-5 4",
  add: "M4 12h16M12 4v16",
  chevron: "M6 9l6 6 6-6",
  refresh: "M20 10a8 8 0 1 0-2 8m2-14v6h-6",
  chip: "M5 5h14v14H5zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3M9 9h6v6H9z",
};
function Icon({ name }: { name: keyof typeof icons }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      width="16"
      height="16"
      fill={name === "stop" ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={icons[name]} />
    </svg>
  );
}
function Mark() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="36"
      height="36"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M3 3h4v18H3zM7 12l9-9h5.5l-9 9 9 9H16z" />
    </svg>
  );
}
const starters = [
  [
    "code",
    "Explain a function",
    "Explain how this function works and where it could fail.",
  ],
  [
    "test",
    "Write unit tests",
    "Write tests for the attached code, including edge cases.",
  ],
  ["fix", "Find a bug", "Check this code for bugs and suggest a minimal fix."],
] as const;
const permissions = {
  ask: "Ask about your code. Attach context explicitly.",
  plan: "Plan in this conversation. No workspace tools or changes.",
  edit: "Workspace edits require approval. No process execution.",
  agent: "Workspace edits and processes require separate approval.",
  debug: "Review diagnostics and approve tests. No file edits.",
};
export function Chat() {
  const [state, set] = useState<Panel>();
  const [input, change] = useState("");
  const [selected, select] = useState<Mode>("ask");
  const thread = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  const message = useRef<HTMLTextAreaElement>(null);
  const primary = useRef<HTMLButtonElement>(null);
  const prior = useRef<Panel | undefined>(undefined);
  const restore = useRef(false),
    stick = useRef(true);
  function write(text: string, value = selected) {
    change(text);
    select(value);
    if (state?.active)
      post({ type: "draft", id: state.active, text, mode: value });
  }
  useEffect(() => {
    function receive(e: MessageEvent) {
      const parsed = panel.safeParse(e.data);
      if (!parsed.success) return;
      const next = parsed.data,
        previous = prior.current;
      if (previous?.active !== next.active) {
        stick.current = true;
        change(next.draft);
        select(next.mode);
      } else if (next.busy && !previous?.busy) {
        change(next.draft);
      }

      if (previous?.busy !== next.busy)
        restore.current = !!composer.current?.contains(document.activeElement);
      prior.current = next;
      set(next);
    }
    window.addEventListener("message", receive);
    post({ type: "ready" });
    return () => window.removeEventListener("message", receive);
  }, []);
  useLayoutEffect(() => {
    if (restore.current) {
      restore.current = false;
      (state?.busy ? primary : message).current?.focus();
    }
    const pane = thread.current;
    if (stick.current && pane) pane.scrollTop = pane.scrollHeight;
  }, [state]);
  const disabled = !state?.active || state.busy;
  const task = selected !== "ask";
  const readiness = state?.modes?.[selected];
  const blocked = readiness ? readiness.state !== "Available" : task;
  const recover = () => post({ type: "configureAgent" });
  const recovery =
    readiness?.action === "trust"
      ? "Open Workspace Trust"
      : readiness?.action === "folder"
        ? "Open folder"
        : readiness?.action === "reconnect"
          ? "Reconnect runtime"
          : readiness?.action === "retry"
            ? "Retry verification"
            : readiness?.action === "hardware"
              ? "Reassess hardware"
              : "Configure Agent mode";
  const short = task && new TextEncoder().encode(input.trim()).length > 512;
  function send() {
    if (disabled || blocked || !input.trim() || short) return;
    stick.current = true;
    if (selected === "ask") post({ type: "send", text: input.trim() });
    else post({ type: "task", mode: selected, text: input.trim() });
  }
  const runtime = state?.runtime;
  const connected = runtime?.status === "Connected";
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
        <button
          disabled={disabled}
          title="Delete conversation"
          aria-label="Delete"
          onClick={() => post({ type: "delete" })}
        >
          <Icon name="trash" />
        </button>
      </header>
      <div
        ref={thread}
        className="thread"
        role="log"
        tabIndex={0}
        aria-busy={!!state?.busy}
        aria-label="Conversation"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 45;
        }}
      >
        {!state ? (
          <p role="status">Opening Kernivio…</p>
        ) : (
          !state.turns.length && (
            <div className="intro">
              <Mark />
              <h2>Ask Kernivio</h2>
              <p>
                {state.active
                  ? "Attach code from your editor or start with a question."
                  : "Open a trusted local window to get started."}
              </p>
              {!!state.active &&
                starters.map(([icon, title, text]) => (
                  <button
                    key={title}
                    disabled={disabled}
                    onClick={() => {
                      write(text, "ask");
                      message.current?.focus();
                    }}
                  >
                    <Icon name={icon} />
                    {title}
                  </button>
                ))}
            </div>
          )
        )}
        {state?.turns.map((turn, i) => {
          const generating = state.busy && i === state.turns.length - 1;
          return (
            <article key={i}>
              <div className="question">
                {turn.labels.map((label, index) => (
                  <small key={index}>{label}</small>
                ))}
                <div className="line">{turn.question}</div>
              </div>
              <div className="answer">
                <strong className="author">
                  <Mark />
                  Kernivio
                </strong>
                <Markdown
                  text={turn.answer}
                  revision={state.revision}
                  turn={i}
                  enabled={!state.busy && turn.status === "complete"}
                  post={post}
                />
                {turn.labels.includes("Plan · Conversation") &&
                  turn.status === "complete" && (
                    <div className="plan-actions">
                      <button
                        disabled={disabled || !!state.labels.length}
                        onClick={() =>
                          post({
                            type: "implement",
                            turn: i,
                            revision: state.revision,
                          })
                        }
                      >
                        Implement plan
                      </button>
                      <button
                        disabled={disabled}
                        onClick={() =>
                          post({
                            type: "editPlan",
                            turn: i,
                            revision: state.revision,
                          })
                        }
                      >
                        Edit plan
                      </button>
                      <button
                        disabled={disabled}
                        onClick={() => {
                          write("Continue planning: ", "plan");
                          message.current?.focus();
                        }}
                      >
                        Continue planning
                      </button>
                      {state.modes?.agent.state !== "Available" &&
                        state.modes?.edit.state === "Available" && (
                          <button
                            disabled={disabled}
                            onClick={() => write(turn.question, "edit")}
                          >
                            Edit selection only
                          </button>
                        )}
                      <button
                        disabled={disabled}
                        onClick={() => post({ type: "activity" })}
                      >
                        Review activity
                      </button>
                    </div>
                  )}
                {generating ? (
                  <small className="generating">
                    {state.activity.length ? "Working…" : "Generating…"}
                  </small>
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
          );
        })}
        {!!state?.activity.length && (
          <section className="activity" aria-label="Agent activity">
            <button onClick={() => post({ type: "activity" })}>
              Agent activity ↗
            </button>
            {state.activity.slice(-5).map((line, i) => (
              <div key={i}>{line}</div>
            ))}
          </section>
        )}
      </div>
      {state?.notice && (
        <p role="status" className="notice">
          {state.notice}
        </p>
      )}
      <div className="composer" ref={composer}>
        {!!state?.labels.length && (
          <div className="chips">
            {state.labels.map((label, index) => (
              <button
                key={index}
                className="chip"
                disabled={disabled}
                aria-label={"Remove attachment " + label}
                onClick={() => {
                  message.current?.focus();
                  post({ type: "detach", index });
                }}
              >
                {label} ×
              </button>
            ))}
          </div>
        )}
        {task && (
          <small id="scope">
            {short
              ? "Shorten the task to 512 UTF-8 bytes."
              : permissions[selected]}
          </small>
        )}
        <textarea
          aria-label="Message Kernivio"
          aria-describedby={
            task ? "kernivio-message-help scope" : "kernivio-message-help"
          }
          value={input}
          ref={message}
          rows={3}
          maxLength={1500}
          placeholder={task ? "Describe a workspace task…" : "Ask a question…"}
          disabled={disabled}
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
        {(task || blocked) && readiness && (
          <div className="mode-help" role="status">
            <strong>{readiness.state}</strong> · {readiness.reason}
            {!blocked && selected === "agent" && state?.agentModel && (
              <div>{state.agentModel}</div>
            )}
            {blocked && (
              <button disabled={disabled} onClick={recover}>
                {recovery}
              </button>
            )}
            {(selected === "agent" || blocked) && (
              <button onClick={() => post({ type: "diagnoseAgent" })}>
                View diagnostics
              </button>
            )}
          </div>
        )}
        <footer>
          <label className="attach" title="Attach context">
            <Icon name="add" />
            <select
              aria-label="Attach context"
              value=""
              disabled={disabled || task}
              onChange={(e) => {
                const k = e.target.value;
                if (k === "workspace") post({ type: "workspace" });
                else post({ type: "attach", kind: attachmentKind.parse(k) });
              }}
            >
              <option value="" disabled>
                Attach context
              </option>
              {attachmentKind.options.map((k) => (
                <option key={k} value={k}>
                  {k === "terminal"
                    ? "Terminal excerpt"
                    : k === "file"
                      ? "Active file"
                      : k[0]!.toUpperCase() + k.slice(1)}
                </option>
              ))}
              {state?.workspace && (
                <option value="workspace">Workspace search</option>
              )}
            </select>
          </label>
          <select
            aria-label="Agent mode"
            title={permissions[selected]}
            value={selected}
            disabled={disabled || !!state?.labels.length}
            onChange={(e) => {
              const value = mode.parse(e.target.value);
              write(input, value);
            }}
          >
            {mode.options.map((k) => (
              <option value={k} key={k} title={state?.modes?.[k].reason}>
                {k[0]!.toUpperCase() + k.slice(1)}
                {state?.modes && " · " + state.modes[k].state}
              </option>
            ))}
          </select>
          <button
            className="model"
            aria-label="Select model"
            title={runtime?.selection + " · " + runtime?.detail}
            disabled={disabled}
            onClick={() => post({ type: "choose" })}
          >
            <span>{runtime?.selection ?? "Model"}</span>
            <Icon name="chevron" />
          </button>
          {state?.busy ? (
            <button
              className="primary"
              aria-label="Stop"
              title="Stop generation"
              ref={primary}
              onClick={() => post({ type: "stop" })}
            >
              <Icon name="stop" />
            </button>
          ) : (
            <button
              className="primary"
              aria-label="Send"
              title="Send (Enter)"
              disabled={disabled || blocked || !input.trim() || short}
              onClick={send}
            >
              <Icon name="send" />
            </button>
          )}
        </footer>
      </div>
      <div className="runtime">
        <button
          aria-label={"Refresh runtime. " + (runtime?.detail ?? "Checking")}
          title={runtime?.detail}
          onClick={() => post({ type: "refresh" })}
          disabled={!state?.active}
        >
          <i className={connected && runtime?.count ? "online" : ""} />
          Ollama ·{" "}
          {connected
            ? runtime?.count
              ? state?.model || runtime.count + " ready"
              : "No models"
            : (runtime?.status ?? "Checking")}
        </button>
        {state?.canRetry && !task && !state.busy && !state.labels.length && (
          <button onClick={() => post({ type: "retry" })}>Retry</button>
        )}
        <button
          title="Manage models"
          disabled={disabled}
          onClick={() => post({ type: "models" })}
        >
          Models
        </button>
        <button
          title={"Inspect hardware · " + runtime?.detail}
          aria-label="Inspect hardware"
          disabled={!state?.active}
          onClick={() => post({ type: "hardware" })}
        >
          <Icon name="chip" />
        </button>
      </div>
      <small className="sr" id="kernivio-message-help">
        Enter to send · Shift+Enter for a new line
      </small>
    </div>
  );
}
