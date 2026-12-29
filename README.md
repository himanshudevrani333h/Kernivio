<img src="apps/vscode-extension/media/kernivio.png" width="80" height="80" alt="" />

# Kernivio

Production releases are on hold pending device testing and Agent verification.

Kernivio is a local-first coding assistant for VS Code. This development build supports local chat, inline completions, workspace search and reviewed agent actions.

## First run in the development build

Open **Kernivio: Open Agent**. Choose **AI coding agent** (recommended), suggestions, planning or custom setup. Select an installed model and choose **Verify locally**. The synthetic checks can take several minutes. Review the feature summary before choosing **Start coding**. If your requested feature fails, retry, choose another model or explicitly **Accept limited setup**.

On Windows x64, if no service responds, **Set up local AI** offers the official Ollama 0.40.25 standalone runtime. Review the model, local folders and download sizes before approving. Keep at least 5.5 GB free for the smallest model with all folders on one volume. This includes the downloaded archive and a safety reserve. Initial downloads require internet access. The managed service listens on local port 11434 and stops with its owner. An existing service keeps control of its own storage. On other platforms, start a compatible local Ollama installation and use **Manage Models**.

Use **Kernivio: Configure Storage** to change the suggested directories for future managed installations. Existing files stay in place. **Kernivio: Start Setup** runs discovery again.

In a trusted local VS Code window, open the Command Palette and run **Kernivio: Reassess Hardware**. The check reads local hardware and estimates the memory a coding model would need to start. Cancel from the notification or run it again to refresh the result. **Kernivio: Show Setup Progress** reopens the saved report across workspaces in the same editor profile.

The report counts one of eight steps after a hardware-only scan. The two hardware and progress commands make no downloads, runtime changes or inference requests. Setup records remain local to the current editor profile. After a restart, verify the installation before sending new code.

## Open the agent

Kernivio 0.2.0 requires VS Code 1.106 or later. On 1.100–1.105 keep 0.1.0 until you can update VS Code. Run **Kernivio: Open Agent** from the Command Palette. The K opens in the Secondary Side Bar. The header has actions for a new conversation, history and settings. You can also use **Kernivio: Stop Generation** from the palette.

Upgrading the same Marketplace extension keeps workspace history. If a previous layout still places Kernivio in Explorer, focus the view and use **View: Move View** or drag the view to the other side bar. To restore the default, use **Reset Location** on the view when available. The extension respects your layout.

**Ask** streams a reply. Attach the active file, selection, symbol, diagnostics, a pasted terminal excerpt or one search result with **+**. **Apply…** on a completed code block previews a replacement for your current selection. Check the native diff and choose whether to apply it. The editor stays unsaved.

All five modes stay visible. **Ask** and **Plan** use local chat. Choose **Edit plan** or **Implement plan** to review the next step. **Edit** can offer a reviewed selection replacement with editor Undo. **Agent** can use workspace tools, while **Debug** offers diagnostics and reviewed tests. Confirm one trusted folder and review each change or process. Keep tasks within 512 UTF-8 bytes. Check **Kernivio: Show Agent Activity** for actual tool results.

If Agent is unavailable, select it to see why. Use **Kernivio: Configure Agent Mode** to verify a model without losing the conversation. Run **Kernivio: Diagnose Agent Mode** to inspect local readiness. **Copy Diagnostic Report** copies the JSON only when you choose it. Review it before sharing.

**Kernivio: Select Model** offers automatic routing, Fast (prefer smaller), Balanced (weigh size, warm state and timings), Advanced (require the larger verified model when available) and compatible installed revisions. A manual pin also applies to inline suggestions. Choose Automatic to clear it. Click the Ollama status to refresh availability or hover for memory details. **Kernivio: Manage Models** opens the existing setup and management flow.

## Try the extension

After building the VSIX with `pnpm package`, run these commands from the repository root with the VS Code CLI on your PATH.

```sh
code --install-extension ./kernivio-dev.vsix
code --new-window
```

