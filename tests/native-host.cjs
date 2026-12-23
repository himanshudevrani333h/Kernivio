const vscode = require("vscode");
const assert = require("node:assert/strict");
const { setTimeout: wait } = require("node:timers/promises");
const { freemem } = require("node:os");
module.exports = async (host) => {
  for (const allow of [false, true]) {
    const start = Date.now();
    const pending = vscode.commands.executeCommand("kernivio.native");
    for (const stage of ["Backend", "Prompt", "Approval"]) {
      for (let i = 0; i < 150 && host.stage() !== stage; i++) await wait(100);
      assert.equal(host.stage(), stage);
      await wait(600);
      if (stage === "Approval" && allow) {
        const deadline = Date.now() + 150000;
        while (freemem() < 1152 * 1048576 && Date.now() < deadline)
          await wait(1000);
        console.log(
          "Native free MiB",
          Math.floor(freemem() / 1048576),
          "wait ms",
          Date.now() - deadline + 150000,
        );
        await vscode.commands.executeCommand(
          "workbench.action.quickOpenSelectNext",
        );
        await wait(250);
      }
      await vscode.commands.executeCommand("quickInput.accept");
    }
    const result = await pending;
    if (host.failure()) console.log("Native host reason", host.failure());
    assert.equal(result, allow);
    assert.equal(host.busy(), false);
    if (allow) {
      const doc = vscode.window.activeTextEditor.document;
      assert.equal(doc.uri.scheme, "kernivio-native");
      assert.equal(doc.isDirty, false);
      assert.ok(doc.getText().trim());
    }
    console.log(
      "Native host",
      allow ? "approved" : "denied",
      "ms",
      Date.now() - start,
    );
  }
};
