import type { UsageStats, UsageStatsDaily, UsageStatsSlice } from "@myagent/protocol-sdk";
import { daemonDb } from "../db/sqlite.js";

/**
 * 设置页「简介 / 用量分析」的数据源：按日热力图、连续使用天数、按模型 / 按入口 / 按工具拆分。
 * 全部基于本机 usage_logs 与 tool_calls 真实聚合；云侧计费仍以 relay 为准。
 */

const DAY_MS = 86_400_000;

/** 本地时区的 YYYY-MM-DD（与 SQLite 的 localtime 一致，避免跨时区错位） */
function localDate(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 连续使用天数：从今天（或最近活跃日）往前数，连续有消耗记录的天数 */
function streakOf(dates: Set<string>): number {
  if (dates.size === 0) return 0;
  const cursor = new Date();
  const key = (d: Date) => localDate(d.getTime());
  // 今天还没产生消耗时，从昨天开始数（否则凌晨打开会显示 0）
  if (!dates.has(key(cursor))) {
    cursor.setTime(cursor.getTime() - DAY_MS);
    if (!dates.has(key(cursor))) return 0;
  }
  let streak = 0;
  while (dates.has(key(cursor))) {
    streak++;
    cursor.setTime(cursor.getTime() - DAY_MS);
  }
  return streak;
}

export function buildUsageStats(days = 30, taskId?: string): UsageStats {
  const since = Date.now() - Math.max(1, days) * DAY_MS;
  const db = daemonDb.db;
  const where = taskId ? "WHERE created_at >= ? AND trace_id = ?" : "WHERE created_at >= ?";
  const args: unknown[] = taskId ? [since, taskId] : [since];

  const totals = db
    .prepare(
      `SELECT COUNT(*) AS requests, COALESCE(SUM(input_tokens), 0) AS inputTokens,
              COALESCE(SUM(output_tokens), 0) AS outputTokens,
              COALESCE(SUM(cached_input_tokens), 0) AS cachedInputTokens,
              COALESCE(SUM(is_success), 0) AS ok
       FROM usage_logs ${where}`
    )
    .get(...args) as { requests: number; inputTokens: number; outputTokens: number; cachedInputTokens: number; ok: number };

  const dailyRows = db
    .prepare(
      `SELECT date(created_at / 1000, 'unixepoch', 'localtime') AS day,
              COUNT(*) AS requests, COALESCE(SUM(input_tokens), 0) AS inputTokens,
              COALESCE(SUM(output_tokens), 0) AS outputTokens
       FROM usage_logs ${where} GROUP BY day ORDER BY day ASC`
    )
    .all(...args) as Array<{ day: string; requests: number; inputTokens: number; outputTokens: number }>;
  const daily: UsageStatsDaily[] = dailyRows.map((row) => ({
    date: row.day,
    requests: row.requests,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens
  }));

  const byModel = db
    .prepare(
      `SELECT logical_model_id AS key, COUNT(*) AS requests,
              COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens
       FROM usage_logs ${where} GROUP BY logical_model_id ORDER BY requests DESC LIMIT 12`
    )
    .all(...args) as UsageStatsSlice[];

  const bySource = db
    .prepare(
      `SELECT COALESCE(source, 'other') AS key, COUNT(*) AS requests,
              COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens
       FROM usage_logs ${where} GROUP BY key ORDER BY requests DESC`
    )
    .all(...args) as UsageStatsSlice[];

  const toolWhere = taskId ? "WHERE created_at >= ? AND task_id = ?" : "WHERE created_at >= ?";
  const tools = db
    .prepare(
      `SELECT tool_name AS key, COUNT(*) AS requests, 0 AS inputTokens, 0 AS outputTokens
       FROM tool_calls ${toolWhere} GROUP BY tool_name ORDER BY requests DESC LIMIT 12`
    )
    .all(...args) as UsageStatsSlice[];

  // 最长会话：按 chat_messages 的首末时间差（仅全局视图有意义）
  let longestSessionMs = 0;
  if (!taskId) {
    const row = db
      .prepare(
        `SELECT COALESCE(MAX(span), 0) AS longest FROM (
           SELECT MAX(created_at) - MIN(created_at) AS span FROM chat_messages GROUP BY session_id
         )`
      )
      .get() as { longest: number };
    longestSessionMs = row?.longest ?? 0;
  }

  const requests = totals?.requests ?? 0;
  return {
    days,
    taskId: taskId ?? null,
    totals: {
      requests,
      inputTokens: totals?.inputTokens ?? 0,
      outputTokens: totals?.outputTokens ?? 0,
      cachedInputTokens: totals?.cachedInputTokens ?? 0,
      successRate: requests > 0 ? (totals?.ok ?? 0) / requests : 1
    },
    daily,
    byModel,
    bySource,
    tools,
    streakDays: streakOf(new Set(daily.map((d) => d.date))),
    activeDays: daily.length,
    longestSessionMs
  };
}
