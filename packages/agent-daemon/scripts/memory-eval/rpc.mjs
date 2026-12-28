// Build @myagent/protocol-sdk first. Default mode checks the tracked
// inventory without touching it. --write regenerates the structural schema.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { MemoryV2Contracts, RpcRequestSchema } from "@myagent/protocol-sdk";
import { zodToJsonSchema } from "zod-to-json-schema";

const output = new URL("../../../../docs/memory-v2/rpc-schema.json", import.meta.url);
const entries = Object.entries(MemoryV2Contracts);
const methods = RpcRequestSchema.shape.method.options.filter(m => m.startsWith("memory.v2."));
assert.deepEqual(entries.map(([name]) => name).sort(), methods.sort());
const definitions = Object.fromEntries(entries.flatMap(([name, pair]) =>
  Object.entries(pair).map(([side, schema]) => [name + "." + side, schema])));
assert.equal(Object.keys(definitions).length, methods.length * 2);
const generated = zodToJsonSchema(entries[0][1].request, { definitions, target: "jsonSchema7" });
const schema = {
  $schema: generated.$schema,
  title: "Ocira Memory V2 local RPC requests",
  $comment: "Generated from MemoryV2Contracts. Each method has .request (params) and .response (result) definitions. The SDK additionally validates UTF-16 lengths, paired fields, well-formed text and action-dependent responses. Authorization is enforced by the local engine.",
  type: "object",
  properties: { jsonrpc: { const: "2.0" }, id: { type: ["string", "number"] }, method: { type: "string" }, params: { type: "object" } },
  required: ["jsonrpc", "id", "method", "params"],
  additionalProperties: false,
  oneOf: methods.map(method => ({
    properties: { method: { const: method }, params: { $ref: "#/definitions/" + method + ".request" } }
  })),
  definitions: generated.definitions
};

function check(node, key) {
  if (!node || typeof node !== "object") return;
  if (node.type === "object") assert.equal(node.additionalProperties, false, key);
  if (node.$ref) {
    assert.ok(node.$ref.startsWith("#/definitions/"), key);
    const target = node.$ref.slice(2).split("/").reduce((obj, field) => obj?.[field], schema);
    assert.ok(target && target !== node, "Invalid reference at " + key);
  }
  for (const [field, entry] of Object.entries(node)) check(entry, key + "." + field);
}
check(schema.definitions, "definitions");
const serialized = JSON.stringify(schema, null, 2) + "\n";
if (process.argv.includes("--write")) writeFileSync(output, serialized);
else assert.ok(readFileSync(output, "utf8") === serialized, "Rebuild SDK and run node scripts/memory-eval/rpc.mjs --write in packages/agent-daemon");
console.log(methods.length + " methods, " + Object.keys(schema.definitions).length + " request/result schemas checked");
