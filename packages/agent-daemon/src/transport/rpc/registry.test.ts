import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RpcRequestSchema } from "@myagent/protocol-sdk";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import type { RpcContext } from "./context.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-rpc-registry-"));
let db: typeof import("../../db/sqlite.js").daemonDb;
let createTestRuntime: typeof import("../../testing/daemon-runtime.js").createTestRuntime;
let registerRoutes: typeof import("./registry.js").registerRoutes;

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "registry.db"));
  ({ daemonDb: db } = await import("../../db/sqlite.js"));
  ({ createTestRuntime } = await import("../../testing/daemon-runtime.js"));
  ({ registerRoutes } = await import("./registry.js"));
}, 30_000);

afterAll(() => {
  db?.db.close();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it("covers every SDK method except the five connection authentication calls", () => {
  const methods = new Set<string>(RpcRequestSchema.shape.method.options);
  for (const method of ["auth.status", "auth.setup", "auth.login", "auth.verify", "auth.logout"]) {
    expect(methods.delete(method)).toBe(true);
  }
  expect(new Set(createTestRuntime().routes.keys())).toEqual(methods);
});

it("rejects collisions between domains and with the task runtime", async () => {
  const domain = { "bot.list": vi.fn() };
  expect(() => registerRoutes([domain, domain])).toThrow("Duplicate daemon RPC bot.list");
  const { taskRoutes } = await import("./tasks.js");
  expect(() => registerRoutes([taskRoutes(createTestRuntime()), { "task.start": vi.fn() }])).toThrow("Duplicate daemon RPC task.start");
});

it("checks Bot ownership before reading a run or changing a session", async () => {
  const runtime = createTestRuntime();
  db.createBot({ id: "owner", name: "QA", avatar: "Q", expertId: "test", persona: "",
    preferredModelId: null, directory: path.join(home, "bots", "qa"), projectPath: home });
  db.createChatSession("session", "original", "owner");
  db.createBotAutomation({ id: "auto", botId: "owner", name: "QA", prompt: "test", enabled: true,
    triggerType: "manual", projectPath: home, isolation: "local", schedule: null, timezone: "UTC",
    nextRunAt: null, webhookToken: null, webhookSigningKey: null, webhookFilter: {}, requireSignature: true });
  db.createBotRun({ id: "run", botId: "owner", automationId: "auto", triggerType: "manual", projectPath: home, prompt: "test" });
  const visible = vi.spyOn(db, "botVisibleToAccount").mockReturnValue(false);
  const reply = vi.fn();
  const call = async (method: RpcContext["method"], params: RpcContext["params"]) => {
    await runtime.routes.get(method)!({
      method, params, ws: {} as WebSocket, remote: false, stdio: true, localClient: true,
      clientOwner: () => undefined, reply, fail: vi.fn(), notify: vi.fn()
    });
  };
  try {
    await expect(call("bot.run.get", { runId: "run" })).rejects.toThrow("运行不存在");
    await expect(call("chat.renameSession", { sessionId: "session", title: "changed" })).rejects.toThrow("会话不存在");
    expect(reply).not.toHaveBeenCalled();
    expect(db.getChatSession("session")?.title).toBe("original");
    visible.mockReturnValue(true);
    await call("bot.run.get", { runId: "run" });
    expect(reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "run" }));
  } finally {
    visible.mockRestore();
  }
});

it("limits Platform account management to the local desktop transport", async () => {
  const runtime = createTestRuntime();
  const reply = vi.fn();
  for (const method of ["platform.status", "platform.configure", "platform.forget", "platform.connectKey", "platform.rename", "platform.begin", "platform.complete", "platform.refresh", "platform.logout"] as const) {
    for (const remote of [true, false]) {
      await expect(runtime.routes.get(method)!({
        method, params: {}, ws: {} as WebSocket, remote, stdio: false, localClient: !remote,
        clientOwner: () => undefined, reply, fail: vi.fn(), notify: vi.fn()
      })).rejects.toThrow("本机桌面端");
    }
  }
  expect(reply).not.toHaveBeenCalled();
});
