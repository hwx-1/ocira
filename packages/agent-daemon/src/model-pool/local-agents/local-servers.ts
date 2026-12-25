import type { ProbeResult } from "./types.js";

export async function probeOllama(): Promise<ProbeResult> {
  const baseUrl = (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
  const openaiBaseUrl = baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
  const tagsUrl = baseUrl.endsWith("/v1") ? `${baseUrl.slice(0, -3)}/api/tags` : `${baseUrl}/api/tags`;
  try {
    const res = await fetch(tagsUrl, { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const data = (await res.json()) as { models?: { name: string }[] };
      const models = (data.models || []).map((m) => m.name).filter(Boolean);
      return {
        authStatus: "logged_in",
        authHint: `本地服务运行中（${models.length} 个模型）`,
        defaultModel: models[0],
        configPaths: [],
        baseUrl: openaiBaseUrl,
        discoveredModels: models.map((id, idx) => ({
          id,
          origin: "service" as const,
          isDefault: idx === 0,
          baseUrl: openaiBaseUrl,
          providerType: "openai-compatible" as const
        }))
      };
    }
  } catch {
    /* 服务未启动 */
  }
  return { authStatus: "unknown", configPaths: [], baseUrl: openaiBaseUrl, discoveredModels: [] };
}

export async function probeLmStudio(): Promise<ProbeResult> {
  const baseUrl = "http://127.0.0.1:1234/v1";
  try {
    const res = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(1200) });
    if (res.ok) {
      const data = (await res.json()) as { data?: Array<{ id?: string }> };
      const models = (data.data || []).map((m) => m.id).filter((id): id is string => Boolean(id));
      return {
        authStatus: "logged_in",
        authHint: `本地服务运行中（${models.length} 个已加载模型）`,
        defaultModel: models[0],
        configPaths: [],
        baseUrl,
        discoveredModels: models.map((id, idx) => ({
          id,
          origin: "service" as const,
          isDefault: idx === 0,
          baseUrl,
          providerType: "openai-compatible" as const
        }))
      };
    }
  } catch {
    /* LM Studio 本地服务未启动 */
  }
  return { authStatus: "unknown", configPaths: [], baseUrl, discoveredModels: [] };
}
