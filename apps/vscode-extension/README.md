# Kernivio

Kernivio brings local AI chat, inline suggestions and code review to VS Code. It works without a Kernivio account or API key. You can search saved files before you download a model.

**Development preview** · Install the local VSIX in VS Code 1.100 or later using **Extensions: Install from VSIX...**. See the [build and installation guide](https://github.com/himanshudevrani333h/Kernivio#try-the-extension) to make your own package. Runtimes and model weights are separate.

## First session

1. Open a trusted local test folder. In the Command Palette, run **Kernivio: Inspect Hardware**. You can try **Kernivio: Search Workspace** in Keywords mode without installing a model.
2. For chat and suggestions, start [Ollama](https://ollama.com/download) on 127.0.0.1:11434 and run **Kernivio: Set Up Local AI**. Select an eligible coding model. Review the size and license before approving a download. Existing verified models can be reused offline.
3. Choose **Use model** if prompted and then **Stream test response**. The result opens in a read-only editor. Open **Kernivio: Open Local Chat** to start a conversation.
4. Type inside a function and press Tab to accept an inline suggestion. To turn suggestions off, disable **Kernivio › Autocomplete: Enabled** in Settings.

If a model is unavailable, check that Ollama is running locally, close memory-intensive applications and retry setup. Small models can give incorrect answers. Review generated code and run your tests.

## Try it in your editor

- **Understand code.** Select a function, right-click and choose **Kernivio: Explain Selection**. Follow up in the Kernivio view in Explorer.
- **Review a proposed edit.** Select a short block and choose **Kernivio: Refactor Selection**. Inspect the diff, then apply the change or press Escape to leave the selection alone.
- **Check your work.** Run **Kernivio: Review Staged Changes** to get feedback on excerpts from your staged files. You control what gets committed.

## Privacy and local data

Kernivio has no cloud inference fallback or usage telemetry. It connects to local Ollama at 127.0.0.1:11434. An approved model installation needs network access to check the registry and download the model. Existing matching models can run offline. Only connect to local services you trust. They can retain or forward data independently. VS Code, other extensions and processes you start have their own network and storage behavior.

- Autocomplete can send nearby editor text while you type. Disable it before editing sensitive files. Secret filters can miss credentials.
- Local chat can include selections, files, diagnostics and terminal text you paste. VS Code SecretStorage holds up to 10 conversations per workspace, with up to 20 turns each. Replies can quote attachments. Use **Delete** to remove a conversation. This does not erase a runtime's own logs.
- Agent profiles use SecretStorage across folders in the same editor profile. Model preferences and measured timings use extension state. Logging is off by default. Enabling it writes lifecycle and trust information to the Kernivio output channel.
- Hybrid search asks before sending a query and file samples to local Ollama. Review and Git commands can send code excerpts. Check visible text before approving an image. Native chat sends only the message you enter for that request.
- Review agent actions and local MCP requests. Approved edits and commands may change files immediately. Back up your work first. A command can have effects outside the undo history.

## Models and third-party notices

The optional Ollama profiles use [Qwen2.5-Coder 0.5B](https://ollama.com/library/qwen2.5-coder:0.5b) or [1.5B](https://ollama.com/library/qwen2.5-coder:1.5b) for coding, [all-minilm:22m](https://ollama.com/library/all-minilm:22m) for embeddings and [Moondream](https://ollama.com/library/moondream:latest) for images. The reviewed revisions include Apache-2.0 license layers. Review the model terms before installation. Model files and native inference runtimes are separate downloads.

In the installed extension folder, see `dist/third-party-notices.txt` for bundled JavaScript libraries and `dist/parser-notices.txt` for the parser. Those notices apply to the named components.

## Help and feedback

The [project guide](https://github.com/himanshudevrani333h/Kernivio#readme) covers model setup, supported runtimes and command limitations. For ordinary bugs, [open an issue](https://github.com/himanshudevrani333h/Kernivio/issues) with your extension version, VS Code version and steps using sample data.

### Report a security problem

Check the [repository security page](https://github.com/himanshudevrani333h/Kernivio/security). When **Report a vulnerability** is available, use it to send a private report. If the button is missing, wait for a verified private channel. Do not put security details in a public issue. Include the extension and editor versions, platform, expected behavior and a minimal example made with synthetic data. Leave out credentials, personal information, private source, chat history and raw logs.

Kernivio’s own code uses the [MIT license](https://github.com/himanshudevrani333h/Kernivio/blob/master/LICENSE). See `LICENSE.txt` in the installed extension. This build uses a development publisher identity. Name clearance and public release review are pending.
