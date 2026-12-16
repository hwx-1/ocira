import { RpcRequestSchema } from "@myagent/protocol-sdk";
import { expect, test } from "vitest";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";

const retired = ["history.scan", "history.import", "migration.scan", "migration.import"];

test("the public RPC schema advertises only available methods", () => {
  const methods = RpcRequestSchema.shape.method.options;
  for (const method of [...retired, "group.board.review"]) expect(methods).not.toContain(method);
  expect(methods).toEqual(expect.arrayContaining([
    "migration.preview", "migration.apply", "history.syncStatus", "group.board.create", "group.board.list"
  ]));
});

test("unsupported methods return correlated errors and leave active methods usable", async () => {
  const app = await startIsolatedDaemon({ env: { BOT_WEBHOOK_ENABLED: "0" } });
  try {
    // The test client accepts only responses carrying the original request id.
    await expect(app.rpc("group.board.review")).rejects.toThrow(/群任务板审批暂未开放/);
    for (const method of retired) {
      await expect(app.rpc(method)).rejects.toThrow(/旧版迁移接口已停用/);
    }
    await expect(app.rpc("missing.method")).rejects.toThrow(/Method not found/);
    await expect(app.rpc("system.ping")).resolves.toMatchObject({ status: "alive" });
  } finally {
    await app.stop();
  }
}, 45_000);
