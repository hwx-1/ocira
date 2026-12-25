import path from "node:path";
import type { LocalDiscoveredModel } from "@myagent/protocol-sdk";
import type { AgentSpec, ProbeResult } from "./types.js";
import { HOME } from "./platform.js";
import { pathExists } from "./discovery.js";
import { readJsonSafe, readTextSafe } from "./system-io.js";

export function probeOpenCode(): ProbeResult {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let defaultModel: string | undefined;

  const cfgPath = path.join(HOME, ".config", "opencode", "opencode.json");
  const cfg = readJsonSafe(cfgPath);
  if (cfg) {
    configPaths.push(cfgPath);
    if (typeof cfg.model === "string" && cfg.model.trim()) {
      defaultModel = cfg.model.trim();
      discoveredModels.push({ id: defaultModel, origin: "config", isDefault: true });
    }
    if (cfg.provider && typeof cfg.provider === "object") {
      for (const [providerName, prov] of Object.entries<any>(cfg.provider)) {
        if (!prov?.models || typeof prov.models !== "object") continue;
        for (const [modelId, modelCfg] of Object.entries<any>(prov.models)) {
          const fullId = modelId.includes("/") ? modelId : `${providerName}/${modelId}`;
          discoveredModels.push({
            id: fullId,
            label: typeof modelCfg?.name === "string" ? modelCfg.name : modelId,
            origin: "config",
            isDefault: fullId === defaultModel
          });
        }
      }
    }
  }
  const authPath = path.join(HOME, ".local", "share", "opencode", "auth.json");
  if (pathExists(authPath)) {
    configPaths.push(authPath);
    return {
      authStatus: "logged_in",
      authHint: "OpenCode 已保存服务商凭据",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  return {
    authStatus: configPaths.length > 0 ? "unknown" : "unknown",
    defaultModel,
    configPaths,
    discoveredModels
  };
}

export function probeGenericAuth(spec: AgentSpec): ProbeResult {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let defaultModel: string | undefined;

  const candidates: Record<string, string[]> = {
    "kimi-cli": [
      path.join(HOME, ".kimi", "config.json"),
      path.join(HOME, ".kimi", "settings.json"),
      path.join(HOME, ".kimi", "config.toml"),
      path.join(HOME, ".kimi", "credentials.json")
    ],
    "qwen-code": [path.join(HOME, ".qwen", "settings.json"), path.join(HOME, ".qwen", "oauth_creds.json")],
    aider: [path.join(HOME, ".aider.conf.yml")]
  };
  for (const p of candidates[spec.kind] || []) {
    if (!pathExists(p)) continue;
    configPaths.push(p);
    if (p.endsWith(".json")) {
      const data = readJsonSafe(p);
      if (typeof data?.model === "string" && data.model.trim()) {
        defaultModel = data.model.trim();
        discoveredModels.push({ id: defaultModel, origin: "config", isDefault: true });
      }
    } else if (p.endsWith(".toml")) {
      const text = readTextSafe(p);
      const m = text?.match(/^\s*default_model\s*=\s*["']([^"']+)["']/m);
      if (m?.[1]) {
        defaultModel = m[1].trim();
        discoveredModels.push({ id: defaultModel, origin: "config", isDefault: true });
      }
    } else if (p.endsWith(".yml")) {
      const text = readTextSafe(p);
      const m = text?.match(/^\s*model:\s*([^\s#]+)/m);
      if (m?.[1]) {
        defaultModel = m[1].trim();
        discoveredModels.push({ id: defaultModel, origin: "config", isDefault: true });
      }
    }
  }
  if (spec.kind === "kimi-cli" && pathExists(path.join(HOME, ".kimi", "credentials.json"))) {
    return { authStatus: "logged_in", authHint: "Kimi CLI 登录凭据", defaultModel, configPaths, discoveredModels };
  }
  if (spec.kind === "kimi-cli" && (process.env.MOONSHOT_API_KEY || process.env.KIMI_API_KEY)) {
    return { authStatus: "api_key", authHint: "环境变量 MOONSHOT_API_KEY / KIMI_API_KEY", defaultModel, configPaths, discoveredModels };
  }
  if (spec.kind === "qwen-code" && pathExists(path.join(HOME, ".qwen", "oauth_creds.json"))) {
    return { authStatus: "logged_in", authHint: "Qwen 账号 OAuth 登录", defaultModel, configPaths, discoveredModels };
  }
  if (process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY) {
    return { authStatus: "api_key", authHint: "环境变量 API Key", defaultModel, configPaths, discoveredModels };
  }
  return { authStatus: "unknown", defaultModel, configPaths, discoveredModels };
}
