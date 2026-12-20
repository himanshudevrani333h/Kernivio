const vscode = require("vscode");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");

module.exports = async function testSymbols(
  editorSymbols,
  lookupWorkspace,
  openResult,
) {
  const { watchLexicalIndex } =
    await import("../packages/codebase-indexer/dist/index.js");
  const { paths, provider } = await editorSymbols();
  const controller = new AbortController();
  const { signal } = controller;
  const uri = (name) =>
    vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, name);
  const doc = await vscode.workspace.openTextDocument(uri("service.ts"));
  await vscode.window.showTextDocument(doc);
  await vscode.extensions
    .getExtension("vscode.typescript-language-features")
    .activate();
  let failed = false;
  const index = await watchLexicalIndex(paths, signal, () => {
    failed = true;
  });
  try {
    const start = Date.now();
    let hits = [];
    for (let i = 0; i < 30 && !hits.length; i++) {
      hits = await index.symbols("Orders.save", provider);
      if (!hits.length) await delay(250);
    }
    assert.equal(hits[0]?.qualifiedName, "Orders.save");
    assert.equal(
      doc.getText().slice(hits[0].nameStart, hits[0].nameStart + 4),
      "save",
    );
    assert.ok(hits.some((h) => h.qualifiedName === "Users.save"));
    console.log("TypeScript nested lookup ms", Date.now() - start);
    assert.ok(
      (await vscode.commands.getCommands()).includes("kernivio.search"),
    );
    const [billing] = await lookupWorkspace(
      "keywords",
      "reverseCharge",
      signal,
    );
    assert.equal(billing.path, "billing.ts");
    await openResult(billing, signal);
    assert.equal(
      vscode.window.activeTextEditor.document.uri.toString(),
      uri("billing.ts").toString(),
    );
    assert.equal(vscode.window.activeTextEditor.selection.active.line, 1);
    await assert.rejects(
      openResult({ ...billing, digest: "outdated" }, signal),
      /stale/,
    );
    assert.equal(
      (await lookupWorkspace("keywords", "forbidden", signal)).length,
      0,
    );
    const update = uri("updated.ts");
    await vscode.workspace.fs.writeFile(
      update,
      Buffer.from("function uniqueWatchExample() {}"),
    );
    let added = false;
    for (let i = 0; i < 30 && !added; i++) {
      await delay(100);
      added =
        (await lookupWorkspace("keywords", "uniqueWatchExample", signal))[0]
          ?.path === "updated.ts";
    }
    assert.ok(added);
    await vscode.workspace.fs.delete(update, { useTrash: false });
    assert.deepEqual(
      await lookupWorkspace("keywords", "uniqueWatchExample", signal),
      [],
    );
    const merged = await lookupWorkspace("symbols", "Orders.save", signal);
    assert.equal(merged[0]?.label, "Orders.save");
    await openResult(merged[0], signal);
    assert.equal(
      doc.offsetAt(vscode.window.activeTextEditor.selection.active),
      doc.getText().lastIndexOf("save"),
    );
    assert.equal(merged.filter((hit) => hit.label === "Orders.save").length, 1);
    await vscode.languages.setTextDocumentLanguage(
      await vscode.workspace.openTextDocument(uri("parser.ts")),
      "plaintext",
    );
    assert.equal(
      (await lookupWorkspace("symbols", "ParserOnly.validate", signal))[0]
        ?.label,
      "ParserOnly.validate",
    );
    console.log(
      "Packaged worker search, exclusions, symbol merge and parser-only lookup passed",
    );
    if (process.env.KERNIVIO_RETRIEVAL_SMOKE === "1") {
      assert.equal(
        (await lookupWorkspace("hybrid", "refund payment", signal))[0]?.path,
        "billing.ts",
      );
      console.log("Packaged hybrid retrieval passed");
    }
    const cancelled = new AbortController();
    const pending = lookupWorkspace("symbols", "Orders.save", cancelled.signal);
    cancelled.abort();
    await assert.rejects(pending);
    const lookup = (path, text) => provider({ root: 0, path, text }, signal);
    assert.deepEqual(await lookup("ignored.ts", "function forbidden() {}"), []);
    assert.deepEqual(await lookup("service.ts", "stale"), []);
    const race = await vscode.workspace.openTextDocument(uri("race.ts"));
    const plain = await vscode.languages.setTextDocumentLanguage(
      race,
      "plaintext",
    );
    const editor = await vscode.window.showTextDocument(plain);
    const original = editor.document.getText();
    const version = editor.document.version;
    let fired = false;
    const listener = vscode.languages.registerDocumentSymbolProvider(
      { language: "plaintext", scheme: "file" },
      {
        async provideDocumentSymbols(document) {
          if (!fired) {
            fired = true;
            assert.ok(
              await editor.edit((e) =>
                e.insert(new vscode.Position(0, 0), " "),
              ),
            );
            await vscode.commands.executeCommand("undo");
          }
          return [
            new vscode.DocumentSymbol(
              "locate",
              "",
              vscode.SymbolKind.Function,
              document.lineAt(0).range,
              new vscode.Range(0, 9, 0, 15),
            ),
          ];
        },
      },
    );
    try {
      assert.deepEqual(await lookup("race.ts", original), []);
      assert.ok(fired && editor.document.version > version);
      assert.equal(editor.document.getText(), original);
      assert.equal((await lookup("race.ts", original))[0]?.name, "locate");
    } finally {
      listener.dispose();
    }
    assert.equal(failed, false);
    console.log("Symbol exclusions and edit/undo version check passed");
  } finally {
    controller.abort();
    index.dispose();
  }
};
