const vscode = require("vscode");
const assert = require("node:assert/strict");
const { setTimeout: wait } = require("node:timers/promises");
module.exports = async function testMcp(host) {
  const doc = () => vscode.window.activeTextEditor?.document;
  async function scenario(kind, index, method, result) {
    const start = Date.now();
    let done = false;
    const task = vscode.commands.executeCommand("kernivio.mcp").finally(() => {
      done = true;
    });
    async function step(stage) {
      for (let i = 0; i < 200 && !done && host.stage() !== stage; i++)
        await wait(75);
      assert.equal(host.stage(), stage, kind + " expected " + stage);
      await wait(550);
      assert.equal(doc().uri.scheme, "kernivio-mcp");
    }
    async function choose(n) {
      for (let i = 0; i < n; i++) {
        await vscode.commands.executeCommand(
          "workbench.action.quickOpenSelectNext",
        );
        await wait(220);
      }
      await vscode.commands.executeCommand("quickInput.accept");
    }
    try {
      await step("Launch");
      assert.match(doc().getText(), /--no-allow-net/);
      await choose(kind === "denied" ? 0 : 1);
      if (kind !== "denied") {
        await step("Catalog");
        assert.match(doc().getText(), /wordCount/);
        if (kind === "cancel") host.cancel();
        else {
          await choose(index);
          if (index !== 1) {
            await step("Input");
            await choose(0);
          }
          await step("Request");
          const preview = doc().getText();
          assert.ok(preview.includes(method));
          assert.ok(
            preview.includes(
              [
                "Local example text",
                "fixture://local/guide",
                "local inference",
              ][index],
            ),
          );
          await choose(kind === "reject" ? 0 : 1);
        }
      }
      assert.equal(await task, !!result);
      if (result) {
        assert.equal(doc().uri.scheme, "kernivio-mcp");
        assert.ok(doc().getText().includes(result));
      }
      console.log("MCP host", kind, "passed ms", Date.now() - start);
    } finally {
      if (!done) host.cancel();
    }
  }
  await scenario("denied");
  await scenario("cancel");
  await scenario("reject", 0, "tools/call");
  await scenario("tool", 0, "tools/call", "Words counted: 3");
  await scenario("resource", 1, "resources/read", "Nothing is sent to a model");
  await scenario(
    "prompt",
    2,
    "prompts/get",
    "Explain local inference with a small example.",
  );
};
