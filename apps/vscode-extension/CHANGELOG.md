# Kernivio

## 0.2.2

- Review available memory and the RAM required for installed and running models.
- Follow platform-specific Ollama setup guidance and recover from unavailable saved model preferences.
- Evaluate a pinned Qwen2.5-Coder 7B candidate where resources permit. Agent requires live checks.

## 0.2.1

- See all five modes and the reason a workspace task is unavailable. Run **Kernivio: Diagnose Agent Mode** to review a local report before copying it.
- Choose your goal during setup. Check tool use independently and retry with a compatible local model using **Kernivio: Configure Agent Mode**. Limited setup requires explicit acceptance.
- Review a plan in the conversation before requesting implementation. File edits and processes still require approval.

## 0.2.0

- Start in the Kernivio sidebar with local hardware analysis, model discovery and independent feature checks. Existing conversations are preserved.
- Review setup progress, retry interrupted work or cancel a running check. The extension stores the checkpoint in the local profile.
- On Windows x64, choose directories and review the official standalone Ollama runtime and model before approving a managed setup. Existing Ollama services remain under their original owner.
- Reuse an existing runtime or cached archive on retry. If the approved source changes, review it again before any download.
- Verify chat, inline suggestions and workspace tasks separately. You can use chat even when another feature fails its check.

## 0.1.1

- Open Kernivio in its own Secondary Side Bar with **Kernivio: Open Agent**. Requires VS Code 1.106 or newer. On older editors, keep 0.1.0.
- Keep conversations when upgrading. VS Code remembers custom locations. Use **View: Move View** to move Kernivio if needed.
- Start a conversation, browse history, attach context, select a local model or run a reviewed workspace task from the agent view.
- Copy highlighted code or preview a replacement for a selection in a native diff before applying it.

## 0.1.0

- Inspect local hardware, choose a compatible Ollama model and test it with a streamed response.
- Ask about code in the sidebar, attach context and get inline completions.
- Search saved workspace files by keyword or symbol. Hybrid search uses a separate local embedding model.
- Review an edit in a diff before applying it. Inspect staged changes, draft a commit message or review an individual line.
- Approve or reject local agent actions. File changes and process effects need separate review.

Model runtimes and weights are installed separately. When updating from an earlier development build, disable that build and set up preferences in the new extension.
