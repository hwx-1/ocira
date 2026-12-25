/** 按 name 识别 AI SDK 错误（跨包实例时 instanceof 不可靠），并穿透 cause / originalError 包装。 */
export function matchesErrorName(error: unknown, name: string, seen = new Set<unknown>()): boolean {
  if (!error || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  const named = error as { name?: unknown; cause?: unknown; originalError?: unknown };
  if (named.name === name) return true;
  return matchesErrorName(named.cause, name, seen) || matchesErrorName(named.originalError, name, seen);
}

/** 识别 AI SDK 的 AI_InvalidToolArgumentsError。 */
export function isInvalidToolArgumentsError(error: unknown): boolean {
  return matchesErrorName(error, "AI_InvalidToolArgumentsError");
}

/** 识别 AI SDK 的 AI_NoSuchToolError（模型调用了不存在的工具）。 */
export function isNoSuchToolError(error: unknown): boolean {
  return matchesErrorName(error, "AI_NoSuchToolError");
}

/** 识别 JSON 语法解析失败（如参数过长被截断或引号/换行未转义）。 */
export function isToolCallJsonParseError(error: unknown): boolean {
  return matchesErrorName(error, "AI_JSONParseError") || matchesErrorName(error, "SyntaxError");
}

/** 模型自己把工具调用写错（参数不合 schema / 工具名不存在）—— 可由编排器自愈，不必打挂整个节点。 */
export function isToolCallFormatError(error: unknown): boolean {
  return isInvalidToolArgumentsError(error) || isNoSuchToolError(error);
}
