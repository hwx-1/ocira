/**
 * 群聊 Bot 自主协作工具集（对标 Orca orchestration send / reply / gate-create + bot list）：
 *
 * 将底层持久化的 `mailbox_messages` 与 `decision_gates` 封装为受控的 Agent Tool：
 * - `collab.listBots`：发现同群其他启用成员、职责摘要与忙闲状态；
 * - `collab.askBot`：向同群另一位 Bot 发起 `question`（提问）或 `handoff`（子任务转交），持久化入邮箱并事件驱动唤醒对方；
 * - `collab.replyMail`：回复发给自己的待处理邮箱消息，自动标记已处理并唤醒提问方继续执行；
 * - `collab.postStatus`：仅记录进展到群消息/任务板，**绝不唤醒任何 Bot**（对标 Orca `--type status`，防死循环寒暄）；
 * - `collab.createGate`：创建阻塞型决策门（Decision Gate），挂起等待群主拍板，决断后自动唤醒本 Bot。
 *
 * 安全与防循环约束：
 * - 每次工具调用实时复核 `groupWorkerScope` 与当前任务状态，禁止跨群、跨项目或向已禁用成员发信；
 * - 禁止自发自收；单任务最多发出 5 封协作邮件；跨 Bot 调用链深度上限 3 跳；
 * - 邮件正文与状态自动经过密钥/隐私检测拦截，避免敏感信息泄漏到群聊或跨 Bot 上下文。
 */
import { randomUUID } from "node:crypto";
import { tool, type CoreTool } from "ai";
import { z } from "zod";
import type { DecisionGateOption, DecisionGateView } from "@myagent/protocol-sdk";
import { daemonDb, type BotRow, type DecisionGateRow, type GroupBoardTaskRow, type MailboxMessageRow } from "../db/sqlite.js";
import { groupWorkerScope } from "./group-handoff.js";
import { sensitiveMemoryReason } from "../memory/privacy.js";
import { listRemoteHosts, resolveWorkPlacement } from "./remote-hosts.js";

export const MAX_COLLAB_MAILS_PER_TASK = 5;
export const MAX_COLLAB_HOP_DEPTH = 3;

export interface GroupCollabToolDeps {
  taskId: string;
  groupId: string;
  botId: string;
  botName: string;
  workerId: string | null;
  /** 当前任务在跨 Bot 提问/转交链中的跳数（默认 0，超过 MAX_COLLAB_HOP_DEPTH 禁止继续外发） */
  hopDepth?: number;
  isBotBusy: (botId: string) => boolean;
  /** 落一条群消息（kind = collab 或 gate）并广播 */
  appendGroupMessage: (row: {
    sender: "bot" | "system";
    botId: string | null;
    kind: "collab" | "gate";
    content: string;
    taskId: string | null;
    meta: Record<string, unknown>;
  }) => void;
  /** 广播邮箱事件 */
  emitMailboxMessage: (row: MailboxMessageRow) => void;
  /** 广播决策门变化 */
  emitGateUpdated: (gate: DecisionGateView) => void;
  /** 广播任务板条目变化 */
  emitBoardUpdated: (task: GroupBoardTaskRow) => void;
  /** 事件驱动唤醒目标 Bot（处理 question / handoff 邮件） */
  wakeTargetBot: (input: {
    groupId: string;
    mail: MailboxMessageRow;
    fromBot: BotRow;
    toBot: BotRow;
    nextHopDepth: number;
  }) => { queued: boolean; taskId?: string; reason?: string };
  /** 回复邮件后自动唤醒发起提问的 Bot 继续推进 */
  wakeAskingBot: (input: {
    groupId: string;
    originalMail: MailboxMessageRow;
    replyMail: MailboxMessageRow;
    replierBot: BotRow;
    askingBot: BotRow;
  }) => { woken: boolean; taskId?: string; reason?: string };
}

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

export function decisionGateView(row: DecisionGateRow): DecisionGateView {
  return {
    id: row.id,
    groupId: row.groupId,
    taskId: row.taskId,
    boardTaskId: row.boardTaskId,
    botId: row.botId,
    question: row.question,
    options: row.options,
    status: row.status,
    selectedOption: row.selectedOption,
    note: row.note,
    resolvedBy: row.resolvedBy,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt
  };
}

