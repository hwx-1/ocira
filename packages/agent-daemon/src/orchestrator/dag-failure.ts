import { BUILTIN_SYSTEM_TOOL_NAMES, type DagFailure } from "@myagent/protocol-sdk";

// Errors may contain HTTP bodies, command lines, keys or stack traces. Classify rather
// than attempting to redact arbitrary provider text. Only known tool names are echoed.
export function summarizeDagError(err: unknown): string {
  const text = String(err).slice(0, 8000);
  if (/NoSuchToolError|unavailable tool/i.test(text)) {
    const requested = /unavailable tool ['"]([^'"]+)['"]/i.exec(text)?.[1];
    const known = BUILTIN_SYSTEM_TOOL_NAMES.some(name => name === requested || name.replaceAll(".", "_") === requested);
    return known ? `模型调用了本步骤未注册的工具：${requested}` : "模型调用了本步骤未注册的工具";
  }
  if (/InvalidToolArgumentsError|invalid tool arguments/i.test(text)) return "模型提供的工具参数无效";
  if (/401|403|unauthorized|forbidden/i.test(text)) return "请求未获授权，请检查模型凭据或权限";
  if (/429|rate.?limit|quota/i.test(text)) return "模型服务限流或配额不足";
  if (/timeout|timed out|超时/i.test(text)) return "请求超时";
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|network error/i.test(text)) return "无法连接到服务端点";
  if (/项目初始化脚本失败/.test(text)) return "项目初始化脚本失败";
  if (/pre-task 钩子失败/.test(text)) return "执行前钩子失败";
  if (/计划已被驳回/.test(text)) return "执行计划已被驳回";
  if (/ZodError|NoObjectGeneratedError/.test(text)) return "模型输出不符合预期格式";
  if (/没有可用模型|未配置模型/.test(text)) return "没有可用的模型配置";
  return "步骤执行发生异常，详细错误未公开";
}

export class DagExecutionError extends Error {
  constructor(readonly failure: DagFailure, cause?: unknown) {
    // Keep the original exception for the daemon; only failure goes onto the wire.
    super(cause instanceof Error ? cause.message : failure.summary, { cause });
  }
}
