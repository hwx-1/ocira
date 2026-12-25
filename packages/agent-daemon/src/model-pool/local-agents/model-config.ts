import type { LocalDiscoveredModel } from "@myagent/protocol-sdk";

/** 纯函数：解析 Codex config.toml 中的模型配置（默认模型 + profiles） */
export function parseCodexConfigModels(tomlText: string): { defaultModel?: string; models: string[] } {
  const models: string[] = [];
  let defaultModel: string | undefined;
  const seen = new Set<string>();
  const add = (id: string | undefined) => {
    const clean = id?.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    models.push(clean);
  };

  let inSection = false;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (/^\[/.test(line)) {
      inSection = true;
      continue;
    }
    const m = line.match(/^model\s*=\s*"([^"]+)"/);
    if (m?.[1]) {
      if (!inSection && !defaultModel) defaultModel = m[1].trim();
      add(m[1]);
    }
  }
  return { defaultModel, models };
}

/** 纯函数：解析 Claude settings.json 中的非敏感模型配置 */
export function parseClaudeSettingsModels(settings: Record<string, any>): { defaultModel?: string; models: string[] } {
  const models: string[] = [];
  const seen = new Set<string>();
  const add = (val: unknown) => {
    if (typeof val !== "string") return;
    const clean = val.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    models.push(clean);
  };

  const defaultModel = typeof settings.model === "string" && settings.model.trim() ? settings.model.trim() : undefined;
  add(defaultModel);

  if (Array.isArray(settings.availableModels)) {
    for (const item of settings.availableModels) add(item);
  }
  if (settings.env && typeof settings.env === "object") {
    // 只读取模型名称环境变量，绝不读取任何 KEY / TOKEN 字段
    for (const key of [
      "ANTHROPIC_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_SMALL_FAST_MODEL"
    ]) {
      add(settings.env[key]);
    }
  }
  return { defaultModel, models };
}

/** 纯函数：解析 OpenClaw 配置文件中的模型与本地网关端口（绝不读取任何 apiKey / token 字段） */
export function parseOpenClawConfig(config: Record<string, any>): {
  defaultModel?: string;
  models: Array<{ id: string; label?: string; baseUrl?: string }>;
  gatewayPort?: number;
  hasProviderAuth: boolean;
} {
  const models: Array<{ id: string; label?: string; baseUrl?: string }> = [];
  const seen = new Set<string>();
  const add = (id: string | undefined, label?: string, baseUrl?: string) => {
    const clean = id?.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    models.push({ id: clean, label: label?.trim() || undefined, baseUrl });
  };

  let defaultModel: string | undefined;
  const agentModel = config?.agents?.defaults?.model;
  if (typeof agentModel === "string" && agentModel.trim()) {
    defaultModel = agentModel.trim();
    add(defaultModel);
  } else if (agentModel && typeof agentModel === "object") {
    if (typeof agentModel.primary === "string" && agentModel.primary.trim()) {
      defaultModel = agentModel.primary.trim();
      add(defaultModel);
    }
    if (Array.isArray(agentModel.fallbacks)) {
      for (const fb of agentModel.fallbacks) {
        if (typeof fb === "string") add(fb);
      }
    }
  }
  if (typeof config?.model === "string" && config.model.trim()) {
    if (!defaultModel) defaultModel = config.model.trim();
    add(config.model);
  }

  let hasProviderAuth = false;
  const providers = config?.models?.providers;
  if (providers && typeof providers === "object") {
    for (const [providerName, providerCfg] of Object.entries<any>(providers)) {
      if (!providerCfg || typeof providerCfg !== "object") continue;
      if (providerCfg.apiKey || providerCfg.auth || providerCfg.oauth) hasProviderAuth = true;
      const baseUrl =
        typeof providerCfg.baseUrl === "string" && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(providerCfg.baseUrl)
          ? providerCfg.baseUrl
          : undefined;
      if (Array.isArray(providerCfg.models)) {
        for (const m of providerCfg.models) {
          if (typeof m === "string") {
            add(`${providerName}/${m}`, m, baseUrl);
          } else if (m && typeof m === "object" && typeof m.id === "string") {
            const fullId = m.id.includes("/") ? m.id : `${providerName}/${m.id}`;
            add(fullId, typeof m.name === "string" ? m.name : m.id, baseUrl);
          }
        }
      }
    }
  }

  const rawPort = config?.gateway?.port;
  const gatewayPort = typeof rawPort === "number" && rawPort > 0 && rawPort < 65536 ? rawPort : undefined;

  return { defaultModel, models, gatewayPort, hasProviderAuth };
}

/** 仅合并本机实际返回的型号。CLI / 服务的结果优先于配置文件。 */
export function mergeDiscoveredModels(
  discovered: LocalDiscoveredModel[],
  defaultModel?: string
): LocalDiscoveredModel[] {
  const rank = { service: 0, cli: 0, config: 1, catalog: 2 };
  const byId = new Map<string, LocalDiscoveredModel>();
  for (const item of discovered) {
    const id = item.id.trim();
    if (!id || item.origin === "catalog") continue;
    const prev = byId.get(id);
    if (!prev) {
      byId.set(id, { ...item, id, isDefault: item.isDefault || id === defaultModel });
    } else {
      const [first, second] = rank[item.origin] < rank[prev.origin] ? [item, prev] : [prev, item];
      byId.set(id, {
        ...first, id,
        label: first.label || second.label,
        isDefault: Boolean(prev.isDefault || item.isDefault || id === defaultModel),
        baseUrl: first.baseUrl || second.baseUrl,
        providerType: first.providerType || second.providerType
      });
    }
  }
  return Array.from(byId.values()).sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return rank[a.origin] - rank[b.origin];
  });
}

/** 从编辑器通用 User/settings.json 中提取非敏感模型名称字段 */
export function extractEditorSettingsModels(settings: Record<string, any> | undefined): string[] {
  if (!settings || typeof settings !== "object") return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v !== "string") return;
    const clean = v.trim();
    if (!clean || clean.length > 100 || seen.has(clean)) return;
    seen.add(clean);
    found.push(clean);
  };
  for (const [key, value] of Object.entries(settings)) {
    const lower = key.toLowerCase();
    // 严格跳过任何含 key / token / secret / password 的字段
    if (/key|token|secret|password|auth|cred/.test(lower)) continue;
    if (/(^|\.)(model|defaultmodel|chatmodel|aimodel)$/.test(lower)) {
      add(value);
    } else if (/(^|\.)(models|custommodels)$/.test(lower) && Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string") add(item);
        else if (item && typeof item === "object") add(item.model || item.id || item.name);
      }
    }
  }
  return found;
}
