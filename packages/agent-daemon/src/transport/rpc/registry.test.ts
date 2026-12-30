import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { GIT_COLLAB_METHOD_NAMES, MemoryV2Contracts, RpcRequestSchema } from "@myagent/protocol-sdk";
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
  const methods = new Set<string>([...RpcRequestSchema.shape.method.options, ...GIT_COLLAB_METHOD_NAMES]);
  for (const method of ["auth.status", "auth.setup", "auth.login", "auth.verify", "auth.logout"]) {
    expect(methods.delete(method)).toBe(true);
  }
  expect(new Set(createTestRuntime().routes.keys())).toEqual(methods);
});

it("keeps Memory V2 schemas and the generated local contract aligned with actual routes", () => {
  const registered = [...createTestRuntime().routes.keys()].filter(method => method.startsWith("memory.v2.")).sort();
  expect(registered).toEqual(Object.keys(MemoryV2Contracts).sort());
  const script = fileURLToPath(new URL("../../../scripts/memory-eval/rpc.mjs", import.meta.url));
  expect(execFileSync(process.execPath, [script], { encoding: "utf8" })).toContain(registered.length + " methods, ");
});

it("persists Bot file edits in the restored directory and refreshes the inspector and prompt", async () => {
  const { loadBotPrompt, loadGroupBotRole } = await import("../../system/bot-store.js");
  const botId = "bot_files";
  const directory = path.join(home, "bots", "bot_files-restored");
  db.createBot({ id: botId, name: "QA", avatar: "Q", persona: "original", directory, preferredModelId: null });
  const { routes } = createTestRuntime();
  const call = async (method: RpcContext["method"], params: RpcContext["params"]) => {
    const reply = vi.fn();
    await routes.get(method)!({ method, params: { botId, ...params }, ws: {} as WebSocket, remote: false,
      stdio: true, localClient: true, clientOwner: () => undefined, reply, fail: vi.fn(), notify: vi.fn() });
    return reply.mock.calls[0][0];
  };
  for (const [file, content] of [["SOUL.md", "# 角色\n新的职责"], ["MEMORY.md", "private note"]]) {
    const before = await call("bot.get", {});
    await expect(call("bot.files.save", { file })).rejects.toThrow(/内容/);
    const saved = await call("bot.files.save", { file, content });
    expect(saved).toMatchObject({ botId, file, content });
    expect(fs.readFileSync(path.join(directory, file), "utf8")).toBe(content);
    expect(await call("bot.files.get", { file })).toEqual(saved);
    expect((await call("bot.get", {})).updatedAt).toBeGreaterThan(before.updatedAt);
  }
  const bot = db.getBot(botId)!;
  expect(loadBotPrompt(bot)).toContain("新的职责");
  expect(loadBotPrompt(bot)).not.toContain("original");
  expect(loadGroupBotRole(bot).system).toContain("新的职责");
  expect(JSON.stringify(await call("bot.list", {}))).not.toContain("private note");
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

it('validates frozen Git RPC requests, scope and local-only approval without running Git delivery', async () => {
  const routes = createTestRuntime().routes;
  const call = async (name: string, params: RpcContext['params'], remote = false) => {
    const reply = vi.fn();
    await routes.get(name)!({method:name as RpcContext['method'],params,remote,stdio:!remote,localClient:!remote,
      ws:{} as WebSocket,clientOwner:()=>undefined,reply,fail:vi.fn(),notify:vi.fn()});
    return reply.mock.calls[0][0];
  };
  expect(await call('collab.status', {})).toMatchObject({ok:false,error:{code:'INVALID_PARAMS'}});
  expect(await call('collab.status', {cwd:home})).toMatchObject({ok:false,error:{code:'PROJECT_OUT_OF_SCOPE'}});
  expect(await call('git.pushPlan', {cwd:home,force:true})).toMatchObject({ok:false,error:{code:'INVALID_PARAMS'}});
  const cwd=path.join(home,'collab');fs.mkdirSync(cwd);execFileSync('git',['init','-q','-b','main'],{cwd});db.addProject(cwd,'collab');
  expect(await call('collab.status',{cwd})).toMatchObject({ok:true,result:{repo:{isolated:true}}});
  expect(await call('collab.plan',{cwd,intent:{action:'commit'}})).toMatchObject({ok:false,error:{code:'ISOLATED_REPO'}});
  const approvalId='git_registry';db.createApproval({id:approvalId,taskId:'git:registry',actionType:'git.merge',summary:'test',payload:{}});
  await expect(call('approval.resolve',{approvalId,approved:true},true)).rejects.toThrow('本机');
  expect(await call('approval.resolve',{approvalId,approved:true})).toEqual({resolved:true});
  expect(db.getApproval(approvalId)?.status).toBe('approved');
});
