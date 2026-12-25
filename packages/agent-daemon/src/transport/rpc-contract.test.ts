import { once } from "node:events";
import { WebSocket } from "ws";
import { AUTH_RPC_ERRORS, REMOTE_ERRORS, RpcRequestSchema } from "@myagent/protocol-sdk";
import { expect, test } from "vitest";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";

const retired = ["history.scan", "history.import", "migration.scan", "migration.import"];

test("the public RPC schema advertises only available methods", () => {
  const methods = RpcRequestSchema.shape.method.options;
  for (const method of retired) expect(methods).not.toContain(method);
  expect(methods).toEqual(expect.arrayContaining([
    "migration.preview", "migration.apply", "history.syncStatus", "group.board.create", "group.board.list", "group.board.review",
    "bot.syncNow", "bot.syncStatus", "bot.bindAccount"
  ]));
});

test("unsupported methods return correlated errors and leave active methods usable", async () => {
  const app = await startIsolatedDaemon({ env: { BOT_WEBHOOK_ENABLED: "0" } });
  try {
    // The test client accepts only responses carrying the original request id.
    await expect(app.rpc("group.board.review")).rejects.toThrow(/任务不存在/);
    await expect(app.rpc("bot.syncNow")).resolves.toMatchObject({ phase: "local" });
    await expect(app.rpc("bot.syncStatus")).resolves.toMatchObject({ phase: "local" });
    await expect(app.rpc("bot.bindAccount", { botId: "bot_local" })).rejects.toThrow(/本机桌面端/);
    for (const method of retired) {
      await expect(app.rpc(method)).rejects.toThrow(/旧版迁移接口已停用/);
    }
    await expect(app.rpc("missing.method")).rejects.toThrow(/Method not found/);
    await expect(app.rpc("system.ping")).resolves.toMatchObject({ status: "alive" });
  } finally {
    await app.stop();
  }
}, 45_000);

test("auth gates every domain on a live connection and preserves string request ids", async () => {
  const app = await startIsolatedDaemon({ env: { BOT_WEBHOOK_ENABLED: "0" } });
  const socket = new WebSocket("ws://127.0.0.1:" + app.port);
  let seq = 0;
  async function request(method: string, params: Record<string, unknown> = {}) {
    const id = "request-" + ++seq;
    socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    for (;;) {
      const [data] = await once(socket, "message");
      const response = JSON.parse(String(data));
      if (response.method === "daemon.event") continue;
      expect(response).toMatchObject({ jsonrpc: "2.0", id });
      return response;
    }
  }
  try {
    await once(socket, "open");
    const { token } = await app.rpc<{ token: string }>("auth.setup", { password: "isolated-test-only" });
    const denied = { error: { code: AUTH_RPC_ERRORS.UNAUTHORIZED } };
    for (const method of ["bot.list", "task.list", "group.list", "account.overview", "plugin.list", "unknown"]) {
      expect(await request(method)).toMatchObject(denied);
    }
    expect(await request("system.ping")).toMatchObject({ result: { status: "alive" } });
    expect(await request("auth.verify", { token })).toMatchObject({ result: { valid: true } });
    expect(await request("group.list")).toMatchObject({ result: expect.any(Array) });
    expect(await request("remote.subscribe")).toMatchObject({ error: { code: REMOTE_ERRORS.STREAM_TOKEN_INVALID } });
    expect(await request("auth.logout", { token })).toMatchObject({ result: { revoked: true } });
    expect(await request("group.list")).toMatchObject(denied);
  } finally {
    socket.close();
    await app.stop();
  }
}, 45_000);
