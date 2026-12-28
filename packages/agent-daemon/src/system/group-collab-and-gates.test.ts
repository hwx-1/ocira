import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { formatGroupSoulPrompt, normalizeGroupSoul } from "./group-soul.js";
import { MAX_CONSECUTIVE_DISPATCH_FAILURES, WorkerCircuitBreaker } from "./worker-circuit-breaker.js";
import { isVerifiedNoChangeCompletion } from "../orchestrator/output-guards.js";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-collab-test-"));
const tmpProject = path.join(tmpHome, "project");
fs.mkdirSync(tmpProject, { recursive: true });

let daemonDb: typeof import("../db/sqlite.js").daemonDb;
let createGroupCollabTools: typeof import("./group-collab-tools.js").createGroupCollabTools;


beforeAll(async () => {
  process.env.MYAGENT_HOME = tmpHome;
  process.env.DAEMON_DB_PATH = path.join(tmpHome, "collab.db");
  ({ daemonDb } = await import("../db/sqlite.js"));
  ({ createGroupCollabTools } = await import("./group-collab-tools.js"));
});

afterAll(() => {
  daemonDb.db.close();
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("GROUP_SOUL 群级共享宪章", () => {
  it("正常规范可格式化为受控提示词，含密钥文本会被安全拦截", () => {
    const clean = normalizeGroupSoul("  - 改动前先跑单测\r\n- 严禁修改无关模块  ");
    expect(clean).toBe("- 改动前先跑单测\n- 严禁修改无关模块");
    const prompt = formatGroupSoulPrompt(clean);
    expect(prompt).toContain("GROUP_SOUL.md");
    expect(prompt).toContain("改动前先跑单测");
    expect(formatGroupSoulPrompt("")).toBe("");
    expect(() => normalizeGroupSoul("OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop")).toThrow();
  });
});

describe("WorkerCircuitBreaker 3 次连续失败熔断器", () => {
  it("连续失败 3 次触发熔断，人工 reopen 或成功后恢复且保留审计历史", () => {
    const breaker = new WorkerCircuitBreaker();
    const key = "group:g1:bot:fe";
    expect(breaker.recordFailure(key, "err1").broken).toBe(false);
    expect(breaker.recordFailure(key, "err2").broken).toBe(false);
    const third = breaker.recordFailure(key, "err3");
    expect(third.broken).toBe(true);
    expect(third.consecutiveFailures).toBe(MAX_CONSECUTIVE_DISPATCH_FAILURES);
    expect(breaker.isBroken(key)).toBe(true);

    const reopened = breaker.reopen(key);
    expect(reopened.broken).toBe(false);
    expect(reopened.consecutiveFailures).toBe(0);
    expect(reopened.totalFailures).toBe(3);
    expect(reopened.reopenedCount).toBe(1);

    breaker.recordFailure(key, "err4");
    const ok = breaker.recordSuccess(key);
    expect(ok.consecutiveFailures).toBe(0);
    expect(ok.broken).toBe(false);
  });
});

describe("群聊 Bot 自主协作工具与决策门闭环", () => {
  it("只向发起任务投递回信，禁止自发自收和二次转派，保留群决策门", async () => {
    const groupId = "grp_collab_1";
    daemonDb.createBot({
      id: "bot_fe",
      name: "前端主程",
      avatar: "🎨",
      persona: "负责桌面端与移动端 UI",
      preferredModelId: null,
      directory: path.join(tmpHome, "bots", "bot_fe")
    });
    daemonDb.createBot({
      id: "bot_be",
      name: "后端主程",
      avatar: "🛠️",
      persona: "负责 Daemon 与 API 契约",
      preferredModelId: null,
      directory: path.join(tmpHome, "bots", "bot_be")
    });
    daemonDb.createGroup({ id: groupId, name: "联调群", projectPath: tmpProject, isolation: "worktree" });
    daemonDb.addGroupMember(groupId, "bot_fe");
    daemonDb.addGroupMember(groupId, "bot_be");
    daemonDb.updateGroupSoul(groupId, "必须保持三端协议字段一致");
    expect(daemonDb.getGroup(groupId)?.group_soul).toBe("必须保持三端协议字段一致");

    const { beginAttempt } = await import("./task-settlement.js");
    const { bindRequest } = await import("./group-requests.js");
    for (const name of ["fe", "be"]) {
      daemonDb.createWorker({ id: "w_" + name, taskId: "task_" + name + "_1", groupId,
        botId: "bot_" + name, projectPath: tmpProject, agentKind: "builtin" });
    }
    daemonDb.createTask({
      id: "task_fe_1", workerId: "w_fe",
      prompt: "改造群聊消息布局",
      workspacePath: tmpProject,
      groupId,
      botId: "bot_fe",
      isolation: "worktree"
    });
    daemonDb.createTask({
      id: "task_be_1", workerId: "w_be",
      prompt: "核对后端字段",
      workspacePath: tmpProject,
      groupId,
      botId: "bot_be",
      isolation: "worktree"
    });

    const boardTask = daemonDb.createGroupBoardTask({
      id: "bt_ui_1",
      groupId,
      title: "统一群聊消息协议",
      instruction: "核对字段并改造展示",
      publisher: "user"
    });
    expect(daemonDb.claimGroupBoardTask(boardTask.id, groupId, "bot_fe", "task_fe_1")).toBe(true);

    const groupMsgs: Array<{ kind: string; content: string; meta: Record<string, unknown> }> = [];
    const feAttempt = beginAttempt("task_fe_1", 1);
    const beAttempt = beginAttempt("task_be_1", 1);
    const dispatchQuestion = vi.fn(async (mailId: number) => {
      bindRequest(mailId, "task_be_1", "w_be", "desktop");
      return { queued: true, taskId: "task_be_1" };
    });
    const emitGate = vi.fn();
    const emitBoard = vi.fn();

    const feTools = createGroupCollabTools({
      taskId: "task_fe_1",
      groupId,
      botId: "bot_fe",
      botName: "前端主程",
      workerId: "w_fe", owner: "desktop", attemptId: feAttempt, active: () => true,
      emitMessage: vi.fn(),
      isBotBusy: () => false,
      appendGroupMessage: (row) => groupMsgs.push({ kind: row.kind, content: row.content, meta: row.meta }),
      emitMailboxMessage: vi.fn(),
      emitGateUpdated: emitGate,
      emitBoardUpdated: emitBoard,
      dispatchQuestion
    });

    // 1. 成员发现
    const peersRes = await (feTools["collab.listBots"].execute as (args: Record<string, never>) => Promise<any>)({});
    expect(peersRes.ok).toBe(true);
    expect(peersRes.peers.map((p: { botId: string }) => p.botId)).toEqual(["bot_be"]);

    // 2. 禁止自发自收
    const selfRes = await (feTools["collab.askBot"].execute as (args: any) => Promise<any>)({
      toBot: "bot_fe",
      type: "question",
      subject: "问自己",
      body: "测试"
    });
    expect(selfRes.ok).toBe(false);

    // 3. 向后端主程提问并自动唤醒
    const askRes = await (feTools["collab.askBot"].execute as (args: any) => Promise<any>)({
      toBot: "后端主程",
      type: "question",
      subject: "确认 createdAt 字段是否会被 relay 改写",
      body: "请核对 relay 转发逻辑是否保留 sender/botId/kind/createdAt"
    });
    expect(askRes.ok).toBe(true);
    expect(askRes.woken).toBe(true);
    expect(dispatchQuestion).toHaveBeenCalledOnce();

    // 4. 回复只关联原尝试，不能启动新轮次
    const beTools = createGroupCollabTools({
      taskId: "task_be_1",
      groupId,
      botId: "bot_be",
      botName: "后端主程",
      workerId: "w_be", owner: "desktop", attemptId: beAttempt, active: () => true,
      emitMessage: vi.fn(),
      isBotBusy: () => false,
      appendGroupMessage: (row) => groupMsgs.push({ kind: row.kind, content: row.content, meta: row.meta }),
      emitMailboxMessage: vi.fn(),
      emitGateUpdated: emitGate,
      emitBoardUpdated: emitBoard,
      dispatchQuestion
    });
    const replyRes = await (beTools["collab.replyMail"].execute as (args: any) => Promise<any>)({
      mailId: askRes.mailId,
      body: "已核对 relay 源码，四个字段均透传不改写。"
    });
    expect(replyRes.ok).toBe(true);
    expect(replyRes.wokenAskingBot).toBe(false);
    expect(daemonDb.consumeGroupReplies("task_fe_1", beAttempt, "desktop")).toEqual([]);
    expect(daemonDb.consumeGroupReplies("task_fe_1", feAttempt, "other")).toEqual([]);
    expect(daemonDb.consumeGroupReplies("task_fe_1", feAttempt, "desktop")).toEqual([
      { mailId: askRes.mailId, body: "已核对 relay 源码，四个字段均透传不改写。" }
    ]);
    expect(daemonDb.consumeGroupReplies("task_fe_1", feAttempt, "desktop")).toEqual([]);

    // 5. 非打扰进度汇报（不触发任何唤醒）
    const statusRes = await (feTools["collab.postStatus"].execute as (args: any) => Promise<any>)({
      phase: "联调确认",
      summary: "已收到后端核对结论，准备实施改造"
    });
    expect(statusRes.ok).toBe(true);
    expect(dispatchQuestion).toHaveBeenCalledTimes(1);

    // 6. 创建阻塞型决策门（自动挂起任务板条目为 pending_approval）
    const gateRes = await (feTools["collab.createGate"].execute as (args: any) => Promise<any>)({
      question: "是否保留旧版单气泡布局开关？",
      options: [
        { key: "A", label: "直接切换新布局（推荐）", description: "删除旧分支代码，降低维护成本" },
        { key: "B", label: "保留设置项切换", description: "允许用户回退旧样式" }
      ]
    });
    expect(gateRes.ok).toBe(true);
    expect(emitGate).toHaveBeenCalledOnce();
    expect(daemonDb.getGroupBoardTask(boardTask.id)?.status).toBe("pending_approval");

    // 7. 决策门拍板与任务板审批通过
    const resolved = daemonDb.resolveDecisionGate({
      id: gateRes.gateId,
      status: "resolved",
      selectedOption: "A",
      note: "直接切换即可"
    });
    expect(resolved?.status).toBe("resolved");
    expect(resolved?.selectedOption).toBe("A");
    const reviewed = daemonDb.reviewGroupBoardTask(boardTask.id, "approved", "按 A 执行");
    expect(reviewed?.status).toBe("approved");

    // 8. 接收任务不能再转派，重建工具集或重启不重置此限制
    const blocked = await (beTools["collab.askBot"].execute as (args: any) => Promise<any>)({
      toBot: "bot_fe", type: "question", subject: "嵌套追问", body: "应被拦下"
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("不可再次转派");

    // 9. 调用 collab.createGate 后 0 文件改动允许安全结案等待唤醒
    expect(
      isVerifiedNoChangeCompletion([
        {
          status: "completed",
          output: "已发起决策门等待群主拍板。",
          toolEventsObservable: true,
          toolLedger: [{ toolName: "collab_createGate", status: "ok" }]
        }
      ])
    ).toBe(true);
  });
});
