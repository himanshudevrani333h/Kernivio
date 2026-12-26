import { Chat } from "./ChatPanel";
import "./chat.css";
import { createRoot } from "react-dom/client";
const root = document.getElementById("root");
if (root) createRoot(root).render(<Chat />);
