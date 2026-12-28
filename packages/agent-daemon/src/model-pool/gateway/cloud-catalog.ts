import { CloudRelay } from "../../system/cloud-relay.js";
import {
  OfficialModelDirectorySchema,
  OfficialModelProtocolSchema,
  type ModelPoolSnapshot,
  type OfficialModelEntry
} from "@myagent/protocol-sdk";
import { cloudSession } from "../../system/cloud-session.js";
import type { ModelPoolState } from "./state.js";
import { registerLogicalModel, registerEndpoint, getSnapshot } from "./catalog.js";

/** 任务开始 / 快照请求前按需刷新云网关目录（30s 内复用，避免每次请求都打网关） */
export async function syncOfficialModels(pool: ModelPoolState) {
  if (Date.now() < pool.cloudRefreshAfter) return;
  pool.cloudRefresh ??= syncCloudModels(pool).then(() => undefined).finally(() => {
    pool.cloudRefresh = undefined;
  });
  await pool.cloudRefresh;
}

/**
 * 把云网关目录（GET {cloudUrl}/v1/ai/models）同步为官方通道：
 * 平台厂商 Key 不落本地，通道凭云账号 accessToken 动态鉴权；未登录时清空云通道。
 */
export async function syncCloudModels(pool: ModelPoolState): Promise<ModelPoolSnapshot> {
  const relay = new CloudRelay(cloudSession);
  const { cloudUrl } = relay.owner;
  const owner = JSON.stringify([cloudUrl, relay.owner.userId, relay.owner.sessionId]);
  if (pool.cloudOwner !== owner) {
    pool.cloudOwner = owner;
    pool.cloudRefreshAfter = 0;
    for (const id of pool.cloudModels.keys()) pool.logicalModels.delete(id);
    pool.cloudModels.clear();
    pool.endpoints = pool.endpoints.filter(e => !e.endpointId.startsWith("ep-cloud-"));
  }
  let entries: OfficialModelEntry[] = [];

  if (relay.current()) {
    try {
      const protocols = OfficialModelProtocolSchema.options.join(",");
      const res = await relay.request(`/v1/ai/models?protocols=${protocols}`, {
        signal: AbortSignal.timeout(15_000)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      entries = OfficialModelDirectorySchema.parse(await relay.json(res)).data
        .filter((m) => m.available);
      console.log(`[ModelPool] 云网关目录同步完成：${entries.length} 个官方模型`);
    } catch {
      // A transient outage must not remove this account's directory. An old
      // response must never replace the new account's model selection.
      if (cloudSession.status().linked) {
        if (relay.current()) pool.cloudRefreshAfter = Date.now() + 5000;
        return getSnapshot(pool);
      }
    }
  }

  if (pool.cloudOwner !== owner) return getSnapshot(pool);
  const next = new Map<string, OfficialModelEntry>();
  const alive = new Set<string>();
  for (const m of entries) {
    const logicalModelId = `cloud-${m.id}`;
    const endpointId = `ep-cloud-${m.id}`;
    next.set(logicalModelId, m);
    alive.add(endpointId);
    registerLogicalModel(pool, {
      id: logicalModelId,
      displayName: m.display_name,
      capabilities: m.capabilities,
      contextWindow: m.context_window,
      fallbackIds: [],
      builtIn: true,
      official: true,
      priceTier: m.price_tier,
      description: "云账号官方供给，按账号计费，厂商 Key 不落本机"
    });
    registerEndpoint(pool, {
      endpointId,
      logicalModelId,
      providerType: "official-cloud",
      baseUrl: `${cloudUrl}/v1/ai`,
      actualModelName: m.id,
      apiKey: "",
      weight: 10,
      enabled: pool.endpoints.find((e) => e.endpointId === endpointId)?.enabled ?? true,
      circuitOpenUntil: 0,
      consecutiveFailures: 0,
      official: true
    });
  }

  pool.endpoints = pool.endpoints.filter((e) => !e.endpointId.startsWith("ep-cloud-") || alive.has(e.endpointId));
  for (const logicalModelId of pool.cloudModels.keys()) {
    if (!next.has(logicalModelId)) pool.logicalModels.delete(logicalModelId);
  }
  pool.cloudModels = next;
  pool.cloudRefreshAfter = Date.now() + 30_000;
  return getSnapshot(pool);
}
