const assert = require("node:assert/strict");
const vscode = require("vscode");
module.exports = async (missingReviewModel) => {
  const uri = vscode.Uri.joinPath(
    vscode.workspace.workspaceFolders[0].uri,
    "review.js",
  );
  const doc = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(doc);
  const move = (line) => {
    editor.selection = new vscode.Selection(line, 0, line, 0);
  };
  const run = (name) => vscode.commands.executeCommand("kernivio." + name);
  move(2);
  assert.equal(await run("reviewLine"), false);
  move(0);
  if (process.env.KERNIVIO_REVIEW_SMOKE === "offline") {
    assert.equal(await run("reviewLine"), false);
    assert.equal(await run("nextReview"), false);
    console.log("Review offline rejection passed");
    return;
  }
  const start = Date.now();
  await missingReviewModel(true);
  try {
    assert.equal(await run("reviewLine"), false);
    assert.equal(await run("nextReview"), false);
    console.log("Review missing pin rejected");
  } finally {
    await missingReviewModel(false);
  }
  assert.equal(await run("reviewLine"), true);
  move(1);
  assert.equal(await run("reviewLine"), true);
  assert.equal(await run("nextReview"), true);
  assert.equal(editor.selection.active.line, 0);
  assert.equal(await run("nextReview"), true);
  assert.equal(editor.selection.active.line, 1);
  assert.equal(doc.isDirty, false);
  console.log(
    "Review two local comments and navigation passed in ms",
    Date.now() - start,
  );
  const pending = run("reviewLine");
  await new Promise((resolve) => setTimeout(resolve, 100));
  await run("clearReviews");
  assert.equal(await pending, false);
  assert.equal(await run("nextReview"), false);
  assert.equal(await run("reviewLine"), true);
  assert.ok(
    await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), "// ")),
  );
  assert.equal(await run("nextReview"), false);
  await run("clearReviews");
  await vscode.commands.executeCommand("workbench.action.files.revert");
  console.log("Review cancellation, clearing and edit invalidation passed");
};
