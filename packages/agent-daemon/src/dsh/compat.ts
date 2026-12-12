import type { PluginCompatibilityReport } from "@myagent/protocol-sdk/plugin-kernel";

/** 首期经过契约测试的 DSH/Cordis 服务子集；不包含私有会话/沙箱/UI 服务。 */
export const DSH_SUPPORTED_SERVICES = new Set([
  "tools",
  "skills",
  "llm",
  "models",
  "config",
  "events",
  "effect",
  "logger"
]);

export const DSH_SUPPORTED_TOOL_APIS = new Set([
  "ctx.tools.register",
  "ctx.tools.list",
  "ctx.skills.register",
  "ctx.llm.listModels",
  "ctx.llm.stream",
  "ctx.config.get",
  "ctx.config.set",
  "ctx.on",
  "ctx.emit",
  "ctx.effect"
]);

export interface DshPackageMetadata {
  name?: string;
  version?: string;
  inject?: string[];
  dependencies?: Record<string, string>;
  cordis?: { inject?: string[]; services?: string[] };
  myagent?: { apis?: string[] };
}

export function analyzeDshCompatibility(metadata: DshPackageMetadata): PluginCompatibilityReport {
  const injected = new Set([...(metadata.inject ?? []), ...(metadata.cordis?.inject ?? [])]);
  const supportedServices = [...injected].filter((name) => DSH_SUPPORTED_SERVICES.has(name)).sort();
  const missingServices = [...injected].filter((name) => !DSH_SUPPORTED_SERVICES.has(name)).sort();
  const unsupportedApis = (metadata.myagent?.apis ?? []).filter((api) => !DSH_SUPPORTED_TOOL_APIS.has(api)).sort();
  const status: PluginCompatibilityReport["status"] = missingServices.length > 0 || unsupportedApis.length > 0
    ? "incompatible"
    : supportedServices.some((name) => ["llm", "models"].includes(name))
      ? "partial"
      : "supported";
  return {
    status,
    supportedServices,
    missingServices,
    unsupportedApis,
    reason: missingServices.length
      ? `当前 DSH 代理不支持服务: ${missingServices.join(", ")}`
      : unsupportedApis.length
        ? `声明了未验证 API: ${unsupportedApis.join(", ")}`
        : status === "partial"
          ? "模型服务仅支持 MyAgent Provider 子集，需逐项验证流式/工具调用"
          : "仅使用已支持的 DSH 服务子集"
  };
}

/** 从 package.json 文本安全提取 inject；不执行入口或依赖。 */
export function parseDshMetadata(packageJson: string): DshPackageMetadata {
  const raw = JSON.parse(packageJson) as Record<string, unknown>;
  const cordis = raw.cordis && typeof raw.cordis === "object" ? raw.cordis as DshPackageMetadata["cordis"] : undefined;
  const myagent = raw.myagent && typeof raw.myagent === "object" ? raw.myagent as DshPackageMetadata["myagent"] : undefined;
  return {
    name: typeof raw.name === "string" ? raw.name : undefined,
    version: typeof raw.version === "string" ? raw.version : undefined,
    inject: Array.isArray(raw.inject) ? raw.inject.map(String) : [],
    dependencies: raw.dependencies && typeof raw.dependencies === "object" ? raw.dependencies as Record<string, string> : {},
    cordis,
    myagent
  };
}
