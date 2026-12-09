import os from "node:os";
import type { AccountOverview } from "@myagent/protocol-sdk";
import { daemonDb } from "../db/sqlite.js";
import { APP_VERSION, DAEMON_VERSION } from "../version.js";
import { cloudSession } from "./cloud-session.js";

/**
 * 个人页「账户与额度」本地侧数据源：
 * 真实聚合 usage_logs / tasks（近 30 天），云侧额度由桌面端持云会话直连 relay 计费 API。
 */

const DAY_MS = 86_400_000;

export function buildAccountOverview(): AccountOverview {
  const since = Date.now() - 30 * DAY_MS;
  const u = daemonDb.db
    .prepare(
      `SELECT COUNT(*) AS requests, COALESCE(SUM(input_tokens), 0) AS inputTokens,
              COALESCE(SUM(output_tokens), 0) AS outputTokens,
              COALESCE(SUM(cached_input_tokens), 0) AS cachedInputTokens,
              COALESCE(SUM(is_success), 0) AS ok
       FROM usage_logs WHERE created_at >= ?`
    )
    .get(since) as { requests: number; inputTokens: number; outputTokens: number; cachedInputTokens: number; ok: number };
  const byModel = daemonDb.db
    .prepare(
      `SELECT logical_model_id AS modelId, COUNT(*) AS requests,
              COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens
       FROM usage_logs WHERE created_at >= ?
       GROUP BY logical_model_id ORDER BY requests DESC LIMIT 8`
    )
    .all(since) as AccountOverview["byModel"];
  const t = daemonDb.db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status IN ('running', 'queued') THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN status = 'completed' AND created_at >= ? THEN 1 ELSE 0 END) AS done30d
       FROM tasks`
    )
    .get(since) as { total: number; active: number | null; done30d: number | null };
  const requests = u?.requests ?? 0;
  const cloud = cloudSession.status();
  return {
    // 打包版读不到 package.json 时用桌面端注入的 appVersion 兜底，保证「设备版本」显示真实版本
    device: { name: os.hostname(), version: APP_VERSION || DAEMON_VERSION, platform: process.platform },
    cloud: { linked: cloud.linked, cloudUrl: cloud.cloudUrl },
    usage30d: {
      requests,
      inputTokens: u?.inputTokens ?? 0,
      outputTokens: u?.outputTokens ?? 0,
      cachedInputTokens: u?.cachedInputTokens ?? 0,
      successRate: requests > 0 ? (u?.ok ?? 0) / requests : 1
    },
    byModel,
    tasks: { total: t?.total ?? 0, active: t?.active ?? 0, done30d: t?.done30d ?? 0 }
  };
}