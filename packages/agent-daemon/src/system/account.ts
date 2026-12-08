import fs from "node:fs";
import os from "node:os";
import type { AccountOverview } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { daemonDb } from "../db/sqlite.js";

/**
 * 个人页「账户与额度」本地侧数据源：
 * 真实聚合 usage_logs / tasks（近 30 天），云侧额度由桌面端持云会话直连 relay 计费 API。
 */

const pkg = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: string };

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
  return {
    device: { name: os.hostname(), version: pkg.version ?? "0.0.0", platform: process.platform },
    cloud: {
      linked: Boolean(daemonConfig.cloudRelayUrl && daemonConfig.cloudDeviceToken),
      relayUrl: daemonConfig.cloudRelayUrl
    },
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