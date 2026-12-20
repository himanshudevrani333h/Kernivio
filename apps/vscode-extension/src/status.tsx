import { Chat } from "./ChatPanel";
import "./chat.css";
import { z } from "zod";
import { createRoot } from "react-dom/client";
import { status } from "@kernivio/foundation";
const root = document.getElementById("root");
if (root) {
  const lines = z
    .array(z.string())
    .parse(JSON.parse(decodeURIComponent(root.dataset.hardware ?? "[]")));
  const result = status.safeParse(JSON.parse(root.dataset.status ?? "null"));
  createRoot(root).render(
    result.success ? (
      <>
        <Chat />
        <details>
          <summary>Local status &amp; hardware</summary>
          <p>Workspace: {result.data.trusted ? "Trusted" : "Restricted"}</p>
          <p>
            Lifecycle logging:{" "}
            {result.data.invalid
              ? "Invalid setting: disabled"
              : result.data.logging
                ? "On"
                : "Off"}
          </p>
          <h2>Local AI</h2>
          <p>
            {result.data.trusted
              ? "Run Kernivio: Set Up Local AI to check Ollama, choose a model and stream a test response."
              : "Local AI requires workspace trust."}
          </p>
          <h2>Autocomplete</h2>
          <p>
            Run Kernivio: Autocomplete Status to check local suggestions and
            latency. Use Tab to accept or Escape to dismiss.
          </p>
          <h2>Hardware</h2>
          <section aria-live="polite">
            {lines.length ? (
              lines.map((line, i) => <p key={i}>{line}</p>)
            ) : (
              <p>
                {result.data.trusted
                  ? "Run Kernivio: Inspect Hardware to read this host."
                  : "Hardware inspection requires workspace trust."}
              </p>
            )}
          </section>
        </details>
      </>
    ) : (
      <p role="alert">Status unavailable.</p>
    ),
  );
}