Open a trusted test folder. Use the Command Palette to run **Kernivio: Inspect Hardware**. For AI features, start Ollama and run **Kernivio: Set Up Local AI**, then **Kernivio: Open Agent**. The VSIX excludes the runtime and model weights.

<details>
<summary>See the sidebar and edit review in VS Code</summary>

Open **Kernivio** in the Secondary Side Bar and attach context from your editor.

![Kernivio in the Secondary Side Bar beside a sample TypeScript file](apps/vscode-extension/media/agent.png)

After renaming an identifier, run **Kernivio: Suggest Next Edit** to preview the next occurrence. Here the proposed change updates `duration` to `minutes`. Press Escape to reject it.

![Side-by-side diff with Reject edit selected and Apply selection edit available](apps/vscode-extension/media/review.png)

</details>

## Native chat on Windows, macOS and Linux

Run **Kernivio: Chat with a Native Runtime** in a trusted local VS Code window. This command is separate from the Ollama sidebar. It accepts one short message, has no workspace attachments or tools and opens a read-only reply.

The compatible HTTPS client supports x64 and ARM64 on all three systems. Managed llama.cpp requires Windows x64. The MLX-LM profile requires Apple Silicon. Native chat is unavailable in WSL, remote sessions and untrusted workspaces. Cancel is the default at the approval prompt.

