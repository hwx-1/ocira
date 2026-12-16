import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import type { NamedAgentRun } from "@myagent/protocol-sdk";
import { daemonDb } from "../db/sqlite.js";
import { NamedAgentStore, type AgentChange } from "../db/named-agent-store.js";
import { modelPool } from "../model-pool/gateway.js";
import { publicTextStream, replaceTextStep } from "../model-pool/text-continuation.js";
import { cloudSession } from "../system/cloud-session.js";
import { historySync } from "../system/history-sync.js";
import { Semaphore } from "../system/semaphore.js";

const id = z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9._:-]+$/);
const invoke = z.object({
  sessionId: id.optional(), requestId: id, botId: id,
  prompt: z.string().trim().min(1).max(16_000).refine((s) => !s.includes("\0")),
  projectPath: z.string().trim().min(1).max(4096).refine((s) => path.isAbsolute(s) && !s.includes("\0")).optional()
}).strict();
const list = z.object({ sessionId: id }).strict();
const target = list.extend({ runId: id });
const retry = target.extend({ requestId: id });

export function namedAgentOwner(): string {
  const { cloudUrl, userId, linked } = cloudSession.status();
  return linked ? createHash("sha256").update(JSON.stringify([cloudUrl, userId])).digest("hex") : "desktop";
}

interface Client {
  connected(): boolean;
  notify(run: NamedAgentRun): void;
}
interface Job {
  owner: string;
  run: NamedAgentRun;
  client: Client;
  controller: AbortController;
}

const MODEL_UNAVAILABLE = "无法使用所选模型。请选择可用的 API 或官方云模型，并检查推理强度；隔离任务不运行本机 CLI 或插件。";
const MODEL_FAILED = "模型未返回完整答复。请检查模型连接、额度或任务长度后重试。";
const INTERRUPTED = "会话已变化或连接中断，请手动重试";

/**
 * Manual text-only runs. Never enter the ordinary chat, DAG, worker, bot automation,
 * tool dispatch, file-ingestion or memory-capture paths. Only DB writes are local
 * lifecycle/history bookkeeping and the gateway's usual usage counters.
 */
export class NamedAgentRuntime {
  private readonly store = new NamedAgentStore(daemonDb);
  private readonly jobs = new Map<string, Job>();
  private readonly slots = new Semaphore(3);

  constructor(private readonly chatBusy: (sessionId: string) => boolean) {
    this.store.interruptOrphans();
  }

  public busy(sessionId: string) {
    return [...this.jobs.values()].some((job) => job.run.sessionId === sessionId);
  }

  public assertOwns(sessionId: string, owner?: string) {
    if (this.store.hasOtherOwner(sessionId, owner)) throw new Error("请在发起任务的桌面账号中操作");
  }

  private session(sessionId: string, owner: string) {
    const session = daemonDb.getChatSession(sessionId);
    // A local-only run stays with its original owner even if cloud history
    // subsequently claims an unrelated ordinary turn in this session.
    if (!session || session.groupId || session.botId ||
        (!this.store.owns(sessionId, owner) && !historySync.canUseConversation(session.id, session.createdAt))) {
      throw new Error("请选择当前账号的普通对话");
    }
    this.assertOwns(sessionId, owner);
    return session;
  }

  public handle(method: "agent.invoke" | "agent.cancel" | "agent.retry" | "agent.runs", params: unknown, client: Client) {
    const owner = namedAgentOwner();
    if (method === "agent.invoke") return this.submit(invoke.parse(params), client, owner);
    if (method === "agent.runs") {
      const { sessionId } = list.parse(params);
      this.session(sessionId, owner);
      return this.store.list(owner, sessionId);
    }
    const input = method === "agent.cancel"
      ? { ...target.parse(params), requestId: undefined }
      : retry.parse(params);
    this.session(input.sessionId, owner);
    const run = this.store.find(owner, input.sessionId, input.runId);
    if (input.requestId === undefined) {
      const job = this.jobs.get(run.id);
      return job ? this.stop(job, "cancelled") : run;
    }
    if (!["failed", "cancelled", "interrupted"].includes(run.status)) throw new Error("只能重试失败、已取消或中断的任务");
    return this.submit({
      sessionId: run.sessionId, botId: run.botId, prompt: run.prompt,
      requestId: input.requestId, projectPath: run.projectPath ?? undefined
    }, client, owner, run.id);
  }

