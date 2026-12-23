const vscode = require("vscode");
const assert = require("node:assert/strict");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
module.exports = async function checkInline(stats) {
  const start = "function add(a: number, b: number) {\n  return ";
  const end = "\n}";
  const doc = await vscode.workspace.openTextDocument({
    language: "typescript",
    content: start + end,
  });
  const editor = await vscode.window.showTextDocument(doc);
  const cursor = new vscode.Position(1, 9);
  editor.selection = new vscode.Selection(cursor, cursor);
  const command = (name) =>
    vscode.commands.executeCommand("editor.action.inlineSuggest." + name);
  await sleep(400);
  const before = stats();
  await command("trigger");
  for (let i = 0; i < 150 && stats().offered === before.offered; i++)
    await sleep(100);
  console.log("Inline offer", JSON.stringify(stats()));
  assert.ok(stats().offered > before.offered);
  await sleep(300);
  assert.equal(doc.getText().replaceAll("\r\n", "\n"), start + end);
  await command("acceptNextWord");
  await sleep(200);
  const partial = doc.getText().replaceAll("\r\n", "\n");
  assert.ok(
    partial.startsWith(start) &&
      partial.endsWith(end) &&
      partial.length > start.length + end.length,
    "No partial acceptance",
  );
  await command("commit");
  await sleep(400);
  const full = doc.getText().replaceAll("\r\n", "\n");
  assert.ok(
    full.startsWith(partial.slice(0, -end.length)) &&
      full.endsWith(end) &&
      full.length > partial.length,
    "No full acceptance",
  );
  assert.ok(stats().accepted > before.accepted);
  console.log("Inline acceptance passed", JSON.stringify(stats()));
  const next = doc.lineAt(1).range.end;
  editor.selection = new vscode.Selection(next, next);
  const trigger = command("trigger");
  await sleep(40);
  await editor.edit((builder) => builder.insert(next, " // user edit"));
  await trigger;
  await sleep(100);
  await command("hide");
  assert.ok(doc.lineAt(1).text.endsWith("// user edit"));
  console.log("Inline edit preserved");
  const autoStart = "function multiply(a: number, b: number) {\n  return";
  const autoDoc = await vscode.workspace.openTextDocument({
    language: "typescript",
    content: autoStart + end,
  });
  const autoEditor = await vscode.window.showTextDocument(autoDoc);
  const autoPos = autoDoc.lineAt(1).range.end;
  autoEditor.selection = new vscode.Selection(autoPos, autoPos);
  await sleep(400);
  const initial = stats().offered;
  await vscode.commands.executeCommand("type", { text: " " });
  for (let i = 0; i < 150 && stats().offered === initial; i++) await sleep(100);
  assert.ok(stats().offered > initial, "No automatic offer");
  await sleep(300);
  await command("commit");
  await sleep(350);
  assert.ok(
    autoDoc.getText().replaceAll("\r\n", "\n").length >
      autoStart.length + end.length + 1,
    "Automatic suggestion not inserted",
  );
  console.log("Inline automatic passed", JSON.stringify(stats()));
  const loopStart = "function sum(values: number[]) {\n  let total = 0;\n  ";
  const loopEnd = "\n  return total;\n}";
  const second = await vscode.workspace.openTextDocument({
    language: "typescript",
    content: loopStart + loopEnd,
  });
  const loopEditor = await vscode.window.showTextDocument(second);
  const here = new vscode.Position(2, 2);
  loopEditor.selection = new vscode.Selection(here, here);
  await sleep(350);
  const prior = stats();
  await command("trigger");
  for (let i = 0; i < 150 && stats().offered === prior.offered; i++)
    await sleep(100);
  await sleep(300);
  await command("commit");
  await sleep(350);
  const result = second.getText().replaceAll("\r\n", "\n");
  assert.ok(result.startsWith(loopStart) && result.endsWith(loopEnd));
  assert.ok(
    result.slice(loopStart.length, -loopEnd.length).includes("\n"),
    "Expected multiline insertion",
  );
  console.log("Inline multiline passed", JSON.stringify(stats()));
  const settings = vscode.workspace.getConfiguration("kernivio.autocomplete");
  await settings.update(
    "disabledLanguages",
    ["typescript"],
    vscode.ConfigurationTarget.Global,
  );
  await sleep(250);
  const disabled = stats().offered;
  await command("trigger");
  await sleep(500);
  assert.equal(stats().offered, disabled);
  console.log("Inline language exclusion passed");
  const route = await vscode.commands.executeCommand("kernivio.routing");
  assert.equal(route.task, "completion");
  assert.equal(route.pinned, false);
  console.log("Inline automatic routing status passed");
};
