import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { extractBotActionProposals } from "@myagent/protocol-sdk";
import { runAutomationPrecheck } from "./bot-precheck.js";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-bot-p2-"));
const tmpProject = path.join(tmpHome, "project");
fs.mkdirSync(tmpProject, { recursive: true });

let daemonDb: typeof import("../db/sqlite.js").daemonDb;
let botMcp: typeof import("./bot-mcp.js");
let BotRuntime: typeof import("./bot-runtime.js").BotRuntime;

beforeAll(async () => {
  process.env.MYAGENT_HOME = tmpHome;
  process.env.DAEMON_DB_PATH = path.join(tmpHome, "bot-p2.db");
  ({ daemonDb } = await import("../db/sqlite.js"));
  botMcp = await import("./bot-mcp.js");
  ({ BotRuntime } = await import("./bot-runtime.js"));
});

afterAll(() => {
  daemonDb.db.close();
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("Phase 2：Bot 专属 MCP、Precheck 守卫、一次性提醒、多会话与 propose_bot", () => {
  it("支持按 Bot 读写/删除专属 MCP 服务器，拒绝明文密钥与非法 URL", () => {
    const bot = { id: "bot_mcp_1", directory: path.join(tmpHome, "bots", "bot_mcp_1") };
    const saved = botMcp.saveBotMcpServer(bot, {
      botId: bot.id,
      name: "linear",
      transport: "http",
      url: "https://mcp.linear.app/sse",
      description: "Linear Issue 读写"
    });
    expect(saved.id).toMatch(/^bmcp_/);
    expect(botMcp.listBotMcpServers(bot)).toHaveLength(1);
    expect(botMcp.formatBotMcpPrompt(bot)).toContain("linear");

    expect(() =>
      botMcp.saveBotMcpServer(bot, {
        botId: bot.id,
        name: "bad",
        transport: "http",
        url: "https://user:pass@example.com/mcp"
      })
    ).toThrow(/账号或密码/);

    expect(botMcp.deleteBotMcpServer(bot, saved.id)).toBe(true);
    expect(botMcp.listBotMcpServers(bot)).toHaveLength(0);
  });

  it("runAutomationPrecheck 退出码 0 放行，非 0 零 Token 跳过", async () => {
    const ok = await runAutomationPrecheck("exit 0", tmpProject, 10);
    expect(ok.ok).toBe(true);
    const fail = await runAutomationPrecheck("echo 'no work' >&2; exit 1", tmpProject, 10);
    expect(fail.ok).toBe(false);
    expect(fail.exitCode).toBe(1);
    expect(fail.reason).toContain("precheck 未通过");
  });

  it("一次性提醒（triggerType=once）触发后自动停用，且 precheck 失败记 skipped_precheck 不调用 dispatch", async () => {
    const botId = "bot_once_1";
    daemonDb.createBot({
      id: botId,
      name: "巡检官",
      avatar: "🔍",
      persona: "巡检 CI",
      preferredModelId: null,
      directory: path.join(tmpHome, "bots", botId),
      projectPath: tmpProject
    });
    const dispatch = vi.fn(() => ({ workerId: "w1", taskId: "t1", status: "running" }));
    const runtime = new BotRuntime({
      dispatch,
      cancelTask: vi.fn(),
      emit: vi.fn()
    });

    const now = Date.now();
    // 1) precheck 失败 → skipped_precheck 且零 dispatch
    const skippedAuto = daemonDb.createBotAutomation({
      id: "auto_once_skip",
      botId,
      name: "有失败 CI 再唤醒",
      prompt: "排查失败 CI",
      enabled: true,
      triggerType: "once",
      projectPath: tmpProject,
      isolation: "worktree",
      schedule: null,
      timezone: "Asia/Shanghai",
      runAt: now - 1_000,
      precheckCommand: "exit 1",
      precheckTimeoutSec: 15,
      nextRunAt: now - 1_000,
      webhookToken: null,
      webhookSigningKey: null,
      webhookFilter: {},
      requireSignature: true
    });

    // 2) precheck 通过 → 真正派发且自动停用，二次 tick 绝不重复执行
    const okAuto = daemonDb.createBotAutomation({
      id: "auto_once_ok",
      botId,
      name: "发版前提醒",
      prompt: "提醒团队核对 changelog",
      enabled: true,
      triggerType: "once",
      projectPath: tmpProject,
      isolation: "worktree",
      schedule: null,
      timezone: "Asia/Shanghai",
      runAt: now - 500,
      precheckCommand: "exit 0",
      precheckTimeoutSec: 15,
      nextRunAt: now - 500,
      webhookToken: null,
      webhookSigningKey: null,
      webhookFilter: {},
      requireSignature: true
    });

    await runtime.tick(now);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(daemonDb.getBotAutomation(skippedAuto.id)?.enabled).toBe(0);
    expect(daemonDb.getBotAutomation(skippedAuto.id)?.last_run_status).toBe("skipped_precheck");
    expect(daemonDb.getBotAutomation(okAuto.id)?.enabled).toBe(0);

    // 二次 tick 不会重复触发
    await runtime.tick(now + 10_000);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("支持单 Bot 多会话列表（Home Chat + 专题会话）与 propose_bot 动作提案解析", () => {
    const botId = "bot_chats_1";
    daemonDb.createBot({
      id: botId,
      name: "架构师",
      avatar: "🏛️",
      persona: "系统架构",
      preferredModelId: null,
      directory: path.join(tmpHome, "bots", botId)
    });
    const home = daemonDb.createBotChatSession(botId, "架构师主页", "cs_home_1", tmpProject);
    const topic = daemonDb.createBotChatSession(botId, "数据库分库讨论", "cs_topic_1", tmpProject);
    expect(home.sessionId).toBe("cs_home_1");
    expect(topic.sessionId).toBe("cs_topic_1");
    const list = daemonDb.listBotChats(botId);
    expect(list).toHaveLength(2);
    expect(list.filter((c) => c.isHome)).toHaveLength(1);

    const parsed = extractBotActionProposals(
      [
        "建议新增一位安全审计 Bot：",
        "```myagent-bot-action",
        JSON.stringify({
          type: "propose_bot",
          name: "安全审计官",
          purpose: "专注扫描 PR 中的注入与越权漏洞",
          avatar: "🛡️",
          addToGroupId: "grp_1"
        }),
        "```"
      ].join("\n")
    );
    expect(parsed.proposals).toHaveLength(1);
    expect(parsed.proposals[0]).toMatchObject({
      type: "propose_bot",
      name: "安全审计官",
      addToGroupId: "grp_1"
    });
  });
});
