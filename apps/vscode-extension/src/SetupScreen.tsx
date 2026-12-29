import { useState, useEffect, useRef } from "react";
import type { SetupPanel, SetupAction } from "./setupPanel";

export function SetupScreen({
  state,
  send,
}: {
  state: SetupPanel;
  send: (action: SetupAction) => void;
}) {
  const [goal, setGoal] = useState<NonNullable<SetupPanel["goal"]>>(
    state.goal ?? "agent",
  );
  const [selected, select] = useState("");
  const [optional, setOptional] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const page = state.page;
  useEffect(() => {
    heading.current?.focus();
  }, [page]);
  const sender = useRef(send);
  sender.current = send;
  useEffect(() => {
    if (!state.guide) return;
    let remaining = 30;
    const timer = setInterval(() => {
      sender.current({ type: "setup", action: "detectRuntime" });
      if (--remaining === 0) clearInterval(timer);
    }, 4000);
    return () => clearInterval(timer);
  }, [state.guide, state.operationId]);
  const choice =
    state.candidates.find((c) => c.digest === selected) ?? state.candidates[0];
  const done = state.steps.filter(
    (s) => s.status === "completed" || s.status === "skipped",
  ).length;
  const act = (action: Exclude<SetupAction["action"], "verify">) =>
    action === "scan"
      ? send({ type: "setup", action, goal })
      : send({ type: "setup", action });
  const welcome = page === "welcome";
  const working = page === "working";
  const complete = page === "complete";
  const restricted = page === "restricted";
  const preferences = (
    <fieldset className="preferences">
      <legend>What would you like to use Kernivio for?</legend>
      {(
        [
          ["agent", "AI coding agent · Recommended"],
          ["suggest", "Code suggestions and autocomplete"],
          ["plan", "Code explanations and planning"],
          ["custom", "Custom configuration"],
        ] as const
      ).map(([id, label]) => (
        <label key={id} className="model-choice">
          <input
            type="radio"
            name="goal"
            value={id}
            checked={goal === id}
            onChange={() => setGoal(id)}
          />
          {label}
        </label>
      ))}
    </fieldset>
  );
  return (
    <div className={"setup" + (welcome ? " welcome" : "")}>
      <div className="setup-inner">
        <div className="brand">
          <svg viewBox="0 0 48 48" width="44" height="44" aria-hidden="true">
            <rect width="48" height="48" rx="10" fill="#040331" />
            <path fill="#60fba0" d="M11 10h8v28h-8zM15 24h10l13 14h-10z" />
            <path fill="#00edca" d="M15 24l13-14h10L25 24z" />
          </svg>
          Kernivio
        </div>
        <h1 ref={heading} tabIndex={-1}>
          {welcome
            ? "Your code. Your AI."
            : complete
              ? state.limited
                ? "Limited setup available"
                : "You're ready to code!"
              : restricted
                ? "Local setup unavailable"
                : page === "choose"
                  ? "Choose a local model"
                  : state.guide
                    ? "Let's set up your local AI engine."
                    : page === "error"
                      ? "Setup needs attention"
                      : "Setting up Kernivio"}
        </h1>
        {welcome ? (
          <>
            <p>
              Let’s configure Kernivio for this computer. We’ll check your
              hardware, find local models and test what works.
            </p>
            {preferences}
            <ol className="intro-steps">
              <li>Check memory and the local AI engine</li>
              <li>Review your model and storage options</li>
              <li>
                Verify features locally. Agent checks can take several minutes.
              </li>
            </ol>
            <p>
              No workspace code is used. Downloads and changes need your
              approval.
            </p>
            <button className="main-action" onClick={() => act("scan")}>
              Let's get started
            </button>
            <p className="privacy">Private. Local. No API key required.</p>
          </>
        ) : (
          <>
            <p role="status" aria-live="polite">
              {state.message}
            </p>
            {restricted && (
              <button className="minor-action" onClick={() => act("trust")}>
                Open Workspace Trust settings
              </button>
            )}
            {!restricted && (
              <>
                <div className="setup-count">
                  <span>{done} of 8 steps resolved</span>
                  <strong>{done * 12.5}%</strong>
                </div>
                {state.transfer && (
                  <div className="transfer" role="status">
                    <strong>{state.transfer.name}</strong>
                    <div>
                      {(state.transfer.completed / 1048576).toFixed(1)} MiB{" "}
                      {state.transfer.total
                        ? " / " +
                          (state.transfer.total / 1048576).toFixed(1) +
                          " MiB · " +
                          Math.floor(
                            (state.transfer.completed * 100) /
                              state.transfer.total,
                          ) +
                          "%"
                        : ""}
                    </div>
                    <progress
                      aria-label="File progress"
                      value={
                        state.transfer.total
                          ? state.transfer.completed
                          : undefined
                      }
                      max={state.transfer.total ?? 1}
                    />
                    {state.transfer.bytesPerSecond !== null && (
                      <small>
                        {(state.transfer.bytesPerSecond / 1048576).toFixed(1)}{" "}
                        MiB/s{" "}
                        {state.transfer.remainingSeconds !== null
                          ? " · about " +
                            state.transfer.remainingSeconds +
                            " s remaining"
                          : ""}
                      </small>
                    )}
                  </div>
                )}
                <progress
                  value={done}
                  max={8}
                  aria-label="Overall setup progress"
                />
                {page === "choose" &&
                  goal === (state.goal ?? "agent") &&
                  choice && (
                    <fieldset>
                      <legend>Installed models</legend>
                      {state.candidates.map((c, index) => (
                        <label className="model-choice" key={c.digest}>
                          <input
                            type="radio"
                            name="model"
                            checked={c === choice}
                            onChange={() => select(c.digest)}
                          />
                          <span>
                            {c.name}
                            {index === 0 && <strong> · Recommended</strong>}
                            <small>{c.reason}</small>
                          </span>
                        </label>
                      ))}
                      {state.optional && (
                        <label className="model-choice">
                          <input
                            type="checkbox"
                            checked={optional}
                            onChange={(e) => setOptional(e.target.checked)}
                          />
                          Also test installed image and embedding models when
                          memory permits
                        </label>
                      )}
                      <p>
                        Uses synthetic inputs only. A model may load into
                        memory. Files stay in your existing Ollama storage.
                      </p>
                      <button
                        className="main-action"
                        onClick={() => {
                          if (state.operationId)
                            send({
                              type: "setup",
                              action: "verify",
                              operationId: state.operationId,
                              digest: choice.digest,
                              optional,
                            });
                        }}
                      >
                        Verify locally
                      </button>
                    </fieldset>
                  )}
                {complete && (
                  <>
                    {state.limited && (
                      <>
                        <p role="alert">{state.limitation}</p>
                        <button
                          className="main-action"
                          onClick={() => act("configure")}
                        >
                          Configure Agent mode
                        </button>
                        <button
                          className="minor-action"
                          onClick={() => act("scan")}
                        >
                          Retry verification
                        </button>
                      </>
                    )}
                    <ul className="features">
                      {state.detail.map((d, i) => (
                        <li key={i}>{d}</li>
                      ))}
                    </ul>
                    <button
                      className="main-action"
                      onClick={() => act(state.limited ? "limited" : "enter")}
                    >
                      {state.limited ? "Accept limited setup" : "Start coding"}
                    </button>
                  </>
                )}
                {working && (
                  <button
                    className="minor-action"
                    onClick={() => act("cancel")}
                  >
                    Cancel
                  </button>
                )}
                {state.guide && (
                  <>
                    {state.canInstall && (
                      <button
                        className="main-action"
                        onClick={() => act("install")}
                      >
                        Set up local AI
                      </button>
                    )}
                    <p>
                      {state.guide === "mac"
                        ? "Open the downloaded disk image, drag Ollama into Applications, then open it and return here."
                        : state.guide === "windows"
                          ? "Run the official installer, then open Ollama from Start."
                          : "Follow the official Linux guide for your distribution and start the Ollama service."}
                    </p>
                    <button
                      className="minor-action"
                      onClick={() => act("downloadRuntime")}
                    >
                      Download Ollama
                    </button>
                    {state.guide === "mac" && (
                      <button
                        className="minor-action"
                        onClick={() => act("openRuntime")}
                      >
                        Open Ollama
                      </button>
                    )}
                    <button
                      className="minor-action"
                      onClick={() => act("scan")}
                    >
                      Detect installation again
                    </button>
                    <details>
                      <summary>Troubleshooting</summary>
                      <p>
                        Keep Ollama running on this computer. Check local port
                        11434 and any installation prompts. Kernivio checks for
                        up to two minutes. You can retry without restarting VS
                        Code.
                      </p>
                    </details>
                  </>
                )}
                {state.resetPreference && (
                  <button
                    className="main-action"
                    onClick={() => act("resetPreference")}
                  >
                    Clear model pin and use Balanced
                  </button>
                )}
                {!state.guide && (page === "error" || page === "choose") && (
                  <>
                    {preferences}
                    {goal !== (state.goal ?? "agent") && (
                      <p>
                        Check again to update recommendations for this goal.
                      </p>
                    )}
                    <button className="main-action" onClick={() => act("scan")}>
                      Check again
                    </button>
                  </>
                )}
                {!state.guide && !working && !complete && (
                  <>
                    {state.canInstall && (
                      <button
                        className="minor-action"
                        onClick={() => act("install")}
                      >
                        Set up local AI
                      </button>
                    )}
                    <button
                      className="minor-action"
                      onClick={() => act("manage")}
                    >
                      Manage models
                    </button>
                  </>
                )}
                {!working && (
                  <button
                    className="minor-action"
                    onClick={() => act("diagnose")}
                  >
                    Diagnose Agent Mode
                  </button>
                )}
                <details open={working}>
                  <summary>Setup steps</summary>
                  <ol className="setup-list">
                    {state.steps.map((step) => (
                      <li key={step.name} data-status={step.status}>
                        <span>{step.name}</span>
                        <small>
                          {step.status}
                          {step.reason ? " · " + step.reason : ""}
                        </small>
                      </li>
                    ))}
                  </ol>
                </details>
                {!complete && state.detail.length > 0 && (
                  <details>
                    <summary>View technical details</summary>
                    {state.detail.map((line, i) => (
                      <p key={i}>{line}</p>
                    ))}
                  </details>
                )}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
