import { parseRawToolArgsObject } from "./parse.js";

export type ZodIssueLike = {
  path?: unknown;
  code?: unknown;
  message?: unknown;
  expected?: unknown;
  received?: unknown;
};

export interface ExtractedErrorDetails {
  toolName: string;
  rawArgs: string;
  parsedValue?: Record<string, unknown>;
  zodIssues: ZodIssueLike[];
  jsonParseMessage?: string;
  availableTools: string[];
  rawMessage: string;
}

export function walkErrorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current) && chain.length < 8) {
    seen.add(current);
    chain.push(current);
    const obj = current as { cause?: unknown; originalError?: unknown };
    current = obj.cause ?? obj.originalError;
  }
  return chain;
}

export function formatZodIssue(issue: ZodIssueLike): string {
  const pathParts = Array.isArray(issue.path) ? issue.path.map(String) : [];
  const path = pathParts.length > 0 ? pathParts.join(".") : "(根对象)";
  const code = typeof issue.code === "string" ? issue.code : "";
  const expected = typeof issue.expected === "string" ? issue.expected : "";
  const received = typeof issue.received === "string" ? issue.received : "";
  const message = typeof issue.message === "string" ? issue.message : "校验未通过";
  if (code === "invalid_type" && received === "undefined") {
    return `字段 "${path}" 缺失（必填，期望 ${expected || "有效值"}）`;
  }
  if (code === "invalid_type" && expected && received) {
    return `字段 "${path}" 类型不匹配（期望 ${expected}，实际 ${received}）`;
  }
  return `字段 "${path}"：${message}`;
}

/** 从 AI SDK 原始错误文本中剥离超长的 `Value: {...}` 正文，保留真正的错误头与 `Error message:` 段。 */
export function stripVerboseValueDump(message: string): string {
  // AI SDK TypeValidationError 格式：`Type validation failed: Value: <JSON>.\nError message: <真实原因>`
  const withErrorMessage = message.replace(
    /Value:\s*[\s\S]*?(?=\r?\nError message:)/,
    "Value: <参数正文已省略>"
  );
  if (withErrorMessage !== message) {
    return withErrorMessage.replace(/\r?\nError message:\s*/, "；原因：");
  }
  // 仅有 Value 且很长（例如外层已截断或无 Error message）时，保留开头语义而非让大段代码占满
  const valueIdx = message.indexOf("Value:");
  if (valueIdx !== -1 && message.length - valueIdx > 220) {
    const prefix = message.slice(0, valueIdx).trim();
    const valuePreview = message.slice(valueIdx, valueIdx + 160).replace(/\s+/g, " ");
    return `${prefix} ${valuePreview}…`;
  }
  return message;
}

export function extractErrorDetails(error: unknown): ExtractedErrorDetails {
  const chain = walkErrorChain(error);
  let toolName = "";
  let rawArgs = "";
  let parsedValue: Record<string, unknown> | undefined;
  let zodIssues: ZodIssueLike[] = [];
  let jsonParseMessage: string | undefined;
  const availableTools = new Set<string>();

  for (const item of chain) {
    const obj = item as {
      name?: unknown;
      toolName?: unknown;
      toolArgs?: unknown;
      value?: unknown;
      issues?: unknown;
      availableTools?: unknown;
      message?: unknown;
    };
    if (!toolName && typeof obj.toolName === "string") toolName = obj.toolName;
    if (!rawArgs && typeof obj.toolArgs === "string") rawArgs = obj.toolArgs;
    if (!parsedValue && obj.value && typeof obj.value === "object" && !Array.isArray(obj.value)) {
      parsedValue = obj.value as Record<string, unknown>;
    }
    if (zodIssues.length === 0 && Array.isArray(obj.issues) && obj.issues.length > 0) {
      zodIssues = obj.issues as ZodIssueLike[];
    }
    if (!jsonParseMessage && (obj.name === "AI_JSONParseError" || obj.name === "SyntaxError") && typeof obj.message === "string") {
      jsonParseMessage = obj.message;
    }
    if (Array.isArray(obj.availableTools)) {
      for (const name of obj.availableTools) {
        if (typeof name === "string") availableTools.add(name);
      }
    }
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  if (!toolName) {
    const matched = /Invalid arguments for tool\s+([^:\s]+):/.exec(rawMessage);
    if (matched) toolName = matched[1];
  }
  if (!parsedValue && rawArgs) {
    parsedValue = parseRawToolArgsObject(rawArgs);
  }

  return {
    toolName,
    rawArgs,
    parsedValue,
    zodIssues,
    jsonParseMessage,
    availableTools: Array.from(availableTools),
    rawMessage
  };
}

/**
 * 提取简明、高信息密度的工具调用校验错误摘要：
 * 优先给出具体出错字段（ZodError.issues）或 JSON 语法失败原因，绝不被大段代码参数淹没。
 */
export function extractToolCallValidationSummary(error: unknown, maxLength = 420): string {
  const details = extractErrorDetails(error);
  const prefix = details.toolName ? `工具 ${details.toolName}：` : "";

  if (details.zodIssues.length > 0) {
    const formatted = details.zodIssues.slice(0, 6).map(formatZodIssue);
    const suffix = details.zodIssues.length > 6 ? ` 等共 ${details.zodIssues.length} 项` : "";
    return `${prefix}参数校验失败（${formatted.join("；")}${suffix}）`.slice(0, maxLength);
  }
  if (details.jsonParseMessage) {
    const concise = details.jsonParseMessage.replace(/JSON parsing failed:\s*Text:\s*[\s\S]*?(?=\r?\nError message:)/, "JSON 解析失败：").replace(/\r?\nError message:\s*/, "");
    return `${prefix}JSON 解析失败（${concise}）`.slice(0, maxLength);
  }
  const stripped = stripVerboseValueDump(details.rawMessage);
  return stripped.slice(0, maxLength);
}

/**
 * 自愈预算用尽后对外抛出的最终错误：明确告诉用户 / 编排器「模型反复写错参数」，
 * 并把精简后的具体失败字段放在最前面，避免被外层截断。保留 cause，便于上层继续识别为参数错误。
 */
export function describeToolArgSelfRepairFailure(
  error: unknown,
  rounds: number,
  options?: { reason?: "consecutive" | "total" }
): Error {
  const detail = extractToolCallValidationSummary(error, 380);
  const scope = options?.reason === "total"
    ? `本节点累计 ${rounds} 次提交非法的工具调用`
    : `模型连续 ${rounds} 次提交非法的工具调用`;
  return new Error(`${scope}（参数或工具名写错），自动纠错未成功：${detail}`, { cause: error });
}
