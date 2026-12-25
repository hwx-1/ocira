import { isNoSuchToolError, isToolCallJsonParseError } from "./errors.js";
import { readJsonSchema, describeToolArgsSchema } from "./schema.js";
import { extractErrorDetails, extractToolCallValidationSummary } from "./diagnostics.js";

/**
 * 生成回灌给模型的纠错指令：精准告诉它哪个工具错在哪个字段、已提交与缺失的字段是什么、
 * 正确的参数结构是什么，并要求它在同一轮内立刻重试。
 */
export function buildToolArgSelfRepairMessage(params: {
  error: unknown;
  tools?: Record<string, { parameters?: unknown } | undefined>;
}): string {
  const { error } = params;
  const details = extractErrorDetails(error);
  const toolName = details.toolName;
  const rawArgs = details.rawArgs;
  const noSuchTool = isNoSuchToolError(error);
  const jsonParseFailed = isToolCallJsonParseError(error);
  const availableTools = Array.from(new Set([
    ...details.availableTools,
    ...Object.keys(params.tools ?? {})
  ])).slice(0, 80);

  let tool: { parameters?: unknown } | undefined = toolName ? params.tools?.[toolName] : undefined;
  if (!tool && toolName && params.tools) {
    const normalized = toolName.trim().toLowerCase();
    const matched = Object.keys(params.tools).find((key) =>
      key.toLowerCase() === normalized || key.replaceAll(".", "_").toLowerCase() === normalized.replaceAll(".", "_")
    );
    if (matched) tool = params.tools[matched];
  }

  const summary = extractToolCallValidationSummary(error, 600);
  const diagnosticLines: string[] = [];

  if (!noSuchTool && details.parsedValue) {
    const submittedKeys = Object.keys(details.parsedValue);
    diagnosticLines.push(`你提交的字段：${submittedKeys.length > 0 ? submittedKeys.join(", ") : "（空对象）"}`);
    if (tool?.parameters) {
      const jsonSchema = readJsonSchema(tool.parameters);
      const props = jsonSchema?.properties ?? {};
      const required = jsonSchema?.required ?? [];
      const missingReq = required.filter((key) => details.parsedValue?.[key] === undefined);
      const unknownKeys = submittedKeys.filter((key) => !(key in props));
      if (missingReq.length > 0) diagnosticLines.push(`缺少必填字段：${missingReq.join(", ")}`);
      if (unknownKeys.length > 0) diagnosticLines.push(`未定义字段（请改名或移除）：${unknownKeys.join(", ")}`);
    }
  } else if (!noSuchTool && rawArgs) {
    // JSON 无法解析时，同时保留头尾片段，便于模型一眼看出是在哪里截断或引号未闭合
    const preview = rawArgs.length > 460
      ? `${rawArgs.slice(0, 220)}\n…（中间省略 ${rawArgs.length - 440} 字符）…\n${rawArgs.slice(-220)}`
      : rawArgs;
    diagnosticLines.push(`你提交的原始参数片段：${preview}`);
  }

  const lines = [
    noSuchTool
      ? "【工具参数自愈】你上一次调用了不存在的工具 —— 这是你自己写错了工具名，不是环境或权限故障。"
      : "【工具参数自愈】你上一次的工具调用被参数校验拦下了 —— 这是你自己写错了参数，不是环境或权限故障。",
    toolName ? `出错工具：${toolName}` : "",
    `${noSuchTool ? "错误信息" : "校验错误"}：${summary}`,
    ...diagnosticLines,
    jsonParseFailed
      ? "提示：参数 JSON 语法不完整（常见于单次替换文本过长导致输出截断，或字符串内引号/换行未正确转义）。若是大段修改，请拆分为多次较小的局部替换后重试。"
      : "",
    tool ? `该工具要求的参数结构：\n${describeToolArgsSchema(tool.parameters)}` : "",
    noSuchTool && availableTools.length > 0 ? `可用工具：${availableTools.join(", ")}` : "",
    noSuchTool
      ? "请从上面的可用工具里挑出正确的那一个，立即重新完成刚才那一步；不要向用户提问，也不要只输出解释。"
      : "请立即按上面的字段名与必填项重新调用同一个工具，完成刚才那一步；不要重复已完成的读取或修改，不要向用户提问，也不要只输出解释。"
  ].filter(Boolean);
  return lines.join("\n");
}

/**
 * 把自愈纠错指令接到对话末尾，同时保证不出现连续两条 user 消息
 * （多数 Provider 要求 user / assistant 严格交替，直接 push 会被直接拒绝）。
 */
export function appendToolArgSelfRepairInstruction<M extends { role: string; content: unknown }>(
  messages: M[],
  instruction: string
): void {
  const last = messages[messages.length - 1];
  if (last && last.role === "user") {
    if (typeof last.content === "string") {
      messages[messages.length - 1] = { ...last, content: `${last.content}\n\n${instruction}` };
      return;
    }
    if (Array.isArray(last.content)) {
      messages[messages.length - 1] = { ...last, content: [...last.content, { type: "text", text: instruction }] };
      return;
    }
  }
  messages.push({ role: "user", content: instruction } as M);
}
