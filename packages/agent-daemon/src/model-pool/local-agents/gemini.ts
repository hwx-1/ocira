import path from "node:path";
import type { LocalDiscoveredModel } from "@myagent/protocol-sdk";
import type { ProbeResult } from "./types.js";
import { HOME } from "./platform.js";
import { pathExists } from "./discovery.js";
import { readJsonSafe } from "./system-io.js";

export function probeGeminiAuth(): ProbeResult {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let defaultModel: string | undefined;

  const settingsPath = path.join(HOME, ".gemini", "settings.json");
  const settings = readJsonSafe(settingsPath);
  if (settings) {
    configPaths.push(settingsPath);
    if (typeof settings.model === "string") defaultModel = settings.model;
    else if (typeof settings.model?.name === "string") defaultModel = settings.model.name;
    if (defaultModel) {
      discoveredModels.push({ id: defaultModel, origin: "config", isDefault: true });
    }
  }

  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    return {
      authStatus: "api_key",
      authHint: "环境变量 GEMINI_API_KEY / GOOGLE_API_KEY",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  const oauthPath = path.join(HOME, ".gemini", "oauth_creds.json");
  if (pathExists(oauthPath)) {
    configPaths.push(oauthPath);
    return {
      authStatus: "logged_in",
      authHint: "Google 账号 OAuth 登录",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  const selectedType = settings?.security?.auth?.selectedType || settings?.selectedAuthType;
  if (selectedType === "oauth-personal") {
    return {
      authStatus: "logged_in",
      authHint: "Google 账号 OAuth 登录",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  if (selectedType === "gemini-api-key" || selectedType === "vertex-ai") {
    return {
      authStatus: "api_key",
      authHint: `认证方式：${selectedType}`,
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  return {
    authStatus: configPaths.length > 0 ? "not_logged_in" : "unknown",
    authHint: configPaths.length > 0 ? "发现配置但未见登录凭据，请先运行 gemini 完成认证" : undefined,
    defaultModel,
    configPaths,
    discoveredModels
  };
}
