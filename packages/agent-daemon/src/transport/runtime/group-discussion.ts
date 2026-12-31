import { prepareGroupModels } from "./group-model.js";
import { randomUUID } from "node:crypto";
import type { CoreMessage } from "ai";
import { DEFAULT_GENERAL_EXPERT_ID, extractGroupPlanOptions, stripGroupDispatchBlocks } from "@myagent/protocol-sdk";
import type { GroupMessageRow } from "../../db/groups/messages.js";
import { daemonDb, type BotRow } from "../../db/sqlite.js";
import { modelPool } from "../../model-pool/gateway.js";
import { timing, TurnTiming } from "../../context/turn-timing.js";
import type { GroupDiscussionReply } from "../../system/group-auto-dispatch.js";
import { formatGeneratedAssetsNotice, ingestGeneratedAssets } from "../../system/generated-assets.js";
import { GroupReplyDraft, publicReviewText, publicDiscussionError, boundedReply, watchGroupReply } from "./group-reply-draft.js";
import { continueTextStream } from "../../model-pool/text-continuation.js";
import { engineSettings } from "../../system/settings.js";
import { snapshotGroupTurn, buildGroupReply } from "../context/group-context.js";
import type { ChatMcpTurn } from "./chat-mcp.js";
import { chatBrowser } from "./chat-browser.js";
import { publicGroupSource } from "../../system/group-handoff.js";
import type { DaemonRuntime } from "./daemon-runtime.js";

function signalSuperseded(options: { groupId: string; threadId?: string; replyToId: number }) {
  return daemonDb.hasNewerGroupInstruction(options.groupId, options.replyToId, options.threadId);
}

export class GroupDiscussion {
  constructor(private readonly services: Pick<DaemonRuntime, "connections" | "plugins" | "autoDispatch" | "events" | "terminal" | "chatMcp" | "chatComputer">) {}

  private readonly active = new Map<string, { groupId: string; threadId: string; replay: (notify: (event: unknown) => void) => void }>();
  get busy() { return this.active.size > 0; }

  /** Send on the ordered event channel. A late history RPC response must never
   * overwrite a newer delta, and other clients must not receive this replay. */
  replayActive(groupId: string, notify: (event: unknown) => void, threadId?: string) {
    for (const item of this.active.values()) {
      if (item.groupId === groupId && (!threadId || item.threadId === threadId)) item.replay(notify);
    }
  }