export function createGroupCollabTools(deps: GroupCollabToolDeps): Record<string, CoreTool> {
  const { taskId, groupId, botId, botName, workerId } = deps;
  const hopDepth = deps.hopDepth ?? 0;
  const round = daemonDb.getTask(taskId)?.round;
  let sentMailCount = 0;

  const authorized = (): boolean => {
    const task = daemonDb.getTask(taskId);
    return (
      task?.status === "running" &&
      task.round === round &&
      task.botId === botId &&
      groupWorkerScope(task)?.id === groupId
    );
  };

  const resolvePeerBot = (targetBotIdOrName: string): BotRow | undefined => {
    const memberIds = daemonDb.listGroupMembers(groupId);
    const key = targetBotIdOrName.trim();
    const lower = key.toLowerCase();
    for (const memberId of memberIds) {
      const bot = daemonDb.getBot(memberId);
      if (!bot || !bot.enabled) continue;
      if (bot.id === key || bot.name.toLowerCase() === lower) {
        return bot;
      }
    }
    return undefined;
  };

  return {
    "collab.listBots": tool({
      description: "查看本群其他可协作的启用成员（Bot ID、名称、职责简介与当前忙闲状态），用于决定向谁提问或转交子任务。",
      parameters: z.object({}),
      execute: async () => {
        if (!authorized()) return { ok: false, error: "当前任务无群协作权限或已结束" };
        const bots = daemonDb
          .listGroupMembers(groupId)
          .filter((id) => id !== botId)
          .map((id) => daemonDb.getBot(id))
          .filter((bot): bot is BotRow => Boolean(bot && bot.enabled))
          .map((bot) => ({
            botId: bot.id,
            name: bot.name,
            summary: clip(bot.persona || "通用群成员", 160),
            busy: deps.isBotBusy(bot.id)
          }));
        return {
          ok: true,
          selfBotId: botId,
          hopDepth,
          remainingMailBudget: Math.max(0, MAX_COLLAB_MAILS_PER_TASK - sentMailCount),
          peers: bots
        };
      }
    }),

    "collab.askBot": tool({
      description:
        "向本群另一位 Bot 发起提问（question）或子任务转交（handoff）。消息会持久化到邮箱并自动唤醒对方；对方回复后系统会自动唤醒你，禁止轮询等待。",
      parameters: z.object({
        toBot: z.string().trim().min(1).max(128).describe("目标 Bot 的 botId 或准确名称（从 collab.listBots 获取）"),
        type: z.enum(["question", "handoff"]).default("question").describe("question=询问信息待回复；handoff=转交子任务给对方"),
        subject: z.string().trim().min(1).max(120).describe("简明主题（一句说清需要什么）"),
        body: z.string().trim().min(1).max(4000).describe("自包含的上下文、具体问题或验收要求（不含密钥）")
      }),
      execute: async ({ toBot, type, subject, body }) => {
        if (!authorized()) return { ok: false, error: "当前任务无群协作权限或已结束" };
        if (hopDepth >= MAX_COLLAB_HOP_DEPTH) {
          return {
            ok: false,
            error: `已达到跨 Bot 协作链最大深度（${MAX_COLLAB_HOP_DEPTH} 跳），请直接完成当前职责或创建决策门交由群主拍板。`
          };
        }
        if (sentMailCount >= MAX_COLLAB_MAILS_PER_TASK) {
          return {
            ok: false,
            error: `本轮协作发信已达上限（${MAX_COLLAB_MAILS_PER_TASK} 条），请收敛当前任务结论。`
          };
        }
        const secretReason = sensitiveMemoryReason(`${subject}\n${body}`);
        if (secretReason) {
          return { ok: false, error: `消息内容疑似包含敏感凭证（${secretReason}），已拦截外发。` };
        }
        const target = resolvePeerBot(toBot);
        if (!target) {
          return { ok: false, error: `未在本群找到已启用的成员「${toBot}」，请先调用 collab.listBots 确认。` };
        }
        if (target.id === botId) {
          return { ok: false, error: "不能给自己发送协作邮件；请直接在当前任务中处理。" };
        }
        const senderBot = daemonDb.getBot(botId);
        if (!senderBot) return { ok: false, error: "当前 Bot 状态异常" };

        const mail = daemonDb.appendMailboxMessage({
          workerId,
          to: `bot:${target.id}`,
          type,
          subject,
          body: `[from_bot:${botId}][from_task:${taskId}][group:${groupId}][depth:${hopDepth + 1}]\n${body}`,
          priority: type === "handoff" ? 1 : 0,
          delivery: "queue",
          requestId: `collab_${taskId}_${randomUUID().slice(0, 8)}`
        });
        sentMailCount += 1;
        deps.emitMailboxMessage(mail);

        const typeLabel = type === "handoff" ? "转交子任务" : "发起提问";
        deps.appendGroupMessage({
          sender: "bot",
          botId,
          kind: "collab",
          content: `${botName} → ${target.name}（${typeLabel}）：${subject}\n${clip(body, 600)}`,
          taskId,
          meta: {
            collabKind: "mail",
            mailId: mail.id,
            mailType: type,
            fromBotId: botId,
            toBotId: target.id,
            subject
          }
        });

        const wake = deps.wakeTargetBot({
          groupId,
          mail,
          fromBot: senderBot,
          toBot: target,
          nextHopDepth: hopDepth + 1
        });
        return {
          ok: true,
          mailId: mail.id,
          toBotId: target.id,
          toBotName: target.name,
          type,
          woken: wake.queued,
          targetTaskId: wake.taskId ?? null,
          hint: wake.queued
            ? `已发送给 ${target.name} 并唤醒对方处理。请先完成你当前可独立推进的部分，或直接结束本轮等待回信唤醒。`
            : `已投递到 ${target.name} 邮箱（${wake.reason ?? "待空闲处理"}）。`
        };
      }
    }),

    "collab.replyMail": tool({
      description: "回复另一位 Bot 发来的待处理协作邮件（question/handoff），自动标记已处理并唤醒提问方继续推进。",
      parameters: z.object({
        mailId: z.number().int().positive().safe().describe("要回复的邮箱消息 ID（来自任务提示中的 #mailId）"),
        body: z.string().trim().min(1).max(4000).describe("明确、自包含的回答与核查依据")
      }),
      execute: async ({ mailId, body }) => {
        if (!authorized()) return { ok: false, error: "当前任务无群协作权限或已结束" };
        const secretReason = sensitiveMemoryReason(body);
        if (secretReason) {
          return { ok: false, error: `回复内容疑似包含敏感凭证（${secretReason}），已拦截发送。` };
        }
        const original = daemonDb.getMailboxMessage(mailId);
        if (!original || original.to_addr !== `bot:${botId}`) {
          return { ok: false, error: `未找到发给你的待处理邮件 #${mailId}` };
        }
        if (original.state === "handled") {
          return { ok: false, error: `邮件 #${mailId} 已经回复处理过，无需重复发送` };
        }
        const fromMatch = /^\[from_bot:([^\]]+)\]/.exec(original.body);
        const askingBotId = fromMatch?.[1] ?? "";
        const askingBot = askingBotId ? daemonDb.getBot(askingBotId) : undefined;
        const replierBot = daemonDb.getBot(botId);
        if (!replierBot) return { ok: false, error: "当前 Bot 状态异常" };

        daemonDb.markMailboxHandled(original.id);
        const reply = daemonDb.appendMailboxMessage({
          workerId,
          to: askingBot ? `bot:${askingBot.id}` : "coordinator",
          type: "status",
          subject: `回复 #${original.id}：${original.subject}`,
          body: `[from_bot:${botId}][reply_to:${original.id}][group:${groupId}]\n${body}`,
          replyTo: original.id
        });
        deps.emitMailboxMessage(reply);

        deps.appendGroupMessage({
          sender: "bot",
          botId,
          kind: "collab",
          content: `${botName} 回复 ${askingBot?.name ?? "发起方"}（#${original.id}）：${clip(body, 600)}`,
          taskId,
          meta: {
            collabKind: "mail_reply",
            mailId: reply.id,
            replyToMailId: original.id,
            fromBotId: botId,
            toBotId: askingBot?.id ?? undefined,
            subject: original.subject
          }
        });

        const wake = askingBot
          ? deps.wakeAskingBot({
              groupId,
              originalMail: original,
              replyMail: reply,
              replierBot,
              askingBot
            })
          : { woken: false, reason: "未找到原发起 Bot" };

        return {
          ok: true,
          replyMailId: reply.id,
          originalMailId: original.id,
          wokenAskingBot: wake.woken,
          askingTaskId: wake.taskId ?? null
        };
      }
    }),

    "collab.postStatus": tool({
      description: "向群聊与当前认领任务板同步一条非打扰进度状态（仅记录，绝不唤醒其他 Bot，避免循环对话）。",
      parameters: z.object({
        summary: z.string().trim().min(1).max(600).describe("简明进展（1-2 句）"),
        phase: z.string().trim().min(1).max(40).default("进展同步")
      }),
      execute: async ({ summary, phase }) => {
        if (!authorized()) return { ok: false, error: "当前任务无群协作权限或已结束" };
        const secretReason = sensitiveMemoryReason(summary);
        if (secretReason) return { ok: false, error: `状态文本疑似包含敏感凭证（${secretReason}），已拦截。` };

        const boardTask = daemonDb.findGroupBoardTaskByTaskId(taskId);
        if (boardTask && boardTask.groupId === groupId) {
          const updated = daemonDb.appendGroupBoardTaskProgress(boardTask.id, {
            phase,
            summary,
            timestamp: Date.now()
          });
          if (updated) deps.emitBoardUpdated(updated);
        }
        deps.appendGroupMessage({
          sender: "bot",
          botId,
          kind: "collab",
          content: `${botName} · ${phase}：${summary}`,
          taskId,
          meta: {
            collabKind: "status",
            mailType: "status",
            fromBotId: botId,
            phase
          }
        });
        return { ok: true, recorded: true };
      }
    }),

    "collab.createGate": tool({
      description:
        "创建阻塞型决策门（Decision Gate）：遇到架构分叉、高风险变更或需群主拍板时调用，展示结构化选项卡片并暂停等待群主决断；群主拍板后系统会自动唤醒你继续执行。",
      parameters: z.object({
        question: z.string().trim().min(1).max(600).describe("需要群主拍板的具体问题"),
        options: z
          .array(
            z.object({
              key: z.string().trim().min(1).max(16).describe("选项代号，如 A / B / C"),
              label: z.string().trim().min(1).max(120).describe("选项简短标题"),
              description: z.string().trim().max(300).optional().describe("该选项的影响或代价")
            })
          )
          .min(2)
          .max(6)
          .describe("至少 2 个明确互斥选项（推荐方案放首位）"),
        boardTaskId: z.string().trim().min(1).max(128).optional().describe("关联的群任务板条目 ID（可选，省略时自动关联当前已认领条目）")
      }),
      execute: async ({ question, options, boardTaskId }) => {
        if (!authorized()) return { ok: false, error: "当前任务无群协作权限或已结束" };
        const secretReason = sensitiveMemoryReason(`${question}\n${JSON.stringify(options)}`);
        if (secretReason) return { ok: false, error: `决策门内容疑似包含敏感凭证（${secretReason}），已拦截。` };

        const linkedBoard =
          (boardTaskId ? daemonDb.getGroupBoardTask(boardTaskId) : undefined) ??
          daemonDb.findGroupBoardTaskByTaskId(taskId);
        const validBoardId = linkedBoard && linkedBoard.groupId === groupId ? linkedBoard.id : null;

        const normalizedOptions: DecisionGateOption[] = options.map((opt, index) => ({
          key: opt.key || String.fromCharCode(65 + index),
          label: opt.label,
          ...(opt.description ? { description: opt.description } : {})
        }));

        const gate = daemonDb.createDecisionGate({
          id: `gate_${randomUUID().slice(0, 8)}`,
          groupId,
          taskId,
          boardTaskId: validBoardId,
          botId,
          question,
          options: normalizedOptions
        });

        if (validBoardId) {
          const paused = daemonDb.setGroupBoardTaskPendingApproval(validBoardId, `等待决策门拍板：${clip(question, 80)}`);
          if (paused) deps.emitBoardUpdated(paused);
        }

        const view = decisionGateView(gate);
        deps.emitGateUpdated(view);
        deps.appendGroupMessage({
          sender: "bot",
          botId,
          kind: "gate",
          content: `【决策门】${question}`,
          taskId,
          meta: {
            gateId: view.id,
            gateQuestion: view.question,
            gateOptions: view.options,
            gateStatus: view.status,
            boardTaskId: validBoardId ?? undefined
          }
        });

        return {
          ok: true,
          gateId: view.id,
          status: view.status,
          hint: "决策门已发送至群聊等待群主拍板。请说明等待决断的要点并立即结束本轮（无需修改文件），群主决断后系统会自动唤醒你继续执行。"
        };
      }
    }),

    "collab.listHosts": tool({
      description: "查看当前本机及已配对远端主机的项目就绪状态，并可按项目名解析推荐执行落点（对标 Orca host list / project setups）。",
      parameters: z.object({
        projectHint: z.string().trim().max(240).optional().describe("可选：目标项目名或路径，用于自动解析落点"),
        preferredHost: z.string().trim().max(128).optional().describe("可选：用户显式指定的主机名或 ID")
      }),
      execute: async ({ projectHint, preferredHost }) => {
        if (!authorized()) return { ok: false, error: "当前任务无群协作权限或已结束" };
        const hosts = listRemoteHosts();
        const placement = projectHint ? resolveWorkPlacement(hosts, projectHint, preferredHost) : null;
        return { ok: true, hosts, placement };
      }
    })
  };
}