For **llama.cpp CPU**, use Windows x64 and the reviewed CPU files from the [Ollama 0.40.25 Windows amd64 release](https://github.com/ollama/ollama/releases/tag/v0.40.25). Select the server and the Qwen2.5-Coder 0.5B Q4_K_M GGUF in the file dialogs. The approved request checks every executable, DLL and weight against the built-in hashes, starts a private loopback server and closes it after one response. Allow roughly 1.1 GiB of free RAM after VS Code starts. A missing or changed file stops the launch. Keep the package in a trusted local directory outside shared or untrusted workspaces.

For a local development package run `pnpm build`, then `node scripts/package-native.mjs <cpu-folder> <gguf-file>`. Supply the flat files directly under `lib/ollama` from the verified Windows archive, excluding subfolders. The script checks the installed files and creates `.smoke/kernivio-cpu-win32-x64.zip` with notices. Extract it to an empty local directory and select its `llama-server.exe`. Keep the model separately. The expected GGUF SHA-256 is `20693aeb02c63304e263a72453b6ab89e1c700a87c6948cac523ac1e6f7cade0`. The extension never downloads or installs these files.

**Compatible HTTPS** requires a trusted, offline service at `https://127.0.0.1`, a port from 1024 to 65535, a preloaded model alias, the exact public PEM certificate valid for that IP and a local bearer token. The endpoint must reject unauthorized chat requests and list the alias at `/v1/models`. Only `/v1/chat/completions` is used for inference. **MLX-LM** is an experimental Apple Silicon profile for an authenticated local gateway exposing the preloaded model as `default_model`. Raw unauthenticated servers are unsupported. Check the certificate fingerprint before sending. Never use a cloud credential. Kernivio cannot determine whether a user-managed service forwards or stores prompts.

## Adaptive local inference

Run **Kernivio: Show Local Routing Status** to see the last coding route, context limit, estimated memory, recent timing and queue depth. A pin set through **Kernivio: Set Up Local AI** restricts coding requests to that verified revision. Clear the pin to allow automatic selection. The router considers the task, free RAM, loaded models and local timings. It never installs a model or switches to a cloud provider.

**Kernivio: Plan, Draft and Review Locally** runs three requests in order on a short task you enter. The draft goes to a read-only document. No file is attached, edited or executed. Each stage can choose a different installed model. Check the generated solution and review before using them.

For a repeatable comparison, use an idle isolated Ollama test service with the verified Qwen2.5-Coder 0.5B model installed. Run `pnpm run smoke:routing`. The script compares four synthetic coding requests with a fixed 2,048-token baseline and unloads test models between runs. It prints timing, result checks and Ollama residency without printing model output. With the optional verified 1.5B revision installed, `node scripts/routing.mjs larger` requests a separate pinned run subject to the same memory limits.

## Explore local MCP

Open a trusted local folder. Run **Kernivio: Explore Local MCP Server** in the Command Palette. This command uses the bundled offline example and a standalone Node runtime with network permission controls. Tested with Node 26 at `C:\Program Files\nodejs\node.exe` on Windows. Other systems use `/usr/bin/node`. Ollama is optional for this workflow.

1. Check the executable, server digest, arguments and working directory. Choose **Launch once** to discover the catalog.
2. Pick **Tool · wordCount**, **Resource · Offline guide** or **Prompt · explain**. Use sample text without credentials.
3. Review the complete request. Choose **Send once** to view the untrusted text result, or reject it. The server closes after one operation. Esc cancels a picker.

No workspace content is attached automatically. Results stay in a read-only editor. Server registration from workspace files, network transports and automatic model calls are disabled. The Node permission system cannot guarantee isolation of arbitrary code.

### Local TypeScript SDK

Run `pnpm run smoke:sdk` on Node 26 after installing dependencies. This builds the core, strictly typechecks [the example](examples/sdk.mts) and runs it on a synthetic file list. See the [SDK guide](examples/README.md) for provider, tool, agent and MCP contracts.

## Review a line

Place the cursor on a code line in a trusted local editor. Run **Kernivio: Review Current Line** from the Command Palette. Only that line (up to 1,000 UTF-8 bytes) goes to the local chat model. Read the AI suggestion in VS Code's native comment thread. Check it against the surrounding code yourself.

**Kernivio: Go to Next Review Comment** cycles through comments in creation order. **Kernivio: Clear Review Comments** removes all comments and cancels pending review. Editing or closing a document removes its comments. This feature keeps up to 50 comments in memory and never applies edits.

## More local workflows

Use the Command Palette in a trusted local window. Commands below begin with **Kernivio**.

| Command                                             | What to expect                                                                                                                                   |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Suggest Next Edit                                   | Replace one identifier, then run this command to visit the next occurrence and preview the same change. Run it again after applying to continue. |
| Resolve Current Merge Conflict                      | Place the cursor between standard Git conflict markers, choose current, incoming or both, then review the diff.                                  |
| Review Staged Changes                               | Compare HEAD and the index, including staged additions.                                                                                          |
| Review Unstaged Changes                             | Compare the index with saved tracked files.                                                                                                      |
| Draft Commit Message                                | Draft text from staged changes.                                                                                                                  |
| Summarize Local Branch / Draft Pull Request Locally | Enter an existing local base branch. Compare the common ancestor with HEAD.                                                                      |
| Agent Profiles                                      | Create a named mode, custom instructions and reusable prompt. Select it to review and edit the task before starting.                             |
| Describe Local PNG                                  | Enter a workspace-relative PNG path and approve this image for local analysis.                                                                   |

Next edits match identifier text, including in comments or strings. They can match unrelated names. Review each diff. The command supports documents up to 128,000 characters and ASCII identifier replacements. Conflict previews support nonempty two-sided resolutions up to 1,200 characters. Neither command saves, stages or commits.

Git drafts are read-only. Select a repository root and save your files first. The commands use short eligible excerpts (about 1,200 bytes), skip untracked files and do not contact GitHub. Inspect the excerpt below each draft for omitted context. Profiles live in VS Code SecretStorage for the current extension profile and can be reused across folders. Never include credentials.

Image descriptions require an already installed [Moondream](https://ollama.com/library/moondream) revision with a manifest digest beginning 55fc3abd3867 (about 1.74 GB). Kernivio checks the full digest and never downloads it automatically. Use a non-interlaced 8-bit RGB or RGBA PNG up to 2 MiB and 2048 × 2048. Check for visible secrets before approving. Descriptions may misread text or invent details.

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

Packaging rebuilds and writes kernivio-dev.vsix. The smoke runner extracts that archive with tar on Windows or unzip elsewhere, then opens a disposable VS Code profile. Set VSCODE_EXECUTABLE_PATH to an installed Code executable to avoid downloading VS Code; Linux CI uses Xvfb. For manual inspection run **Kernivio: Open Agent**. Toggle the application setting kernivio.logging to see trust-only events in Output > Kernivio.

### Check the development package

Save a verified copy of your previous development VSIX and record its SHA-256 before rebuilding. Run `pnpm run check:vsix` to compare an uncached build with a second build from a temporary source copy. The second install uses only the frozen lockfile and the existing pnpm store. Both packages must pass the file and identity checks and have identical SHA-256 digests.

To exercise installation on Windows, set `VSCODE_EXECUTABLE_PATH` to the absolute path of Code.exe. Run `pnpm run smoke:install <previous.vsix> <trusted-sha256>` with an earlier build of the same development extension. This creates an isolated profile under `.smoke/`, installs the current package, rolls back and upgrades again. Each stage launches a new editor window and checks the installed extension. The default test needs no model. Set `KERNIVIO_LOCAL_SMOKE=1` only for a real streaming test with the verified Qwen2.5-Coder 0.5B model already installed in local Ollama. The script never installs models.

### Build the Marketplace package

Run `pnpm run package:marketplace` from the repository root. It writes `Kernivio-<version>.vsix` with the publisher ID `Kernivio`, the Marketplace listing and a changelog. This command only builds and audits the file. It does not upload anything.

Run `pnpm run check:vsix --marketplace` for two independent builds and a byte comparison. Set `VSCODE_EXECUTABLE_PATH` to an installed VS Code executable and run `pnpm run smoke:install --marketplace --clean` to verify the package in a disposable profile. To also test rollback and upgrade, replace `--clean` with the path and trusted SHA-256 of an older package from the same publisher.

The development and Marketplace extensions have different IDs. Disable the development extension before using the Marketplace build in the same profile to avoid duplicate commands. Settings stored under the old extension identity and private chat history do not automatically transfer. Compatible installed Ollama models can be reused.

The [foundation](packages/foundation/src/index.ts) has no editor dependency. Kernivio's own code uses the [MIT license](LICENSE). Both packages include a copy and separate notices for bundled components. Model licenses are independent.

### Privacy and security

Read the [extension's privacy and reporting guidance](apps/vscode-extension/README.md) before using it on private work. Use GitHub's **Report a vulnerability** option on the [security page](https://github.com/himanshudevrani333h/Kernivio/security) when available. If it is missing, wait for a verified private channel. Keep sensitive details out of public issues.

## Hardware diagnostics

Run **Kernivio: Inspect Hardware** in a trusted workspace. Run again for a fresh snapshot. The command reads host resources, not project files. A remote snapshot does not describe your local machine. Use `pnpm smoke:hardware` for a standalone check of the current process host. No model installation is needed.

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

Start Ollama, then run **Kernivio: Open Agent**. Set up a verified model with **Kernivio: Set Up Local AI** if needed. Enter sends. Shift+Enter inserts a line. Use Stop during streaming, Retry for the last request, or New Conversation to start another conversation. Choose a saved conversation from the history list. Delete asks for confirmation.

**+ Context** attaches a snapshot of the current selection, active file (excerpt for longer files), a symbol from the active editor, diagnostics or a terminal excerpt you paste. Remove a chip before sending to exclude it. Small models have a limited input budget; shorten large selections. Attachments are not refreshed automatically. After a reload, reattach source to ask again.

Select code and right-click:

- **Ask About Selection**, **Explain Selection** and **Generate Tests for Selection** send the selection to local chat. Ask also displays an editor annotation. Generated tests are suggestions, not executed tests.
- **Fix Selection**, **Refactor Selection**, **Document Selection** and **Edit Selection with Instructions** show a local diff. Choose **Apply selection edit** to change only that selection, or reject with Escape. A changed document invalidates the proposal. Use ordinary Undo after accepting. Kernivio does not save the file.

Chat history is local to the VS Code workspace and stored via SecretStorage (10 sessions, 20 most recent turns each). Replies may quote attached source. Keep secrets out of prompts. Drafts are temporary. No chat or edits in restricted or remote windows.