  /**
   * 群聊轻量讨论模式：目标 Bot 使用同一份既有上下文并发发言。
   * 不创建 worktree / worker，适合方案评审、分工讨论、头脑风暴与追问。
   */
  async runGroupChatDiscussion(options: {
    groupId: string;
    threadId?: string;
    projectPath: string;
    targets: BotRow[];
    userContent: string;
    replyQuote?: string;
    replyToId: number;
    skillsPrompt?: string;
    direction?: string;
    discussionOnly?: boolean;
    /** One bounded recheck, with no new worker, tools, or chat turn. */
    reviewFeedback?: (response: string) => string | undefined;
    /** Reviews commit together with the plan transition. The normal chat writer must not publish them independently. */
    commitReview?: (draft: { botId: string; content: string; meta: Record<string, unknown> }) => GroupMessageRow;
    executionOwner?: string;
    desktopOwner?: string;
    signal?: AbortSignal;
    deadlineMs?: number;
  }) {
    this.services.terminal.keepAwake.acquire();
    try {
      const threadId = daemonDb.resolveGroupThreadId(options.groupId, options.threadId);
      const scopedOptions = { ...options, threadId };
      const snapshot = snapshotGroupTurn(scopedOptions);
      // 本轮讨论成功落库的回复：全部目标结算后据此判断「对话 → 自动派活」。
      const settledReplies: GroupDiscussionReply[] = [];
      const panel = {};
      // Synthetic review, correction and summary turns must never inherit browser access.
      const browserSource = options.desktopOwner && !options.discussionOnly && !options.commitReview
        ? publicGroupSource(options.groupId, options.replyToId, threadId) : undefined;
      // 并发唤醒所有目标 Bot，实时流式推送思考过程与正文，避免排队阻塞
      await Promise.all(
        options.targets.map((bot) => new TurnTiming().run(async () => {
          if (!daemonDb.getGroup(options.groupId)) return;
          const freshBot = daemonDb.getBot(bot.id);
          if (!freshBot || !freshBot.enabled) return;

          const streamId = `grpstream_${randomUUID()}`;
          const trace = timing()!;
          let thinkingStartedAt: number | null = null;
          let thinkingDurationMs: number | undefined;

          this.services.events.emit({ type: "group.member_status", groupId: options.groupId, threadId, botId: freshBot.id, taskId: null, status: "running" });
          const stream = { type: "group.chat_stream", groupId: options.groupId, threadId, botId: freshBot.id,
            streamId, replyToId: options.replyToId };
          this.services.events.emit({ ...stream, phase: "start" });

          const startedAt = Date.now();
          let retries = 0;
          let didCompact = false;
          let routedModelId = "";
          let routedEndpointId = "";
          let lastStage: { phase: string; attempt?: number; retryAt?: number } | undefined;
          const stage = (phase: "compacting" | "ready" | "retry" | "thinking", details: { attempt?: number; waitMs?: number; active?: boolean } = {}) => {
            if (phase === "retry") retries++;
            if (phase === "compacting") didCompact = true;
            lastStage = { phase, attempt: details.attempt, retryAt: details.waitMs ? Date.now() + details.waitMs : undefined };
            this.services.events.emit({ ...stream, modelId: routedModelId || undefined, phase, ...details });
          };
          const draft = new GroupReplyDraft(frame => {
            if (frame.delta?.trim()) trace.mark("firstTextMs");
            lastStage = undefined;
            this.services.events.emit({ ...stream, modelId: routedModelId || undefined, ...frame });
          }, options.commitReview ? publicReviewText : undefined);
          this.active.set(streamId, {
            groupId: options.groupId,
            threadId,
            replay(notify) {
              const meta = { ...stream, modelId: routedModelId || undefined };
              notify({ ...meta, phase: "delta", ...draft.snapshot() });
              if (lastStage) notify({ ...meta, phase: lastStage.phase, attempt: lastStage.attempt,
                waitMs: lastStage.retryAt ? Math.max(0, lastStage.retryAt - Date.now()) : undefined });
            }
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
          let mcp: ChatMcpTurn | undefined;
          let computer: ReturnType<DaemonRuntime["chatComputer"]["open"]>;
          const idle = watchGroupReply(options.deadlineMs);
          const signal = options.signal ? AbortSignal.any([options.signal, idle.signal]) : idle.signal;
          try {
            signal.throwIfAborted();
            if (options.desktopOwner) await prepareGroupModels([freshBot], signal);
            const { system, contextSources, messages, saveAssets, groupHandoff } = buildGroupReply(scopedOptions, freshBot, snapshot);
            const selected = modelPool.selectBotModel(freshBot.preferred_model_id, freshBot.reasoning_effort);
            await this.services.plugins.pluginRuntimeReady;
            const supportsTools = modelPool.supportsChatTools(selected);
            const browser = browserSource?.sender !== "user" ? undefined : chatBrowser(this.services.connections, {
              owner: options.desktopOwner, groupId: options.groupId, threadId, projectPath: options.projectPath,
              botId: freshBot.id, request: browserSource.content, signal, supportsTools, panel, progress: () => idle.progress(false)
            });
            if (!options.discussionOnly && !options.commitReview) mcp = this.services.chatMcp.open({
              id: streamId, owner: options.desktopOwner, groupId: options.groupId, signal,
              projectPath: options.projectPath, botId: freshBot.id, system, request: options.userContent,
              supportsTools, progress: () => idle.progress(false)
            });
            if (!options.discussionOnly && !options.commitReview) computer = this.services.chatComputer.open({
              chatId: streamId, owner: options.desktopOwner, groupId: options.groupId, projectPath: options.projectPath,
              signal, botId: freshBot.id, expertId: freshBot.expert_id ?? undefined, request: options.userContent,
              supportsTools, modelSelection: selected
            });
            const tools = { ...computer?.tools, ...mcp?.tools, ...browser?.tools };
            const instructions = [system, mcp?.rule, computer?.rule, browser?.rule].filter(Boolean).join("\n\n");
            trace.mark("preparedMs");
            const startStream = (continuationMessages: CoreMessage[]) => modelPool.streamWithFallback({
              traceId: `grpchat_${randomUUID().slice(0, 8)}`,
              abortSignal: signal,
              onBufferedReplay: () => idle.progress(false),
              contextOwner: ["group", `${options.groupId}:${threadId}`, freshBot.id],
              groupHandoff,
              expertId: freshBot.expert_id ?? DEFAULT_GENERAL_EXPERT_ID,
              tier: freshBot.preferred_model_id ? undefined : "fast",
              ...selected,
              ...(routedEndpointId ? { endpointId: routedEndpointId, logicalModelId: routedModelId, preferredModelId: routedModelId, source: undefined, actualModelName: undefined, strict: true } : {}),
              system: instructions, contextSources, tools: Object.keys(tools).length ? tools : undefined,
              maxSteps: computer?.tools ? 24 : mcp?.tools || browser?.tools ? 12 : undefined,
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
            const readAnswer = async (input: CoreMessage[]) => {
              for await (const part of boundedReply(continueTextStream(input, startStream, signal), signal)) {
                signal.throwIfAborted();
                if (part.type === "text-delta" && typeof part.textDelta === "string") {
                  if (part.textDelta.trim()) {
                    idle.progress(true);
                    finishThinking();
                  }
                  draft.append(part.textDelta);
                } else if (part.type === "step-finish" && typeof part.replacement === "string") {
                  draft.correct(part.replacement, part.removeChars ?? 0);
                } else if (part.type === "reasoning" && "textDelta" in part && typeof part.textDelta === "string" && part.textDelta) {
                  idle.progress(false);
                  emitThinking(part.textDelta);
                } else if (part.type === "error") {
                  throw part.error instanceof Error ? part.error : new Error(String(part.error));
                }
              }

              // continueTextStream can return normally on cancellation.
              signal.throwIfAborted();
              return finishDraft();
            };
            let answer = await readAnswer(messages);
            // Keep the original grant, cancellation, model route and deadline.
            // Only the final answer can enter the review transaction. Untrusted
            // text from an invalid answer is never copied into the retry prompt.
            const feedback = options.commitReview && options.reviewFeedback?.(answer.body);
            if (feedback) {
              signal.throwIfAborted();
              draft.reset();
              stage("retry", { attempt: 1, waitMs: 0 });
              answer = await readAnswer([...messages.slice(0, -1), {
                role: "user", content: snapshot.userPrompt + "\n\n" + feedback
              }]);
            }
            const { body: finalText, progress } = answer;
            if (!finalText && !options.commitReview) throw new Error("模型没有返回回复内容，请重试或切换模型。");
            const ingested = options.commitReview ? { text: finalText, assets: [] } : ingestGeneratedAssets({
              text: finalText, projectPath: options.projectPath, sandbox: saveAssets && !options.discussionOnly ? engineSettings.get().sandbox : undefined
            });
            const rawContent = ingested.assets.length > 0 ? ingested.text : finalText;
            const planOptions = options.discussionOnly || options.commitReview ? undefined : extractGroupPlanOptions(rawContent);
            if (ingested.assets.length > 0) {
              draft.append("\n\n" + formatGeneratedAssetsNotice(ingested.assets));
              draft.finish();
            }
            const meta = { mode: "chat", modelId: routedModelId || undefined, replyToId: options.replyToId,
              ...(planOptions ? { planOptions } : {}), ...progress };
            const msg = options.commitReview
              ? options.commitReview({ botId: freshBot.id, content: rawContent, meta })
              : daemonDb.appendGroupMessage({
                groupId: options.groupId, threadId, sender: "bot", botId: freshBot.id, kind: "text", taskId: null, meta,
                content: options.direction && /^```(?:group-)?dispatch\s*\n[\s\S]*```$/i.test(rawContent.trim())
                  ? "已提交分工，等待系统校验。" : stripGroupDispatchBlocks(rawContent)
              });
            this.services.events.emit({
              ...stream,
              phase: "done",
              modelId: routedModelId || undefined,
              message: msg
            });
            this.services.events.emit({ type: "group.message", groupId: options.groupId, threadId, message: msg });
            this.services.events.emit({ type: "group.member_status", groupId: options.groupId, threadId, botId: freshBot.id, taskId: null, status: "completed" });
            this.services.events.publishTiming("group", trace, "done");
            settledReplies.push({ messageId: msg.id, botId: freshBot.id, botName: freshBot.name, content: rawContent });
          } catch (err) {
            const { body: partialText, progress } = finishDraft();
            const replyText = options.commitReview ? publicReviewText(partialText).trim() : partialText;
            if (!daemonDb.getGroup(options.groupId) || !daemonDb.getGroupThread(options.groupId, threadId)) return;
            if (options.commitReview && options.signal?.aborted) {
              // A control or new instruction superseded this review. Retire its draft
              // without displaying an outdated verdict or treating cancellation as failure.
              this.services.events.emit({ ...stream, phase: "done" });
              this.services.events.emit({ type: "group.member_status", groupId: options.groupId, threadId,
                botId: freshBot.id, taskId: null, status: "idle" });
              return;
            }
            const cause = signal.aborted ? signal.reason : err;
            const errMsg = publicDiscussionError(cause instanceof Error ? cause.message : String(cause));
            if (replyText) {
              const partial = daemonDb.appendGroupMessage({
                groupId: options.groupId, threadId, sender: "bot", botId: freshBot.id, kind: "text",
                content: `${stripGroupDispatchBlocks(replyText)}\n\n（回复中断，内容未完成）`, taskId: null,
                meta: { mode: "chat", modelId: routedModelId || undefined, replyToId: options.replyToId, incomplete: true, ...progress }
              });
              this.services.events.emit({ type: "group.message", groupId: options.groupId, threadId, message: partial });
            }
            const sysMsg = daemonDb.appendGroupMessage({
              groupId: options.groupId,
              threadId,
              sender: "system",
              botId: freshBot.id,
              kind: "text",
              content: `${freshBot.name} 回复失败：${errMsg}`,
              taskId: null,
              meta: { error: errMsg, mode: "chat", replyToId: options.replyToId, ...progress }
            });
            this.services.events.emit({ ...stream, phase: "error", error: errMsg, message: sysMsg });
            this.services.events.emit({ type: "group.message", groupId: options.groupId, threadId, message: sysMsg });
            this.services.events.emit({ type: "group.member_status", groupId: options.groupId, threadId, botId: freshBot.id, taskId: null, status: "failed" });
            this.services.events.publishTiming("group", trace, "error");
          } finally {
            mcp?.close?.();
            this.active.delete(streamId);
            idle.dispose();
          }
        }))
      );
      // 讨论回合全部结算后再判定一次自动派活：失败或中断的回复不会进入 settledReplies（不产生半成品派发）。
      if (!options.discussionOnly && !options.direction && settledReplies.length > 0 && !signalSuperseded(scopedOptions)) {
        try {
          await this.services.autoDispatch.maybeAutoDispatchFromDiscussion({
            groupId: options.groupId,
            threadId,
            projectPath: options.projectPath,
            sourceMessageId: options.replyToId,
            userContent: options.userContent,
            desktopOwner: options.executionOwner,
            replies: settledReplies
          });
        } catch (err) {
          console.error(`[Daemon] 群聊结论自动派活失败: ${String(err)}`);
        }
      }
      return settledReplies;
    } finally {
      this.services.terminal.keepAwake.release();
    }
  }
}
