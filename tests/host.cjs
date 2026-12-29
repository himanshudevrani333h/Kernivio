const vscode = require("vscode");
const assert = require("node:assert/strict");
// The test runner supplies its own arguments to run(). Only the isolated
// installation driver selects an explicit extension ID.
exports.run = () => exports.checkHost("kernivio-dev.kernivio-extension");
exports.checkHost = async (extensionId) => {
  const start = Date.now();
  const ext = vscode.extensions.getExtension(extensionId);
  assert.ok(ext);
  if (
    process.env.KERNIVIO_NATIVE_SMOKE === "1" &&
    process.env.KERNIVIO_NATIVE_ONLY === "1"
  ) {
    // Command Palette use in an empty window needs no sidebar renderer.
    const api = await ext.activate();
    assert.ok(vscode.workspace.isTrusted);
    assert.ok(
      (await vscode.commands.getCommands()).includes("kernivio.native"),
    );
    await require("./native-host.cjs")(api.native);
    return;
  }
  const agentView =
    ext.packageJSON.contributes.viewsContainers?.secondarySidebar?.[0];
  await vscode.commands.executeCommand(
    agentView ? "kernivio.openAgent" : "kernivio.status.focus",
  );
  if (agentView) {
    assert.equal(agentView.id, "kernivio-agent");
    assert.deepEqual(Object.keys(ext.packageJSON.contributes.views), [
      agentView.id,
    ]);
    assert.equal(
      ext.packageJSON.contributes.views[agentView.id][0].id,
      "kernivio.status",
    );
    const commands = await vscode.commands.getCommands();
    assert.ok(
      commands.includes("workbench.view.extension.kernivio-agent"),
      "Secondary Side Bar container was not registered",
    );
    for (const name of [
      "openAgent",
      "newConversation",
      "history",
      "settings",
      "selectModel",
      "manageModels",
      "stopGeneration",
      "chat",
    ])
      assert.ok(commands.includes("kernivio." + name), name);
  }

  for (let i = 0; i < 100; i++) {
    if (ext.isActive && ext.exports.renderCount() > 0) {
      console.log("Sidebar resolved in " + (Date.now() - start) + " ms");
      assert.ok(vscode.workspace.isTrusted);
      assert.ok(
        (await vscode.commands.getCommands()).includes("kernivio.models"),
      );
      const before = ext.exports.renderCount();
      const probeStart = Date.now();
      const data = await vscode.commands.executeCommand("kernivio.hardware");
      assert.equal(data.host, "local");
      assert.equal(data.platform, process.platform);
      assert.ok(data.ramBytes > 0);
      if (process.env.KERNIVIO_EXPECT_GPUS)
        assert.equal(
          data.gpus?.length,
          Number(process.env.KERNIVIO_EXPECT_GPUS),
        );
      if (agentView)
        assert.equal(
          ext.exports.renderCount(),
          before,
          "Hardware must not replace the webview",
        );
      else assert.ok(ext.exports.renderCount() >= 3);
      console.log(
        "Hardware refreshed in " +
          (Date.now() - probeStart) +
          " ms; GPU count: " +
          (data.gpus?.length ?? "unknown"),
      );
      // Older packages remain valid upgrade fixtures. Exercise the new commands
      // only on builds declaring the preflight contribution.
      if (
        ext.packageJSON.contributes.commands.some(
          (item) => item.command === "kernivio.reassessHardware",
        )
      ) {
        const readProgress = async () => {
          await vscode.commands.executeCommand("kernivio.showSetupProgress");
          // The workbench can resolve showTextDocument before the extension
          // host receives the active editor change.
          for (let attempt = 0; attempt < 100; attempt++) {
            const doc = vscode.window.activeTextEditor?.document;
            if (doc?.uri.scheme === "kernivio-setup") return doc.getText();
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          assert.fail("Setup progress did not become the active editor");
        };
        const guided = ext.exports.setup;
        if (guided) {
          await guided.receive({ type: "setup", action: "status" });
          assert.equal(guided.read().page, "welcome");
          await guided.receive({ type: "setup", action: "enter" });
          assert.equal(guided.read().page, "welcome");
        }
        if (guided) {
          await vscode.commands.executeCommand("kernivio.diagnoseAgent");
          for (
            let n = 0;
            n < 100 &&
            vscode.window.activeTextEditor?.document.languageId !== "json";
            n++
          )
            await new Promise((resolve) => setTimeout(resolve, 100));
          const doc = vscode.window.activeTextEditor.document;
          const report = JSON.parse(doc.getText());
          assert.equal(report.flags.agentFeatureFlag, "none");
          assert.equal(report.roles.agent, null);
          assert.ok(report.modes.agent.code);
          assert.equal(report.extension, ext.packageJSON.version);
          assert.equal(doc.getText().includes(process.cwd()), false);
          console.log("Agent diagnostics passed");
        }
        const initial = await readProgress();
        if (guided) assert.match(initial, /0 of 8 steps complete/);
        else assert.match(initial, /^[01] of 8 steps complete/m);
        await vscode.commands.executeCommand("kernivio.reassessHardware");
        // The editor processes content provider changes asynchronously.
        let checked = "";
        for (let attempt = 0; attempt < 50; attempt++) {
          checked = vscode.window.activeTextEditor?.document.getText() ?? "";
          if (checked.includes("Last checkpoint")) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.match(checked, /1 of 8 steps complete \(12\.5%\)/);
        assert.match(
          checked,
          /2\. Hardware compatibility assessment — action required/,
        );
        assert.match(checked, /8\. Final inference verification — pending/);
        assert.match(checked, /Estimated (?:free|available) RAM/);
        await vscode.commands.executeCommand(
          "workbench.action.closeActiveEditor",
        );
        assert.equal(await readProgress(), checked);
        await vscode.commands.executeCommand(
          "workbench.action.closeActiveEditor",
        );
        assert.equal(ext.exports.renderCount(), before);
        console.log("Setup hardware check and saved progress passed");
        if (guided) {
          await guided.receive({ type: "setup", action: "scan" });
          const page = guided.read();
          assert.ok(["choose", "error"].includes(page.page));
          assert.equal(page.steps[0].status, "completed");
          console.log("Setup discovery", page.page, page.candidates.length);
          if (
            process.env.KERNIVIO_CHAT_SMOKE === "1" ||
            process.env.KERNIVIO_FIM_SMOKE === "1" ||
            process.env.KERNIVIO_SETUP_VERIFY === "1"
          ) {
            assert.equal(page.page, "choose", page.message);
            await guided.receive({
              type: "setup",
              action: "verify",
              operationId: page.operationId,
              digest: page.candidates[0].digest,
              optional: false,
            });
            const ready = guided.read();
            assert.equal(ready.page, "complete", ready.message);
            if (ready.limited) {
              assert.equal(ready.agent, false);
              await guided.receive({ type: "setup", action: "enter" });
              assert.equal(guided.read().page, "complete");
            }
            await guided.receive({
              type: "setup",
              action: ready.limited ? "limited" : "enter",
            });
            assert.equal(guided.read().page, "chat");
            console.log("Setup live verification passed", ready.detail);
          }
        }
      }
      if (process.env.KERNIVIO_ROUTING_SMOKE === "1")
        await require("./routing-host.cjs")();
      if (process.env.KERNIVIO_NATIVE_SMOKE === "1")
        await require("./native-host.cjs")(ext.exports.native);
      if (process.env.KERNIVIO_MCP_SMOKE === "1")
        await require("./mcp-host.cjs")(ext.exports.mcp);
      if (process.env.KERNIVIO_WORKFLOW_SMOKE)
        await require("./workflow-host.cjs")(ext.exports.agent);
      if (["1", "offline"].includes(process.env.KERNIVIO_REVIEW_SMOKE))
        await require("./review-host.cjs")(ext.exports.missingReviewModel);
      if (process.env.KERNIVIO_AGENT_SMOKE === "1")
        await require("./agent-host.cjs")(
          ext.exports.agent,
          ext.exports.chatTest,
        );
      if (process.env.KERNIVIO_SYMBOL_SMOKE === "1")
        await require("./symbols-host.cjs")(
          ext.exports.editorSymbols,
          ext.exports.lookup,
          ext.exports.openResult,
        );
      if (process.env.KERNIVIO_CHAT_SMOKE === "1")
        await require("./chat-host.cjs")(ext.exports.chatTest);
      if (process.env.KERNIVIO_FIM_SMOKE === "1")
        await require("./autocomplete-host.cjs")(ext.exports.completionStats);
      if (process.env.KERNIVIO_LOCAL_SMOKE === "1") {
        const tags = await (
          await fetch("http://127.0.0.1:11434/api/tags", { redirect: "error" })
        ).json();
        assert.ok(
          tags.models.some(
            (m) =>
              m.digest ===
              "4ff64a7f502a08b7616edb8ca0a79eb1853fc363d842b7df4b46915d11a3fb09",
          ),
        );
        const release = extensionId === "Kernivio.kernivio-extension";
        if (process.env.KERNIVIO_INSTALL_CHECK) {
          // Wait for cold start headroom in the new editor. Do not override
          // the production admission check or select any download prompts.
          const { freemem } = require("node:os");
          const deadline = Date.now() + 60000;
          while (
            !release &&
            freemem() < 1248 * 1048576 &&
            Date.now() < deadline
          )
            await new Promise((resolve) => setTimeout(resolve, 1000));
          console.log(
            "Installed host free MiB",
            Math.floor(freemem() / 1048576),
          );
        }
        let updates = 0;
        const listener = vscode.workspace.onDidChangeTextDocument((e) => {
          if (
            e.document.uri.scheme === "kernivio-response" &&
            e.contentChanges.length
          )
            updates++;
        });
        let finished = false;
        const setup = vscode.commands
          .executeCommand("kernivio.models")
          .then((result) => {
            finished = true;
            return result;
          });
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        for (let i = 0; i < 45 && !finished; i++) {
          await wait(500);
          if (
            vscode.window.activeTextEditor?.document.uri.scheme ===
            "kernivio-response"
          )
            break;
          await vscode.commands.executeCommand("quickInput.accept");
        }
        const result = await Promise.race([
          setup,
          wait(45000).then(() =>
            assert.fail("Timed out waiting for local inference"),
          ),
        ]);
        await wait(300);
        listener.dispose();
        if (release) {
          if (result?.status === "blocked")
            assert.fail("Model admission blocked: " + result.reason);
          assert.equal(result, "streamed", "Setup did not finish streaming");
        }
        const doc = vscode.window.activeTextEditor?.document;
        assert.equal(doc?.uri.scheme, "kernivio-response");
        assert.ok(doc.getText().trim().length > 0 && updates > 1);
        console.log("Inference document updates: " + updates);
      }
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail("Sidebar did not resolve");
};
