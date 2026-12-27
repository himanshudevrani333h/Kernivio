const vscode = require("vscode");
const assert = require("node:assert/strict");
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(condition, what) {
  for (let i = 0; i < 300; i++) {
    if (condition()) return;
    await wait(100);
  }
  assert.fail("Chat timeout: " + what);
}
module.exports = async function chatSmoke(test) {
  const { receive, stats } = test;
  await until(
    () => stats().ready && stats().id,
    "webview ready " + JSON.stringify(stats()),
  );
  console.log("Chat webview ready");
  const began = Date.now();
  const sending = receive({
    type: "send",
    text: "Reply with only the word hello.",
  });
  await until(
    () => stats().answerLength > 0 || !!stats().notice,
    "first token",
  );
  const first = Date.now() - began;
  await sending;
  console.log(
    "Chat stream",
    first,
    Date.now() - began,
    JSON.stringify(stats()),
  );
  assert.equal(stats().status, "complete");
  const original = stats();
  await test.reload();
  assert.equal(stats().answerLength, original.answerLength);
  await receive({
    type: "draft",
    id: original.id,
    mode: "ask",
    text: "unsent",
  });
  await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
  await wait(400);
  await vscode.commands.executeCommand("kernivio.openAgent");
  await until(
    () => stats().ready && stats().draftLength === 6,
    "restored draft",
  );
  assert.equal(stats().answerLength, original.answerLength);
  for (const destinationId of [
    "workbench.view.explorer",
    "workbench.view.extension.kernivio-agent",
  ]) {
    await vscode.commands.executeCommand("vscode.moveViews", {
      viewIds: ["kernivio.status"],
      destinationId,
    });
    await vscode.commands.executeCommand("kernivio.openAgent");
    await wait(450);
    await until(
      () => stats().ready && stats().id === original.id,
      "rebound view",
    );
    assert.equal(stats().draftLength, 6);
    assert.equal(stats().answerLength, original.answerLength);
  }
  console.log("Chat draft and transcript after native view moves passed");
  await vscode.commands.executeCommand("kernivio.newConversation");
  assert.equal(stats().turns, 0);
  await receive({ type: "select", id: original.id });
  assert.equal(stats().turns, 1);
  const retry = receive({ type: "retry" });
  await until(() => stats().updates > original.updates, "retry started");
  await retry;
  assert.equal(stats().turns, 1);
  assert.equal(stats().status, "complete");
  const response = receive({
    type: "send",
    text: "Write a long essay explaining binary trees and include examples.",
  });
  await until(
    () => stats().streaming && stats().answerLength > 0,
    "stop after token",
  );
  await vscode.commands.executeCommand("kernivio.stopGeneration");
  await response;
  assert.equal(stats().status, "stopped");
  console.log("Chat history, retry and cancellation passed");
  const code = "function add(a: number, b: number) { return a - b; }";
  const doc = await vscode.workspace.openTextDocument({
    language: "typescript",
    content: code,
  });
  const open = async () => {
    const editor = await vscode.window.showTextDocument(doc);
    editor.selection = new vscode.Selection(
      doc.positionAt(0),
      doc.positionAt(code.length),
    );
    await wait(200);
  };
  await open();
  const diagnostics =
    vscode.languages.createDiagnosticCollection("kernivio-fixture");
  diagnostics.set(doc.uri, [
    new vscode.Diagnostic(new vscode.Range(0, 0, 0, 8), "Check arithmetic"),
  ]);
  for (const kind of ["file", "diagnostics"]) {
    await receive({ type: "attach", kind });
    assert.equal(stats().labels, 1);
    await receive({ type: "detach", index: 0 });
  }
  diagnostics.dispose();
  await receive({ type: "attach", kind: "selection" });
  assert.equal(stats().labels, 1);
  await receive({
    type: "send",
    text: "Which arithmetic operator does this function use? Answer with one word.",
  });
  assert.equal(stats().status, "complete");
  console.log("Chat attachment passed");
  for (const mode of ["reject", "apply", "stale"]) {
    await open();
    let finished = false;
    const task = vscode.commands.executeCommand("kernivio.fix").then(() => {
      finished = true;
    });
    const preview = () =>
      vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .find(
          (t) =>
            t.input instanceof vscode.TabInputTextDiff &&
            t.input.original.scheme === "kernivio-diff",
        );
    await until(() => preview() || finished, "diff");
    assert.ok(preview(), "Chat missing diff " + JSON.stringify(stats()));
    // A visible diff tab can precede the editor's Quick Pick under load.
    await wait(1800);
    assert.equal(doc.getText(), code);
    if (mode === "stale") {
      const edit = new vscode.WorkspaceEdit();
      edit.insert(doc.uri, doc.positionAt(code.length), " // user");
      assert.ok(await vscode.workspace.applyEdit(edit));
    }
    if (mode !== "reject")
      await vscode.commands.executeCommand(
        "workbench.action.quickOpenSelectNext",
      );
    await vscode.commands.executeCommand("quickInput.accept");
    await until(() => finished, "decision " + mode);
    await task;
    console.log("Chat diff", mode, stats().notice);
    if (mode === "reject") assert.equal(doc.getText(), code);
    if (mode === "apply") {
      assert.match(doc.getText(), /a\s*\+\s*b/);
      await vscode.commands.executeCommand("undo");
      await until(() => doc.getText() === code, "undo");
    }
    if (mode === "stale") assert.equal(doc.getText(), code + " // user");
  }
  console.log("Chat live gate passed");
};
