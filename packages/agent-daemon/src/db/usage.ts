import type Database from "better-sqlite3";

export interface UsageLogInput {
  traceId: string;
  expertId: string;
  logicalModelId: string;
  endpointId: string;
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  latencyMs: number;
  isSuccess: boolean;
}

/** 用量来源（用量分析「按入口」）：由 traceId 前缀推断，避免在每个调用点手写 */
export function usageSourceOf(traceId: string): "task" | "chat" | "git" | "vision" | "memory" | "other" {
  if (traceId.startsWith("task_")) return "task";
  if (traceId.startsWith("chat_")) return "chat";
  if (traceId.startsWith("git-")) return "git";
  if (traceId.startsWith("vision_")) return "vision";
  if (traceId.startsWith("memory-")) return "memory";
  return "other";
}

export function createUsageRepository(db: Database.Database) {
  function getUsageStats() {
    const totalRow = db
      .prepare(
        "SELECT COUNT(*) as calls, COALESCE(SUM(input_tokens), 0) as inTok, COALESCE(SUM(output_tokens), 0) as outTok FROM usage_logs"
      )
      .get() as { calls: number; inTok: number; outTok: number };

    const perEndpoint = db
      .prepare(
        "SELECT endpoint_id as endpointId, COUNT(*) as calls, COALESCE(AVG(latency_ms), 0) as avgLatency FROM usage_logs GROUP BY endpoint_id"
      )
      .all() as { endpointId: string; calls: number; avgLatency: number }[];

    return {
      totalCalls: totalRow?.calls ?? 0,
      totalInputTokens: totalRow?.inTok ?? 0,
      totalOutputTokens: totalRow?.outTok ?? 0,
      perEndpoint: new Map(perEndpoint.map((r) => [r.endpointId, r]))
    };
  }

  function recordUsage(log: UsageLogInput) {
    const stmt = db.prepare(`
      INSERT INTO usage_logs (
        trace_id, expert_id, logical_model_id, endpoint_id,
        input_tokens, cached_input_tokens, output_tokens, latency_ms, is_success, created_at, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // 部分 OpenAI 兼容网关不回传 usage，SDK 会算出 NaN；better-sqlite3 把非有限数绑成 NULL 触发 NOT NULL 报错
    const tokens = (v: number | undefined) => (Number.isFinite(v) ? Math.max(0, Math.trunc(v as number)) : 0);
    stmt.run(
      log.traceId,
      log.expertId,
      log.logicalModelId,
      log.endpointId,
      tokens(log.inputTokens),
      tokens(log.cachedInputTokens),
      tokens(log.outputTokens),
      tokens(log.latencyMs),
      log.isSuccess ? 1 : 0,
      Date.now(),
      usageSourceOf(log.traceId)
    );
  }

  /** 记录一次工具调用（用量分析「工具活动」） */
  function recordToolCall(taskId: string, toolName: string) {
    db.prepare(`INSERT INTO tool_calls (task_id, tool_name, created_at, attempt_id)
      VALUES (?, ?, ?, (SELECT id FROM task_attempts WHERE task_id=? AND status='running'))`)
      .run(taskId, toolName, Date.now(), taskId);
  }

  return { getUsageStats, recordUsage, recordToolCall };
}
