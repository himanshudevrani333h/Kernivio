# Kernivio

Ask questions about selected code, get inline suggestions and review proposed changes in a diff. Kernivio runs coding models on your computer through [Ollama](https://ollama.com/download). No account or API key is required.

Use VS Code 1.106 or later and open a trusted local folder. You can try keyword search without a model. Chat and completions need a compatible local runtime and model. Once a supported model is verified, you can use it offline.

## First run

Open **Kernivio: Open Agent**. Choose **AI coding agent** (recommended), suggestions, planning or custom setup. Select an installed model and choose **Verify locally**. The synthetic checks can take several minutes. Review the feature summary before choosing **Start coding**. If your requested feature fails, retry, choose another model or explicitly **Accept limited setup**.

- **Existing Ollama installation** — Start Ollama on the computer running VS Code. If no compatible model appears, use **Kernivio: Manage Models**, review the download and choose **Check again** in the sidebar. Ollama keeps its existing model location.
- **New Windows x64 installation** — When no service is running, choose **Set up local AI**. Review the official standalone Ollama archive, model, storage locations and disk requirements before approving. Allow at least 5.5 GB free for the smallest setup on one drive. Initial downloads need internet access. The managed server stops when its extension host closes.
- **Other platforms** — Follow the sidebar guide to install [Ollama](https://ollama.com/download). On macOS drag the app to Applications and open it. Select **Detect installation again** if setup has not resumed.

**Kernivio: Show Setup Progress** reopens the local report. After restarting VS Code, verify the model again. If you use the managed server, you can reuse the saved folders and verified files. **Kernivio: Configure Storage** changes suggested locations for future installations. It leaves existing files in place.

![Kernivio in the Secondary Side Bar beside a TypeScript file, with starter prompts and the local model selector](https://raw.githubusercontent.com/himanshudevrani333h/Kernivio/b0393cb71e8391905dbf7b49e6b1a6cb8602cb7c/apps/vscode-extension/media/agent.png)

## Open the agent

Run **Kernivio: Open Agent** from the Command Palette. Kernivio has its own Secondary Side Bar. Start a conversation with **+** in the title bar, browse history or open settings. VS Code remembers where you move a view. If it opens in Explorer after an upgrade, run **View: Move View** and choose Kernivio and a destination. On VS Code 1.100–1.105, stay on Kernivio 0.1.0 until you update the editor.

**Ask** streams replies. Use **+** inside the composer to attach a selection, active file, symbol, diagnostic, pasted excerpt or one workspace search result. Enter sends and Shift+Enter adds a line. Use **Apply…** on a complete code block to preview a replacement for your current selection. The native diff asks for approval.

All five modes stay visible. **Ask** and **Plan** use local chat. Choose **Edit plan** or **Implement plan** to review the next step. **Edit** can offer a reviewed selection replacement with editor Undo. **Agent** can use workspace tools, while **Debug** offers diagnostics and reviewed tests. Confirm one trusted folder and review each change or process. Keep tasks within 512 UTF-8 bytes. Check **Kernivio: Show Agent Activity** for actual tool results.

If Agent is unavailable, select it to see why. Use **Kernivio: Configure Agent Mode** to verify a model without losing the conversation. Run **Kernivio: Diagnose Agent Mode** to inspect local readiness. **Copy Diagnostic Report** copies the JSON only when you choose it. Review it before sharing.

**Kernivio: Select Model** offers Automatic, Fast, Balanced, Advanced and manual pins according to installed models and free memory. Advanced requires a verified model of 1.5B or larger. Select Automatic to clear a pin. These choices also affect autocomplete. Select the Ollama status to refresh it or hover to see the memory snapshot. Use **Kernivio: Manage Models** for installation and testing.

## After setup

- Open **Kernivio: Search Workspace** and choose **Keywords** for a model-free search. To use hybrid search or image input, opt into the additional checks for installed embedding and image models during setup.
- If inline suggestions passed verification, type inside a function and press Tab to accept a suggestion. To turn suggestions off, disable **Kernivio › Autocomplete: Enabled** in Settings.
- If a model is unavailable, check that Ollama is running locally, close memory-intensive applications and run **Kernivio: Start Setup** again. Small models can give incorrect answers. Review generated code and run your tests.

## Try it in your editor

- **Understand code.** Select a function, right-click and choose **Kernivio: Explain Selection**. Follow up in the agent view.
- **Review a proposed edit.** Select a short block and choose **Kernivio: Refactor Selection**. Inspect the diff, then apply the change or press Escape to leave the selection alone.
- **Check your work.** Run **Kernivio: Review Staged Changes** to get feedback on excerpts from your staged files. You control what gets committed.

After renaming an identifier, run **Kernivio: Suggest Next Edit**. It looks for another occurrence of the same text, which can also appear in a comment or a different scope. Review the highlighted change before applying it.

![Kernivio previews an identifier change from duration to minutes with options to reject or apply](https://raw.githubusercontent.com/himanshudevrani333h/Kernivio/29040b911126338f23bd409ade655632bf58e127/apps/vscode-extension/media/review.png)

## Moving from a development build

Disable the separate `kernivio-dev.kernivio-extension` build before installing this extension. Running both can cause duplicate commands. Chat history, saved profiles and model preferences belong to the original extension identity. Set up your preferences again. You can reuse compatible models already installed in Ollama.

## Privacy and local data

Kernivio has no cloud inference fallback or usage telemetry. It connects to local Ollama at 127.0.0.1:11434. Approved installations can contact GitHub for the Windows runtime and the Ollama registry for model files. Kernivio stores setup progress, hardware observations and selected folders in your local VS Code profile. Existing matching models can run offline. Only connect to local services you trust. They can retain or forward data independently. VS Code, other extensions and processes you start have their own network and storage behavior.

- Autocomplete can send nearby editor text while you type. Disable it before editing sensitive files. Secret filters can miss credentials.
- Local chat can include selections, files, diagnostics and terminal text you paste. VS Code SecretStorage holds up to 10 conversations per workspace, with up to 20 turns each. Replies can quote attachments. Use **Delete** to remove a conversation. This does not erase a runtime's own logs.
- Agent profiles use SecretStorage across folders in the same editor profile. Model preferences and measured timings use extension state. Logging is off by default. Enabling it writes lifecycle and trust information to the Kernivio output channel.
- Hybrid search asks before sending a query and file samples to local Ollama. Review and Git commands can send code excerpts. Check visible text before approving an image. Native chat sends only the message you enter for that request.
- Review agent actions and local MCP requests. Approved edits and commands may change files immediately. Back up your work first. A command can have effects outside the undo history.

## Models and third-party notices

The optional Ollama profiles use [Qwen2.5-Coder 0.5B](https://ollama.com/library/qwen2.5-coder:0.5b), [1.5B](https://ollama.com/library/qwen2.5-coder:1.5b) or [7B](https://ollama.com/library/qwen2.5-coder:7b) for coding, [all-minilm:22m](https://ollama.com/library/all-minilm:22m) for embeddings and [Moondream](https://ollama.com/library/moondream:latest) for images. The reviewed revisions include Apache-2.0 license layers. Review the model terms before installation. Model files and native inference runtimes are separate downloads.

In the installed extension folder, see `dist/third-party-notices.txt` for bundled JavaScript libraries and `dist/parser-notices.txt` for the parser. Those notices apply to the named components.

## Help and feedback

The [project guide](https://github.com/himanshudevrani333h/Kernivio#readme) covers model setup, supported runtimes and command limitations. For ordinary bugs, [open an issue](https://github.com/himanshudevrani333h/Kernivio/issues) with your extension version, VS Code version and steps using sample data.

### Report a security problem

Check the [repository security page](https://github.com/himanshudevrani333h/Kernivio/security). When **Report a vulnerability** is available, use it to send a private report. If the button is missing, wait for a verified private channel. Do not put security details in a public issue. Include the extension and editor versions, platform, expected behavior and a minimal example made with synthetic data. Leave out credentials, personal information, private source, chat history and raw logs.

Kernivio’s own code uses the [MIT license](https://github.com/himanshudevrani333h/Kernivio/blob/master/LICENSE). See `LICENSE.txt` in the installed extension.
