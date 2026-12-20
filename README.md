# Kernivio

Kernivio is a local-first coding assistant for VS Code. This development build supports local chat, inline completions, workspace search and reviewed agent actions.

## Try the extension

After building the VSIX with `pnpm package`, run these commands from the repository root with the VS Code CLI on your PATH.

```sh
code --install-extension ./kernivio-dev.vsix
code --new-window
```

Open a trusted test folder. Use the Command Palette to run **Kernivio: Inspect Hardware**. For AI features, start Ollama and run **Kernivio: Set Up Local AI**, then **Kernivio: Open Local Chat**. The VSIX excludes the runtime and model weights.

## Local agent

Open a trusted local folder with a pinned Ollama model selected. Run **Kernivio: Start Agent Session** and choose a root, mode and short task. Ask and Plan are read-only. Edit can propose file changes. Debug can request commands and tests. Agent can do both. Review every proposed change or command in full. Reject unexpected requests or cancel progress to stop.

Use **Kernivio: Show Agent Activity** to inspect outcomes and **Kernivio: Roll Back Agent Change** to review an inverse while the session is retained. Save relevant buffers before starting. File approvals change disk immediately. Checkpoints live in memory and exclude process effects. Keep independent backups.

The command adapter supports Node version, syntax checks, one JavaScript entry point or a single node:test file. Use a recent Node with the permission model (verified on Node 26). Windows uses standard Program Files installs of Node and Git. Other platforms target /usr/bin. Only approve trusted code. Process restrictions cannot guarantee isolation.

## Development

Use Node 22.18+ and pnpm 10.33.0 (see packageManager). From the root:

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm package
pnpm smoke
```

Packaging rebuilds and writes kernivio-dev.vsix. The smoke runner extracts that archive with tar on Windows or unzip elsewhere, then opens a disposable VS Code profile. Set VSCODE_EXECUTABLE_PATH to an installed Code executable to avoid downloading VS Code; Linux CI uses Xvfb. For manual inspection open Explorer > Kernivio. Toggle the application setting kernivio.logging to see trust-only events in Output > Kernivio.

The [foundation](packages/foundation/src/index.ts) has no editor dependency. License and release publisher are undecided. This package is for local development only.

## Hardware diagnostics

Open Explorer > Kernivio and use the pulse icon or run **Kernivio: Inspect Hardware** in a trusted workspace. Run again for a fresh snapshot. The command reads host resources, not project files. A remote snapshot does not describe your local machine. Use `pnpm smoke:hardware` for a standalone check of the current process host. No model installation is needed.

## Run the local AI test

1. Start Ollama on 127.0.0.1:11434. The setup command can open the [official download page](https://ollama.com/download) on request. No API key is needed.
2. In a trusted local VS Code window with the development extension installed, run **Kernivio: Set Up Local AI**. Choose the recommended model or select another eligible revision. Review download size, disk budget and license before approving. New installations run a short benchmark.
3. Select **Use model** if prompted, then **Stream test response**. The output opens in a read-only document. Use Cancel in the progress notification to stop. This is a single test prompt, not a chat history or inline completion service.
4. Rerun setup to benchmark, pin, unload or delete a verified model. A pin changes ranking, not resource checks. Unload before deleting. Tag replacement and deletion affect other Ollama clients.

On this Windows development machine only, `node scripts/local-ollama.mjs` starts the previously verified, ignored CPU fixture with its own model store, cloud disabled and external HTTP proxies blocked. Leave that terminal open while testing, then press Ctrl+C. This helper does not install anything and is not needed for normal Ollama. Do not use it for downloads.

## Native autocomplete

With Ollama running and a verified Qwen2.5-Coder revision installed, open a trusted local code editor. Type inside a function or run **Inline Suggest: Trigger**. Tab accepts a suggestion, Escape dismisses it, and VS Code's **Accept Next Word** command accepts part of it. Keybindings depend on your editor configuration. Keep VS Code inline suggestions enabled.

**Kernivio: Autocomplete Status** shows local return and acceptance counters plus p50/p95 response time. No telemetry or model downloads are triggered by typing. In Settings:

- `kernivio.autocomplete.enabled` turns automatic and manual offers on or off (default on).
- `kernivio.autocomplete.disabledLanguages` lists excluded VS Code language IDs. Defaults: plaintext, log, markdown, dotenv.
- `kernivio.autocomplete.multiline` allows multiple lines on blank lines or manual requests. Can be overridden per language.
- `kernivio.autocomplete.delay` controls typing debounce (250 ms by default; 50-1500 ms). Manual triggers bypass it.

The provider sends bounded active-editor context to the local service. Secret detection is heuristic. Disable autocomplete before editing material that must not be sent to the service.

## Search saved workspace files

Run **Kernivio: Search Workspace** in a trusted local window. Choose a mode, enter a short query and select a result to navigate to it. Cancel from the progress notification. Save your changes first.

- **Keywords** matches identifiers and ordinary words. It works without a model.
- **Symbols** combines installed language providers with a bundled TypeScript parser. Try a qualified name such as Orders.save. Language providers may open documents.
- **Hybrid** asks before sending the query and up to four 240-byte samples per eligible file to local Ollama. It requires the verified [all-minilm:22m](https://ollama.com/library/all-minilm:22m) revision, about 46 MB. Search never installs it. If you choose to download it separately, review the model license and use `ollama pull all-minilm:22m`. Keyword and symbol modes remain available if the revision differs.

Results cover supported saved text files in non-overlapping roots. The index skips hidden files, ignored paths, links, common generated and sensitive files, and files over 256 KiB. Filtering is heuristic. Keep sensitive workspaces out of hybrid search. Keyword and symbol sessions reuse an in-memory index for up to 60 seconds of inactivity. Hybrid builds a fresh index per approval. Search opens files without attaching them to chat.

## Local chat and selection edits

Start Ollama, then run **Kernivio: Open Local Chat** or expand Kernivio in Explorer. Set up a verified model with **Kernivio: Set Up Local AI** if needed. Enter sends; Shift+Enter inserts a line. Use Stop during streaming, Retry for the last request, or + New to start another conversation. Choose a saved conversation from the history list. Delete asks for confirmation.

**+ Context** attaches a snapshot of the current selection, active file (excerpt for longer files), a symbol from the active editor, diagnostics or a terminal excerpt you paste. Remove a chip before sending to exclude it. Small models have a limited input budget; shorten large selections. Attachments are not refreshed automatically. After a reload, reattach source to ask again.

Select code and right-click:

- **Ask About Selection**, **Explain Selection** and **Generate Tests for Selection** send the selection to local chat. Ask also displays an editor annotation. Generated tests are suggestions, not executed tests.
- **Fix Selection**, **Refactor Selection**, **Document Selection** and **Edit Selection with Instructions** show a local diff. Choose **Apply selection edit** to change only that selection, or reject with Escape. A changed document invalidates the proposal. Use ordinary Undo after accepting. Kernivio does not save the file.

Chat history is local to the VS Code workspace and stored via SecretStorage (10 sessions, 20 most recent turns each). Replies may quote attached source. Keep secrets out of prompts. Drafts are temporary. No chat or edits in restricted or remote windows.
