import test from "node:test";
import assert from "node:assert/strict";
import { RemoteEngineClient } from "../src/lib/remote-client.ts";

test("Web distinguishes a request never sent from rejected RPCs without losing the host code", async () => {
  const client = new RemoteEngineClient();
  await assert.rejects(client.request("task.start", { requestId: "r" }), {
    source: "transport", acceptance: "not_sent", requestId: "r"
  });
  for (const code of [-32602, -32001, -32601]) {
    const response = new Promise((resolve, reject) => client.pending.set("id", { resolve, reject }));
    client.handlePlaintext(JSON.stringify({ id: "id", error: { code, message: "rejected", requestId: "r" } }));
    await assert.rejects(response, { code, source: "daemon", acceptance: "rejected", requestId: "r" });
    assert.equal(client.pending.size, 0);
  }
});
