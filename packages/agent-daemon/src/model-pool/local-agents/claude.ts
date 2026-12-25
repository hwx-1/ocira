import path from "node:path";
import type { LocalDiscoveredModel } from "@myagent/protocol-sdk";
import type { ProbeResult } from "./types.js";
import { HOME, IS_MAC, appSupport } from "./platform.js";
import { pathExists } from "./discovery.js";
import { execCapture, readJsonSafe } from "./system-io.js";
import { parseClaudeSettingsModels } from "./model-config.js";

export async function probeClaudeAuth(): Promise<ProbeResult> {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let defaultModel: string | undefined;

  const settingsPath = path.join(HOME, ".claude", "settings.json");
  const settings = readJsonSafe(settingsPath);
  if (settings) {
    configPaths.push(settingsPath);
    const parsed = parseClaudeSettingsModels(settings);
    defaultModel = parsed.defaultModel;
    for (const id of parsed.models) {
      discoveredModels.push({ id, origin: "config", isDefault: id === defaultModel });
    }
  }

  const claudeJsonPath = path.join(HOME, ".claude.json");
  const claudeJson = readJsonSafe(claudeJsonPath);
  if (claudeJson) configPaths.push(claudeJsonPath);

  const desktopCfgPath = path.join(appSupport("Claude"), "config.json");
  if (pathExists(desktopCfgPath)) configPaths.push(desktopCfgPath);

  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) {
    return {
      authStatus: "api_key",
      authHint: process.env.ANTHROPIC_API_KEY ? "环境变量 ANTHROPIC_API_KEY" : "环境变量 ANTHROPIC_AUTH_TOKEN",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  const settingsEnv = settings?.env && typeof settings.env === "object" ? (settings.env as Record<string, unknown>) : undefined;
  if (
    (typeof settingsEnv?.ANTHROPIC_AUTH_TOKEN === "string" && settingsEnv.ANTHROPIC_AUTH_TOKEN.trim()) ||
    (typeof settingsEnv?.ANTHROPIC_API_KEY === "string" && settingsEnv.API_KEY !== "" && String(settingsEnv.ANTHROPIC_API_KEY).trim())
  ) {
    return {
      authStatus: "api_key",
      authHint: "~/.claude/settings.json env 凭据配置",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  if (claudeJson?.oauthAccount) {
    const sub = claudeJson.oauthAccount.subscriptionType || claudeJson.oauthAccount.accountType;
    return {
      authStatus: "logged_in",
      authHint: sub ? `Claude 订阅登录（${sub}）` : "Claude 账号 OAuth 登录",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  const credPath = path.join(HOME, ".claude", ".credentials.json");
  if (pathExists(credPath)) {
    configPaths.push(credPath);
    return {
      authStatus: "logged_in",
      authHint: "本机凭据文件（~/.claude/.credentials.json）",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  if (IS_MAC) {
    // 只探测 Keychain 条目是否存在，不读取密码内容（无 -w/-g，不会弹窗）
    const { ok } = await execCapture("security", ["find-generic-password", "-s", "Claude Code-credentials"], 4000);
    if (ok) {
      return {
        authStatus: "logged_in",
        authHint: "macOS 钥匙串（Claude Code-credentials）",
        defaultModel,
        configPaths,
        discoveredModels
      };
    }
  }
  if (settings?.apiKeyHelper) {
    return {
      authStatus: "api_key",
      authHint: "settings.json apiKeyHelper 脚本供 Key",
      defaultModel,
      configPaths,
      discoveredModels
    };
  }
  return {
    authStatus: configPaths.length > 0 ? "not_logged_in" : "unknown",
    authHint: configPaths.length > 0 ? "发现配置但未见登录凭据，请先运行 claude 登录" : undefined,
    defaultModel,
    configPaths,
    discoveredModels
  };
}
