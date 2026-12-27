import { useState, useEffect } from "react";
import { Chat, api } from "./ChatPanel";
import { SetupScreen } from "./SetupScreen";
import { setupPanel, setupAction, type SetupPanel } from "./setupPanel";
import "./chat.css";
import { createRoot } from "react-dom/client";
const root = document.getElementById("root");
function App() {
  const [state, set] = useState<SetupPanel>();
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const parsed = setupPanel.safeParse(event.data);
      if (parsed.success) set(parsed.data);
    };
    window.addEventListener("message", onMessage);
    api.postMessage({ type: "setup", action: "status" });
    return () => window.removeEventListener("message", onMessage);
  }, []);
  if (!state) return <p role="status">Opening Kernivio…</p>;
  if (state.page === "chat") return <Chat agent={state.agent} />;
  return (
    <SetupScreen
      key={state.operationId ?? "welcome"}
      state={state}
      send={(action) => api.postMessage(setupAction.parse(action))}
    />
  );
}
if (root) createRoot(root).render(<App />);
