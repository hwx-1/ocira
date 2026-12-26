import { randomUUID } from "node:crypto";
import type { CoreMessage } from "ai";
import { DEFAULT_GENERAL_EXPERT_ID, extractGroupPlanOptions, stripGroupDispatchBlocks } from "@myagent/protocol-sdk";
import { daemonDb, type BotRow } from "../../db/sqlite.js";
import { modelPool } from "../../model-pool/gateway.js";
import { timing, TurnTiming } from "../../context/turn-timing.js";
import type { GroupDiscussionReply } from "../../system/group-auto-dispatch.js";
import { formatGeneratedAssetsNotice, ingestGeneratedAssets } from "../../system/generated-assets.js";
import { GroupReplyDraft, publicDiscussionError } from "./group-reply-draft.js";
import { continueTextStream } from "../../model-pool/text-continuation.js";
import { engineSettings } from "../../system/settings.js";
import { snapshotGroupTurn, buildGroupReply } from "../context/group-context.js";
import type { DaemonRuntime } from "./daemon-runtime.js";

export class GroupDiscussion {
  constructor(private readonly services: Pick<DaemonRuntime, "autoDispatch" | "events" | "terminal">) {}

  /**
   * 群聊轻量讨论模式：目标 Bot 使用同一份既有上下文并发发言。
   * 不创建 worktree / worker，适合方案评审、分工讨论、头脑风暴与追问。
   */
  async runGroupChatDiscussion(options: {
    groupId: string;
    projectPath: string;
    targets: BotRow[];
    userContent: string;
    replyQuote?: string;
    replyToId: number;
    skillsPrompt?: string;
  }) {
    this.services.terminal.keepAwake.acquire();
    try {
      const snapshot = snapshotGroupTurn(options);
      // 本轮讨论成功落库的回复：全部目标结算后据此判断「对话 → 自动派活」。
      const settledReplies: GroupDiscussionReply[] = [];
      // 并发唤醒所有目标 Bot，实时流式推送思考过程与正文，避免排队阻塞
      await Promise.all(
        options.targets.map((bot) => new TurnTiming().run(async () => {
          if (!daemonDb.getGroup(options.groupId)) return;
          const freshBot = daemonDb.getBot(bot.id);
          if (!freshBot || !freshBot.enabled) return;

          const streamId = `grpstream_${randomUUID().slice(0, 8)}`;
          const trace = timing()!;
          let thinkingStartedAt: number | null = null;
          let thinkingDurationMs: number | undefined;

          this.services.events.emit({ type: "group.member_status", groupId: options.groupId, botId: freshBot.id, taskId: null, status: "running" });
          this.services.events.emit({
            type: "group.chat_stream",
            groupId: options.groupId,
            botId: freshBot.id,
            streamId,
            replyToId: options.replyToId,
            phase: "start"
          });

          const startedAt = Date.now();
          let retries = 0;
          let didCompact = false;
          let routedModelId = "";
          let routedEndpointId = "";
          const stage = (phase: "compacting" | "ready" | "retry" | "thinking", details: { attempt?: number; waitMs?: number; active?: boolean } = {}) => {
            if (phase === "retry") retries++;
            if (phase === "compacting") didCompact = true;
            this.services.events.emit({ type: "group.chat_stream", groupId: options.groupId, botId: freshBot.id, modelId: routedModelId || undefined,
              streamId, replyToId: options.replyToId, phase, ...details });
          };
          const draft = new GroupReplyDraft(frame => {
            if (frame.delta?.trim()) trace.mark("firstTextMs");
            this.services.events.emit({ type: "group.chat_stream", groupId: options.groupId, botId: freshBot.id,
              streamId, replyToId: options.replyToId, modelId: routedModelId || undefined, ...frame });
          });
          const finishThinking = () => {
            if (thinkingStartedAt === null) return;
            thinkingDurationMs = (thinkingDurationMs ?? 0) + Math.round(performance.now() - thinkingStartedAt);
            thinkingStartedAt = null;
          };
          const finishDraft = () => {
            finishThinking();
            const { body, summary, firstTextAt } = draft.finish();
            const progress = {
              thinkingDurationMs,
              replyProgress: { summary, startedAt, firstTextAt, finishedAt: Date.now(), retries, didCompact }
            };
            return { body, progress };
          };
          try {
            const { system, contextSources, messages, saveAssets, groupHandoff } = buildGroupReply(options, freshBot, snapshot);
            trace.mark("preparedMs");
            const startStream = (continuationMessages: CoreMessage[]) => modelPool.streamWithFallback({
              traceId: `grpchat_${randomUUID().slice(0, 8)}`,
              contextOwner: ["group", options.groupId, freshBot.id],
              groupHandoff,
              expertId: freshBot.expert_id ?? DEFAULT_GENERAL_EXPERT_ID,
              tier: freshBot.preferred_model_id ? undefined : "fast",
              ...modelPool.selectBotModel(freshBot.preferred_model_id, freshBot.reasoning_effort),
              ...(routedEndpointId ? { endpointId: routedEndpointId, logicalModelId: routedModelId, preferredModelId: routedModelId, source: undefined, actualModelName: undefined, strict: true } : {}),
              system, contextSources,
              messages: continuationMessages,
              onRetry: ({ attempt, delayMs }) => {
                thinkingStartedAt = null;
                stage("retry", { attempt, waitMs: delayMs });
              },
              onCompactingChange: (active) => stage(active ? "compacting" : "ready"),
              onRoute: (info) => {
                if (routedEndpointId && routedEndpointId !== info.endpointId) {
                  thinkingStartedAt = null;
                  stage("retry", { attempt: 1, waitMs: 0 });
                }
                routedModelId = info.logicalModelId;
                routedEndpointId = info.endpointId;
              }
            }).fullStream;

            const emitThinking = (delta: string) => {
              if (!delta || thinkingStartedAt !== null) return;
              thinkingStartedAt = performance.now();
              stage("thinking", { active: true });
            };
            for await (const part of continueTextStream(messages, startStream)) {
              if (part.type === "text-delta" && typeof part.textDelta === "string") {
                if (part.textDelta.trim()) finishThinking();
                draft.append(part.textDelta);
              } else if (part.type === "step-finish" && typeof part.replacement === "string") {
                draft.correct(part.replacement, part.removeChars ?? 0);
              } else if (part.type === "reasoning" && "textDelta" in part && typeof part.textDelta === "string" && part.textDelta) {
                emitThinking(part.textDelta);
              } else if (part.type === "error") {
                throw part.error instanceof Error ? part.error : new Error(String(part.error));
              }
            }

            const { body: finalText, progress } = finishDraft();
            if (!finalText) throw new Error("模型没有返回回复内容，请重试或切换模型。");
            const ingested = ingestGeneratedAssets({
              text: finalText, projectPath: options.projectPath, sandbox: saveAssets ? engineSettings.get().sandbox : undefined
            });
            const rawContent = ingested.assets.length > 0 ? ingested.text : finalText;
            const planOptions = extractGroupPlanOptions(rawContent);
            const content = stripGroupDispatchBlocks(rawContent);
            if (ingested.assets.length > 0) {
              draft.append(`\n\n${formatGeneratedAssetsNotice(ingested.assets)}`);
              draft.finish();
            }
            const msg = daemonDb.appendGroupMessage({
              groupId: options.groupId,
              sender: "bot",
              botId: freshBot.id,
              kind: "text",
              content,
              taskId: null,
              meta: {
                mode: "chat",
                modelId: routedModelId || undefined,
                replyToId: options.replyToId,
                ...(planOptions ? { planOptions } : {}),
                ...progress
              }
            });
            this.services.events.emit({
              type: "group.chat_stream",
              groupId: options.groupId,
              botId: freshBot.id,
              streamId,
              replyToId: options.replyToId,
              phase: "done",
              modelId: routedModelId || undefined,
              message: msg
            });
            this.services.events.emit({ type: "group.message", groupId: options.groupId, message: msg });
            this.services.events.emit({ type: "group.member_status", groupId: options.groupId, botId: freshBot.id, taskId: null, status: "completed" });
            this.services.events.publishTiming("group", trace, "done");
            settledReplies.push({ messageId: msg.id, botId: freshBot.id, botName: freshBot.name, content: rawContent });
          } catch (err) {
            const { body: replyText, progress } = finishDraft();
            const errMsg = publicDiscussionError(err instanceof Error ? err.message : String(err));
            if (replyText) {
              const partial = daemonDb.appendGroupMessage({
                groupId: options.groupId, sender: "bot", botId: freshBot.id, kind: "text",
                content: `${stripGroupDispatchBlocks(replyText)}\n\n（回复中断，内容未完成）`, taskId: null,
                meta: { mode: "chat", modelId: routedModelId || undefined, replyToId: options.replyToId, incomplete: true, ...progress }
              });
              this.services.events.emit({ type: "group.message", groupId: options.groupId, message: partial });
            }
            this.services.events.emit({
              type: "group.chat_stream",
              groupId: options.groupId,
              botId: freshBot.id,
              streamId,
              replyToId: options.replyToId,
              phase: "error",
              error: errMsg
            });
            const sysMsg = daemonDb.appendGroupMessage({
              groupId: options.groupId,
              sender: "system",
              botId: freshBot.id,
              kind: "text",
              content: `${freshBot.name} 回复失败：${errMsg}`,
              taskId: null,
              meta: { error: errMsg, mode: "chat", replyToId: options.replyToId, ...progress }
            });
            this.services.events.emit({ type: "group.message", groupId: options.groupId, message: sysMsg });
            this.services.events.emit({ type: "group.member_status", groupId: options.groupId, botId: freshBot.id, taskId: null, status: "failed" });
            this.services.events.publishTiming("group", trace, "error");
          }
        }))
      );
      // 讨论回合全部结算后再判定一次自动派活：失败或中断的回复不会进入 settledReplies（不产生半成品派发）。
      if (settledReplies.length > 0) {
        try {
          await this.services.autoDispatch.maybeAutoDispatchFromDiscussion({
            groupId: options.groupId,
            projectPath: options.projectPath,
            sourceMessageId: options.replyToId,
            userContent: options.userContent,
            replies: settledReplies
          });
        } catch (err) {
          console.error(`[Daemon] 群聊结论自动派活失败: ${String(err)}`);
        }
      }
    } finally {
      this.services.terminal.keepAwake.release();
    }
  }
}
