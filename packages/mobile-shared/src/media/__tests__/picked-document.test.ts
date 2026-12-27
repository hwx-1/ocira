import assert from "node:assert/strict";
import test from "node:test";

test("Harmony and iOS: preserve text preview and metadata-only binary behavior", async () => {
  const { readPickedDocument, copyPickedDocuments } = await import("../picked-document");
  assert.equal(copyPickedDocuments, true);
  const asset = { name: "test.md", size: 6, uri: "data:text/plain;charset=utf-8,%E6%96%87%E6%A1%A3" };
  assert.equal((await readPickedDocument(asset, true)).textContent, "文档");
  assert.equal((await readPickedDocument(asset, false)).textContent, undefined);
});
