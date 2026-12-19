import {
  CloudFallbackTaskInputSchema,
  type CloudFallbackTaskResult
} from "@myagent/protocol-sdk";
import { CloudApiError } from "../auth/service.js";
import { randomId } from "../auth/tokens.js";
import type { BillingService } from "../billing/service.js";
import type { RelayDb } from "../db/index.js";
import { availableChannels, loadUpstreams, type UpstreamModel } from "../ai/upstreams.js";

/**
 * 云端自主回退任务执行器（解除桌面宿主在线依赖）：
 * 当用户本机桌面引擎关机/休眠/离线且无在线宿主时，移动端与 Web 可直接发起云端任务
 * 或在已有云端任务上继续追问；结果按与桌面同步完全一致的 `cloud_tasks` /
 * `cloud_task_rounds` / `cloud_task_events` 结构持久化（device_id = "cloud-runner"），
 * 客户端无需特殊兼容即可直接查阅、继续追问并在三端统一展示。
 */

export const CLOUD_RUNNER_DEVICE_ID = "cloud-runner";

export type CloudTaskCompletionFn = (input: {
  userId: string;
  model: string;
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
}) => Promise<{ content: string; model: string; promptTokens?: number; completionTokens?: number }>;

async function defaultInvokeUpstream(
  upstreams: UpstreamModel[],
  input: {
    model: string;
    messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  }
): Promise<{ content: string; model: string; promptTokens?: number; completionTokens?: number }> {
  const candidate =
    upstreams.find((m) => m.enabled && m.id === input.model) ??
    upstreams.find((m) => m.enabled && availableChannels(m).length > 0);
  if (!candidate) {
    throw new CloudApiError(-32603, 503, "云端执行器暂未配置可用官方模型渠道");
  }
  const channels = availableChannels(candidate);
  const channel = channels[0];
  if (!channel) {
    throw new CloudApiError(-32603, 503, `模型 ${candidate.id} 当前无空闲上游渠道，请稍后重试`);
  }

  const endpoint = `${channel.baseUrl.replace(/\/$/, "")}/chat/completions`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${channel.apiKey}`
    },
    body: JSON.stringify({
      model: channel.upstreamModel,
      messages: input.messages,
      stream: false
    }),
    signal: AbortSignal.timeout(120_000)
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new CloudApiError(-32603, 502, `云端模型调用失败（HTTP ${res.status}）${text ? `: ${text.slice(0, 200)}` : ""}`);
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const rawContent = data.choices?.[0]?.message?.content;
  const content =
    typeof rawContent === "string"
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent.map((p) => p?.text ?? "").join("")
        : "";
  return {
    content: content.trim() || "（云端模型未返回文本内容）",
    model: candidate.id,
    promptTokens: data.usage?.prompt_tokens,
    completionTokens: data.usage?.completion_tokens
  };
}

export class CloudFallbackExecutor {
  private upstreams: UpstreamModel[];

  constructor(
    private db: RelayDb,
    private billing: BillingService,
    private completionFn?: CloudTaskCompletionFn
  ) {
    this.upstreams = loadUpstreams();
  }

  private async ensureCloudDevice(userId: string, now: number) {
    await this.db.query(
      `INSERT INTO cloud_devices (user_id, installation_id, device_name, platform, app_version, last_seen_at, created_at)
       VALUES ($1, $2, 'Ocira Cloud Runner', 'cloud', 'cloud-fallback-v1', $3, $3)
       ON CONFLICT (user_id, installation_id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at`,
      [userId, CLOUD_RUNNER_DEVICE_ID, now]
    );
  }

  private async nextSeq(userId: string, taskId: string): Promise<number> {
    const rows = await this.db.query<{ max_seq: string | number | null }>(
      `SELECT MAX(seq) AS max_seq FROM cloud_task_events
       WHERE user_id = $1 AND device_id = $2 AND task_id = $3`,
      [userId, CLOUD_RUNNER_DEVICE_ID, taskId]
    );
    return Number(rows[0]?.max_seq ?? 0) + 1;
  }

  private async appendEvent(userId: string, taskId: string, event: Record<string, unknown>, now = Date.now()) {
    const seq = await this.nextSeq(userId, taskId);
    await this.db.query(
      `INSERT INTO cloud_task_events (user_id, device_id, task_id, seq, event_json, local_created_at, synced_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6)`,
      [userId, CLOUD_RUNNER_DEVICE_ID, taskId, seq, JSON.stringify({ ...event, seq }), now]
    );
    return seq;
  }

  private async loadPriorMessages(userId: string, taskId: string): Promise<Array<{ role: "user" | "assistant"; content: string }>> {
    const events = await this.db.query<{ event_json: string }>(
      `SELECT event_json FROM cloud_task_events
       WHERE user_id = $1 AND device_id = $2 AND task_id = $3
       ORDER BY seq ASC LIMIT 100`,
      [userId, CLOUD_RUNNER_DEVICE_ID, taskId]
    );
    const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (const row of events) {
      try {
        const parsed = JSON.parse(row.event_json) as { type?: string; prompt?: string; content?: string };
        if (parsed.type === "task.follow_up" && typeof parsed.prompt === "string") {
          messages.push({ role: "user", content: parsed.prompt });
        } else if (parsed.type === "task.final_answer" && typeof parsed.content === "string") {
          messages.push({ role: "assistant", content: parsed.content });
        }
      } catch {
        // ignore malformed event
      }
    }
    return messages;
  }

  /**
   * 直接在云端执行独立任务或继续追问云端任务，全流程落入 cloud_tasks / cloud_task_events。
   */
  public async runTask(userId: string, rawInput: unknown): Promise<CloudFallbackTaskResult> {
    const input = CloudFallbackTaskInputSchema.parse(rawInput);
    const now = Date.now();
    await this.ensureCloudDevice(userId, now);

    let taskId = input.taskId?.trim() || "";
    let round = 1;
    let createdAt = now;
    const historyMessages: Array<{ role: "user" | "assistant"; content: string }> = [];

    if (taskId) {
      const existing = await this.db.query<{ round: number; prompt: string; local_created_at: number }>(
        `SELECT round, prompt, local_created_at FROM cloud_tasks
         WHERE user_id = $1 AND device_id = $2 AND task_id = $3 AND deleted_at IS NULL`,
        [userId, CLOUD_RUNNER_DEVICE_ID, taskId]
      );
      if (!existing[0]) {
        throw new CloudApiError(-32602, 404, "指定的云端任务不存在");
      }
      round = Number(existing[0].round) + 1;
      createdAt = Number(existing[0].local_created_at);
      historyMessages.push({ role: "user", content: existing[0].prompt });
      historyMessages.push(...(await this.loadPriorMessages(userId, taskId)));
      await this.db.query(
        `UPDATE cloud_tasks
         SET status = 'running', round = $1, local_updated_at = $2, last_conversation_at = $2, synced_at = $2
         WHERE user_id = $3 AND device_id = $4 AND task_id = $5`,
        [round, now, userId, CLOUD_RUNNER_DEVICE_ID, taskId]
      );
      await this.appendEvent(userId, taskId, { type: "task.follow_up", taskId, round, prompt: input.prompt }, now);
    } else {
      taskId = randomId("ctask");
      const title = input.title?.trim() || input.prompt.slice(0, 80);
      await this.db.query(
        `INSERT INTO cloud_tasks
           (user_id, device_id, task_id, prompt, title, workspace_path, workspace_name, status, isolation,
            round, priority, claim_mode, local_created_at, local_updated_at, last_conversation_at, synced_at)
         VALUES ($1, $2, $3, $4, $5, 'cloud://ephemeral', 'Cloud Runner', 'running', 'local',
                 1, 0, 'auto', $6, $6, $6, $6)`,
        [userId, CLOUD_RUNNER_DEVICE_ID, taskId, input.prompt, title, now]
      );
    }

    await this.db.query(
      `INSERT INTO cloud_task_rounds (user_id, device_id, task_id, round, execution, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id, device_id, task_id, round) DO UPDATE SET execution = EXCLUDED.execution`,
      [
        userId,
        CLOUD_RUNNER_DEVICE_ID,
        taskId,
        round,
        JSON.stringify({ prompt: input.prompt, mode: input.mode, runner: CLOUD_RUNNER_DEVICE_ID }),
        now
      ]
    );
    await this.appendEvent(userId, taskId, { type: "task.started", taskId, round, runner: "cloud" }, now);

    const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
      {
        role: "system",
        content:
          input.systemPrompt?.trim() ||
          "你是 Ocira 云端回退执行代理。用户当前桌面开发机离线，请结论先行、简洁直给地完成分析、方案设计、代码编写或评审建议，篇幅匹配问题复杂度，省略客套与空小节。"
      },
      ...historyMessages,
      { role: "user", content: input.prompt }
    ];

    try {
      const requestedModel = input.model?.trim() || this.upstreams.find((m) => m.enabled)?.id || "default";
      const modelMeta = this.upstreams.find((m) => m.id === requestedModel);
      if (!this.completionFn && modelMeta) {
        await this.billing.assertCanUse(userId, modelMeta.inputPer1k === 0 && modelMeta.outputPer1k === 0);
      }
      const startMs = Date.now();
      const completion = this.completionFn
        ? await this.completionFn({ userId, model: requestedModel, messages })
        : await defaultInvokeUpstream(this.upstreams, { model: requestedModel, messages });

      const finishedAt = Date.now();
      await this.appendEvent(
        userId,
        taskId,
        {
          type: "task.final_answer",
          taskId,
          round,
          status: "completed",
          content: completion.content,
          model: completion.model
        },
        finishedAt
      );
      await this.appendEvent(
        userId,
        taskId,
        { type: "task.finished", taskId, round, status: "completed" },
        finishedAt
      );
      await this.db.query(
        `UPDATE cloud_tasks
         SET status = 'completed', local_updated_at = $1, last_conversation_at = $1, synced_at = $1
         WHERE user_id = $2 AND device_id = $3 AND task_id = $4`,
        [finishedAt, userId, CLOUD_RUNNER_DEVICE_ID, taskId]
      );

      // 如果有计费服务且上游返回了真实 token 消耗，记录用量（忽略计费记录异常避免丢答案）
      if (!this.completionFn && (completion.promptTokens || completion.completionTokens)) {
        const billedModel = this.upstreams.find((m) => m.id === completion.model) ?? modelMeta;
        if (billedModel) {
          const inputTokens = completion.promptTokens ?? 0;
          const outputTokens = completion.completionTokens ?? 0;
          const credits = Math.ceil(
            (inputTokens / 1000) * billedModel.inputPer1k + (outputTokens / 1000) * billedModel.outputPer1k
          );
          void this.billing
            .settleUsage({
              id: randomId("use"),
              userId,
              modelId: billedModel.id,
              upstreamModel: billedModel.channels[0]?.upstreamModel ?? billedModel.id,
              inputTokens,
              outputTokens,
              credits,
              latencyMs: Math.max(1, finishedAt - startMs),
              status: "ok"
            })
            .catch(() => undefined);
        }
      }

      return {
        taskId,
        deviceId: CLOUD_RUNNER_DEVICE_ID,
        round,
        status: "completed",
        answer: completion.content,
        model: completion.model,
        createdAt,
        updatedAt: finishedAt
      };
    } catch (err) {
      const failedAt = Date.now();
      const message = err instanceof Error ? err.message : String(err);
      await this.appendEvent(
        userId,
        taskId,
        { type: "task.finished", taskId, round, status: "failed", error: message },
        failedAt
      );
      await this.db.query(
        `UPDATE cloud_tasks
         SET status = 'failed', local_updated_at = $1, synced_at = $1
         WHERE user_id = $2 AND device_id = $3 AND task_id = $4`,
        [failedAt, userId, CLOUD_RUNNER_DEVICE_ID, taskId]
      );
      if (err instanceof CloudApiError) throw err;
      throw new CloudApiError(-32603, 502, `云端任务执行失败: ${message}`);
    }
  }
}