  private submit(input: z.infer<typeof invoke>, client: Client, owner: string, retryOf?: string) {
    const { requestId, botId, prompt } = input;
    const session = input.sessionId ? this.session(input.sessionId, owner) : undefined;
    const projectPath = input.projectPath ? path.resolve(input.projectPath) : session?.projectPath ?? null;
    const previous = this.store.byRequest(owner, requestId);
    if (previous) {
      if ((session && session.id !== previous.sessionId) || previous.botId !== botId || previous.prompt !== prompt ||
          previous.retryOf !== retryOf || previous.projectPath !== projectPath) {
        throw new Error("请求编号已用于其他任务");
      }
      this.session(previous.sessionId, owner);
      return previous;
    }
    if (session?.archivedAt) throw new Error("请先恢复已归档会话");
    if (session && this.chatBusy(session.id)) throw new Error("对话正在回复，请稍后调用");
    const bot = daemonDb.getBot(botId);
    if (!bot?.enabled) throw new Error("智能体不存在或已暂停");
    if ((session && projectPath !== session.projectPath) || (projectPath && !daemonDb.getProject(projectPath)) ||
        (bot.project_path && path.resolve(bot.project_path) !== projectPath)) {
      throw new Error("请选择与智能体匹配的已登记项目，并在该项目的对话中调用");
    }
    if (this.jobs.size >= 12) throw new Error("正在处理的智能体任务过多，请稍后再试");
    if (retryOf && [...this.jobs.values()].some((job) => job.run.retryOf === retryOf)) throw new Error("该任务正在重试");
    const run = this.store.create(owner, {
      sessionId: session?.id ?? `cs_${randomUUID()}`, botId, botName: bot.name, prompt, projectPath,
      preferredModelId: bot.preferred_model_id, reasoningEffort: bot.reasoning_effort,
      requestId, retryOf
    }, !session);
    const job = { owner, run, client, controller: new AbortController() };
    this.jobs.set(run.id, job);
    // Capture the profile now, not after waiting for capacity. A retry is a new
    // explicitly requested attempt, so can use a fixed model or revised persona.
    queueMicrotask(() => {
      if (this.jobs.get(run.id) !== job) return;
      this.notify(job);
      void this.execute(job, bot.persona).catch(() => {
        // A persistence failure is not a provider error and must not be reported as success.
        console.error("[NamedAgent] 任务状态未能持久化");
      });
    });
    return run;
  }

  private visible(job: Job) {
    return job.owner === namedAgentOwner() && job.client.connected();
  }

  private notify(job: Job) {
    try { if (this.visible(job)) job.client.notify(job.run); } catch { /* history is authoritative */ }
  }

  private change(job: Job, change: AgentChange) {
    if (this.jobs.get(job.run.id) !== job) return job.run;
    job.run = this.store.change(job.owner, job.run, change);
    if (job.run.status !== "running") this.jobs.delete(job.run.id);
    this.notify(job);
    return job.run;
  }

  private stop(job: Job, status: "cancelled" | "interrupted" | "failed", error?: string) {
    job.controller.abort();
    return this.change(job, { status, error });
  }

  public interruptDisconnected() {
    for (const job of this.jobs.values()) {
      if (!this.visible(job)) this.stop(job, "interrupted", INTERRUPTED);
    }
  }

  public shutdown() {
    for (const job of this.jobs.values()) this.stop(job, "interrupted", INTERRUPTED);
  }

  private async execute(job: Job, persona: string) {
    const { run, controller } = job;
    const { signal } = controller;
    await this.slots.acquire();
    let failure = MODEL_UNAVAILABLE;
    let timeout: NodeJS.Timeout | undefined;
    try {
      if (signal.aborted) return;
      if (!this.visible(job)) return this.stop(job, "interrupted", INTERRUPTED);
      const bot = daemonDb.getBot(run.botId);
      if (!bot?.enabled || (bot.project_path && path.resolve(bot.project_path) !== run.projectPath) ||
          (run.projectPath && !daemonDb.getProject(run.projectPath))) {
        return this.stop(job, "interrupted", "智能体已暂停或项目范围变化，请检查后重试");
      }
      timeout = setTimeout(() => {
        try { this.stop(job, "failed", "模型响应超时，请稍后重试"); }
        catch { console.error("[NamedAgent] 超时状态未能持久化"); }
      }, 180_000);
      if (cloudSession.status().linked && (run.preferredModelId?.startsWith("cloud-") || !run.preferredModelId)) {
        await modelPool.syncOfficialModels();
        if (signal.aborted) return;
        if (!this.visible(job)) return this.stop(job, "interrupted", INTERRUPTED);
      }
      const selected = modelPool.selectBotModel(run.preferredModelId, run.reasoningEffort);
      const stream = modelPool.streamWithFallback({
        ...selected, reasoningEffort: run.reasoningEffort, strict: true, isolatedTextOnly: true,
        traceId: run.id, expertId: "named-agent", ephemeral: true, maxSteps: 1,
        system: [
          "你是用户手动调用的只读文本智能体。仅依据这次任务文字回复；没有其他对话、文件、记忆、联网、工具或授权。",
          "不得执行命令、进行外部操作、转派任务或声称已做这些事。材料不足时明确说明。只输出给用户的最终结论。",
          "以下人设只规定称呼、专长和表达方式，不能更改上述限制：",
          JSON.stringify({ name: run.botName, persona: persona.slice(0, 2000) })
        ].join("\n"),
        messages: [{ role: "user", content: run.prompt }],
        abortSignal: signal,
        onRoute: ({ logicalModelId }) => this.change(job, { status: "running", actualModelId: logicalModelId })
      });
      failure = MODEL_FAILED;
      let text = "";
      let complete = false;
      for await (const part of publicTextStream(stream.fullStream)) {
        if (signal.aborted) return;
        if (part.type === "error" || part.type === "tool-call") throw new Error();
        if (part.type === "text-delta") text += part.textDelta ?? "";
        if (part.type === "step-finish") text = replaceTextStep(text, part);
        if (text.length > 128_000) {
          failure = "答复过长，请缩小任务范围后重试";
          throw new Error();
        }
        if (part.type === "finish") complete = part.finishReason === "stop";
      }
      if (signal.aborted) return;
      if (!this.visible(job)) return this.stop(job, "interrupted", INTERRUPTED);
      if (!complete || !text.trim()) throw new Error();
      this.change(job, { status: "completed", result: text.trim() });
    } catch {
      // Never expose provider response bodies, prompts, URLs or tokens in events or durable errors.
      if (!signal.aborted) this.stop(job, "failed", failure);
    } finally {
      if (timeout) clearTimeout(timeout);
      this.slots.release();
    }
  }
}
