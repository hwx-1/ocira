import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { deriveConversationTitle, type BotTaskCreatedResult } from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import { modelPool } from "../../model-pool/gateway.js";
import { isGitRepo } from "../../sandbox/git-worktree.js";
import { parseTaskAttachmentIds } from "../../system/attachments.js";
import { BotRuntime, runView, type BotDispatchRequest } from "../../system/bot-runtime.js";
import {
  recoverBotReminders, sweepBotReminders, claimDesktopReminder, confirmDesktopReminder, finishBotReminder
} from "../../system/bot-reminders.js";
import { botWebhookServer } from "../../system/bot-webhook-server.js";
import { checkForTask, validateCheckTask } from "../../system/github-check.js";
import { buildBotTaskPrompt } from "../context/bot-task-context.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import { guardRoutes, routeGroup, type RpcRoutes } from "./context.js";

export class BotRunsRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "bots" | "chat" | "events" | "skills" | "tasks">) {}

  botRuntime = new BotRuntime({
    dispatch: (request) => this.dispatchBotRun(request),
    cancelTask: (taskId) => this.services.tasks.lifecycle.cancelBotTask(taskId),
    emit: (event) => this.services.events.emit(event),
    sweepReminders: sweepBotReminders,
    webhookStatus: () => botWebhookServer.status()
  });

  start() {
    recoverBotReminders(Date.now(), true);
    this.botRuntime.start();
    botWebhookServer.start(this.botRuntime).catch((err) => console.error(`[Bots] Webhook 服务启动失败: ${String(err)}`));
  }

  shutdown() {
    this.botRuntime.stop();
    void botWebhookServer.stop();
  }

  /** 自动运行唯一派发入口：复用 worker/worktree/DAG，并按 Bot 设置强制计划与执行审批。 */
  private dispatchBotRun(request: BotDispatchRequest) {
    const groupId = request.automation.group_id;
    const modelSelection = modelPool.selectBotModel(request.bot.preferred_model_id, request.bot.reasoning_effort);
    const dispatched = this.services.tasks.workers.createWorkerAndLaunch({
      botId: request.bot.id,
      groupId,
      projectPath: request.projectPath,
      prompt: request.prompt,
      effectivePrompt: request.effectivePrompt,
      expertId: request.bot.expert_id ?? undefined,
      modelSelection,
      requirePlanApproval: request.requireApproval,
      hasUntrustedEvent: request.hasUntrustedEvent === true,
      botRunId: request.runId,
      gitHubRunId: request.gitHubCheck ? request.runId : undefined,
      isolation: groupId ? (daemonDb.getGroup(groupId)?.isolation ?? "local") : request.automation.isolation
    });
    try {
      if (groupId) {
        const message = daemonDb.appendGroupMessage({
          groupId, sender: "bot", botId: request.bot.id, taskId: dispatched.taskId,
          kind: "progress", content: `自动化：${request.automation.name}`, meta: { runId: request.runId }
        });
        this.services.events.emit({ type: "group.message", groupId, message });
      } else {
        this.recordBotTaskChat(request.bot.id, dispatched.taskId, request.prompt, request.automation.name);
      }
    } catch (err) {
      // 运行已创建，读取任务和取消仍应通过运行记录可用。
      console.error(`[Bots] 写入运行 ${request.runId} 的会话失败: ${String(err)}`);
    }
    return dispatched;
  }

  private recordBotTaskChat(botId: string, taskId: string, prompt: string, title: string,
    sessionId?: string, attachmentIds?: string[], projectPath?: string) {
    const chatSessionId = sessionId ?? `cs_${randomUUID()}`;
    daemonDb.appendChatTurn({
      sessionId: chatSessionId,
      botId,
      newTitle: sessionId ? undefined : title,
      projectPath,
      messages: [
        { role: "user", content: prompt, attachmentIds },
        { role: "assistant", content: "", taskId }
      ]
    });
    this.services.events.emit({ type: "chat.session.updated", botId, sessionId: chatSessionId });
    return chatSessionId;
  }

  private createBotChatTask(params: Record<string, unknown>, desktopOwner?: string, autoWorkflow = false): BotTaskCreatedResult {
    const input = z.object({
      botId: z.string().min(1),
      sessionId: z.string().min(1).optional(),
      projectPath: z.string().trim().min(1).optional(),
      isolation: z.enum(["local", "worktree"]).optional(),
      prompt: z.string().trim().max(20_000),
      attachmentIds: z.array(z.string().min(1).max(128)).max(4).optional(),
      skillIds: z.array(z.string().min(1)).max(12).optional()
    }).parse(params);
    const attachmentIds = parseTaskAttachmentIds(input.attachmentIds, desktopOwner);
    if (!input.prompt && !attachmentIds.length) throw new Error("请输入任务要求");
    if (!input.prompt) input.prompt = "请阅读并总结附件。";
    const bot = this.services.bots.requireBot(input.botId);
    if (!bot.enabled) throw new Error("Bot 已暂停，请先启用");
    const session = this.services.chat.chatSessionForTurn(input.sessionId, bot.id);
    if (session?.groupId) throw new Error("群内单聊不直接派发任务，请使用群聊派活或工作树指令");
    const projectPath = this.services.bots.validateBotProject(input.projectPath ?? bot.project_path);
    if (!projectPath) throw new Error("请选择要执行任务的项目");
    if (session?.projectPath && path.resolve(projectPath) !== session.projectPath) {
      throw new Error("该会话已绑定其他项目，请在目标项目中新建会话");
    }
    const isolation = input.isolation ?? "local";
    if (isolation === "worktree" && !isGitRepo(projectPath)) throw new Error("工作树隔离需要选择 Git 项目，请切回直连本地目录或初始化 Git 仓库");

    const { effectivePrompt, skillPrompt, hasUntrustedEvent } = buildBotTaskPrompt(
      bot, projectPath, session?.id, input, this.services.skills.localSkillScanOptions({ workspacePath: projectPath, bot })
    );
    const { taskId, workerId } = this.services.tasks.workers.createWorkerAndLaunch({
      desktopOwner,
      autoWorkflow,
      botId: bot.id,
      projectPath,
      isolation,
      prompt: input.prompt,
      effectivePrompt,
      skillPrompt,
      expertId: bot.expert_id ?? undefined,
      modelSelection: modelPool.selectBotModel(bot.preferred_model_id, bot.reasoning_effort),
      // 交互式桌面 Bot 对话跟随全局执行权限预设（只读 / 工作区可写 / 完全访问），
      // 不再被定时自动化的默认 approval_mode="manual" 强行锁死为逐项人工审批。
      requirePlanApproval: false,
      hasUntrustedEvent,
      attachmentIds
    });
    try {
      const sessionId = this.recordBotTaskChat(bot.id, taskId, input.prompt, deriveConversationTitle(input.prompt), session?.id, attachmentIds, projectPath);
      return { sessionId, taskId, workerId };
    } catch (err) {
      this.services.tasks.lifecycle.cancelBotTask(taskId);
      throw err;
    }
  }

  readonly routes: RpcRoutes = guardRoutes(({ method, params }) => {
    if (method.startsWith("bot.run.") && params.runId) {
      const run = daemonDb.getBotRun(String(params.runId));
      if (run && !daemonDb.botVisibleToAccount(run.bot_id)) throw new Error("运行不存在");
    }
  }, {
    "bot.chats.list": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const chats = daemonDb.listBotChats(bot.id, Number(params.limit || 50));
      reply({ botId: bot.id, chats });
    },
    "bot.chats.create": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const title = String(params.title || "").trim() || `${bot.name} · 专题对话`;
      const sessionId = `cs_${randomUUID()}`;
      const created = daemonDb.createBotChatSession(bot.id, title, sessionId, bot.project_path);
      this.services.events.emit({ type: "chat.updated", sessionId });
      reply(created);
    },
    "bot.task.create": ({ params, clientOwner, stdio, remote, reply }) => {
      const result = this.createBotChatTask(params, clientOwner(), stdio && !remote && params.autoWorkflow === true);
      reply(result);
    },
    ...routeGroup(["bot.reminder.claim", "bot.reminder.confirm", "bot.reminder.finish"], ({ method, params, remote, localClient, reply }) => {
      if (!localClient || remote) throw new Error("提醒确认仅限本机桌面端");
      const result = method === "bot.reminder.claim" ? claimDesktopReminder()
        : method === "bot.reminder.confirm"
          ? confirmDesktopReminder(z.string().uuid().parse(params.token), z.boolean().parse(params.focused))
          : finishBotReminder(z.string().uuid().parse(params.token),
            z.enum(["submitted", "cancelled", "transient", "unknown"]).parse(params.result));
      reply(result);
    }),
    "bot.run.list": ({ params, reply }) => {
      const botId = params.botId ? String(params.botId) : undefined;
      if (botId) this.services.bots.requireBot(botId);
      const result = daemonDb.listBotRuns({
        botId,
        automationId: params.automationId ? String(params.automationId) : undefined,
        prioritizeOpen: params.prioritizeOpen === true,
        limit: Number(params.limit || 50),
        offset: Number(params.offset || 0)
      });
      reply({ runs: result.runs.map(runView), total: result.total });
    },
    "bot.run.get": ({ params, reply }) => {
      const run = daemonDb.getBotRun(String(params.runId || ""));
      if (!run) throw new Error("运行不存在");
      reply(runView(run));
    },
    "bot.run.review": async ({ params, reply }) => {
      const target = daemonDb.getBotRun(String(params.runId || ""));
      if (target?.task_id && checkForTask(target.task_id) && runView(target).review?.state === "pending") {
        await validateCheckTask(target.task_id);
      }
      const run = this.botRuntime.review(String(params.runId || ""), String(params.attemptId || ""), params.decision);
      reply(run);
    },
    "bot.run.cancel": ({ params, reply }) => {
      const run = this.botRuntime.cancel(String(params.runId || ""));
      reply(run);
    },
    "bot.run.retry": ({ params, reply }) => {
      const run = this.botRuntime.retry(String(params.runId || ""));
      reply(run);
    }
  });
}
