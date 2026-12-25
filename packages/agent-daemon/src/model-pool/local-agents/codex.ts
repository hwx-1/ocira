import path from "node:path";
import type { LocalDiscoveredModel } from "@myagent/protocol-sdk";
import type { ProbeResult } from "./types.js";
import { HOME } from "./platform.js";
import { readJsonSafe, readTextSafe } from "./system-io.js";
import { parseCodexConfigModels } from "./model-config.js";

export function probeCodexAuth(): ProbeResult {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let defaultModel: string | undefined;

  const configPath = path.join(HOME, ".codex", "config.toml");
  const toml = readTextSafe(configPath);
  if (toml) {
    configPaths.push(configPath);
    const parsed = parseCodexConfigModels(toml);
    defaultModel = parsed.defaultModel;
    for (const id of parsed.models) {
      discoveredModels.push({ id, origin: "config", isDefault: id === defaultModel });
    }
  }

  // Codex 本地模型缓存（非敏感，仅模型 slug/display_name）
  const modelsCachePath = path.join(HOME, ".codex", "models_cache.json");
  const cache = readJsonSafe(modelsCachePath);
  if (cache && Array.isArray(cache.models)) {
    configPaths.push(modelsCachePath);
    for (const m of cache.models) {
      if (m?.visibility === "hide") continue;
      const id = typeof m === "string" ? m : m?.slug || m?.id;
      if (typeof id === "string" && id.trim()) {
        discoveredModels.push({
          id: id.trim(),
          label: typeof m?.display_name === "string" ? m.display_name : undefined,
          origin: "config",
          isDefault: id.trim() === defaultModel
        });
      }
    }
  }

  if (process.env.OPENAI_API_KEY) {
    return {
      authStatus: "api_key",
      authHint: "环境变量 OPENAI_API_KEY",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  const authPath = path.join(HOME, ".codex", "auth.json");
  const auth = readJsonSafe(authPath);
  if (auth) {
    configPaths.push(authPath);
    // 只判断字段是否存在，绝不读取值
    if (auth.tokens?.access_token || auth.auth_mode === "chatgpt" || auth.auth_mode === "ChatGPT") {
      return {
        authStatus: "logged_in",
        authHint: "ChatGPT 订阅登录（~/.codex/auth.json）",
        defaultModel,
        configPaths,
        discoveredModels
      };
    }
    if (typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.length > 0) {
      return {
        authStatus: "api_key",
        authHint: "API Key（~/.codex/auth.json）",
        defaultModel,
        configPaths,
        discoveredModels
      };
    }
  }
  return {
    authStatus: configPaths.length > 0 ? "not_logged_in" : "unknown",
    authHint: configPaths.length > 0 ? "发现配置但未见登录凭据，请先运行 codex login" : undefined,
    defaultModel,
    configPaths,
    discoveredModels
  };
}
