import path from "node:path";
import type { LocalDiscoveredModel } from "@myagent/protocol-sdk";
import type { ProbeResult } from "./types.js";
import { HOME } from "./platform.js";
import { readJsonSafe } from "./system-io.js";
import { parseOpenClawConfig } from "./model-config.js";

export async function probeOpenClaw(): Promise<ProbeResult> {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let defaultModel: string | undefined;
  let gatewayPort = 18789;
  let hasProviderAuth = false;

  const candidates = [
    path.join(HOME, ".openclaw", "openclaw.json"),
    path.join(HOME, ".openclaw", "config.json"),
    path.join(HOME, ".config", "openclaw", "config.json")
  ];
  for (const p of candidates) {
    const cfg = readJsonSafe(p);
    if (!cfg) continue;
    configPaths.push(p);
    const parsed = parseOpenClawConfig(cfg);
    if (parsed.defaultModel && !defaultModel) defaultModel = parsed.defaultModel;
    if (parsed.gatewayPort) gatewayPort = parsed.gatewayPort;
    if (parsed.hasProviderAuth) hasProviderAuth = true;
    for (const m of parsed.models) {
      discoveredModels.push({
        id: m.id,
        label: m.label,
        origin: "config",
        isDefault: m.id === defaultModel,
        baseUrl: m.baseUrl,
        providerType: m.baseUrl ? "openai-compatible" : undefined
      });
    }
  }

  // 探测 OpenClaw 本地 Gateway（若已开启 OpenAI 兼容接口）
  let gatewayBaseUrl: string | undefined;
  try {
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/v1/models`, { signal: AbortSignal.timeout(900) });
    if (res.ok) {
      const data = (await res.json()) as { data?: Array<{ id?: string }> };
      gatewayBaseUrl = `http://127.0.0.1:${gatewayPort}/v1`;
      for (const item of data.data || []) {
        if (typeof item?.id === "string" && item.id.trim()) {
          discoveredModels.push({
            id: item.id.trim(),
            origin: "service",
            baseUrl: gatewayBaseUrl,
            providerType: "openai-compatible"
          });
        }
      }
    }
  } catch {
    /* Gateway 未启动或未开启 HTTP 接口 */
  }

  return {
    authStatus: gatewayBaseUrl || hasProviderAuth ? "logged_in" : configPaths.length > 0 ? "api_key" : "unknown",
    authHint: gatewayBaseUrl
      ? `OpenClaw 本地网关运行中（:${gatewayPort}）`
      : hasProviderAuth
        ? "OpenClaw 已配置模型服务商（~/.openclaw/openclaw.json）"
        : configPaths.length > 0
          ? "检测到 OpenClaw 配置文件"
          : undefined,
    defaultModel,
    configPaths,
    discoveredModels,
    baseUrl: gatewayBaseUrl
  };
}
