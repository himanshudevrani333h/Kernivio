# Kernivio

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
