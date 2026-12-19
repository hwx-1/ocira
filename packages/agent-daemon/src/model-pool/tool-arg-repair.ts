/**
 * 工具调用「自愈」纯逻辑。
 *
 * 背景：直连通道（byok / 官方通道）走 AI SDK 的 streamText，模型一旦把工具参数写错
 * （例如 fs.writeFile 传 content 而不是 newContent、edits 里写了 old_string/new_string、
 * 或 JSON 截断/缺必填字段），SDK 会抛 AI_InvalidToolArgumentsError，整条流就此中断。
 * 这里提供三层完整防线：
 *
 * 1. `repairToolCallArgs`：确定性修复（解包双重编码 JSON / 去 markdown 围栏与尾逗号 /
 *    安全同义字段改名 / 嵌套对象与数组递归对齐 / 保守类型转换），且最终必须通过真实
 *    zod schema 校验才采用，绝不猜测语义、绝不把错参数执行掉。
 * 2. `extractToolCallValidationSummary` + `buildToolArgSelfRepairMessage`：
 *    修不了时精准提取 ZodError.issues / JSONParseError 与「已传字段 vs 缺省必填字段」，
 *    绝不再把 `Value: <大段代码>` 塞在前面导致真正的校验错误被截断。
 * 3. `ToolArgSelfRepairTracker`：统一管理「连续失败预算」与「单节点总预算」，
 *    任何一步恢复正常后自动重置连续计数，避免长任务被分散的偶发拼写失误误杀。
 *
 * 同样的自愈也覆盖「模型调用了不存在的工具」（AI_NoSuchToolError）：那同样是模型自己写错了
 * 工具名，而不是环境故障。
 */

import { zodToJsonSchema } from "zod-to-json-schema";

/** 连续因为「工具调用写错」触发自动纠错的最大轮数（任一后续步骤正常即清零）。 */
export const MAX_TOOL_ARG_SELF_REPAIR_ROUNDS = 3;

/** 单个节点全生命周期内允许自动纠错的总次数上限（防止长任务反复写错无限空转）。 */
export const MAX_TOOL_ARG_TOTAL_SELF_REPAIRS = 6;

/** 某个工具调用因参数校验失败而未被执行时，补进历史里的工具结果说明。 */
export const TOOL_CALL_NOT_EXECUTED_RESULT = "该工具调用因自身参数校验失败，未被执行。";

/** 常见编码工具参数的安全同义词组（归一化后匹配，仍严格受歧义检测与真实 zod 校验约束）。 */
const FIELD_ALIAS_GROUPS: readonly (readonly string[])[] = [
  ["filepath", "path", "file", "filename", "targetfile"],
  ["oldtext", "oldstring", "oldstr", "search", "find", "original", "originaltext"],
  ["newtext", "newstring", "newstr", "replace", "replacement", "replacementtext"],
  ["newcontent", "content", "filecontent", "body"],
  ["command", "cmd", "shellcommand", "script"],
  ["reason", "explanation", "description", "summary", "purpose"],
  ["replaceall", "all", "global"]
];

const ALIAS_GROUP_BY_KEY = new Map<string, number>();
FIELD_ALIAS_GROUPS.forEach((group, index) => {
  for (const key of group) ALIAS_GROUP_BY_KEY.set(key, index);
});

/** 按 name 识别 AI SDK 错误（跨包实例时 instanceof 不可靠），并穿透 cause / originalError 包装。 */
function matchesErrorName(error: unknown, name: string, seen = new Set<unknown>()): boolean {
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

type ZodLikeSchema = {
  safeParse?: (value: unknown) => { success: boolean; data?: unknown };
};

type JsonSchemaLike = {
  properties?: Record<string, JsonSchemaLike>;
  required?: string[];
  type?: string | string[];
  items?: JsonSchemaLike;
  enum?: unknown[];
  $ref?: string;
  definitions?: Record<string, JsonSchemaLike>;
  anyOf?: JsonSchemaLike[];
  oneOf?: JsonSchemaLike[];
};

type ZodIssueLike = {
  path?: unknown;
  code?: unknown;
  message?: unknown;
  expected?: unknown;
  received?: unknown;
};

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function resolveSchemaNode(schema: JsonSchemaLike | undefined, root?: JsonSchemaLike): JsonSchemaLike | undefined {
  if (!schema) return undefined;
  if (schema.$ref && root?.definitions) {
    const refName = schema.$ref.replace(/^#\/definitions\//, "");
    const target = root.definitions[refName];
    if (target) return resolveSchemaNode(target, root);
  }
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants && variants.length > 0 && !schema.type && !schema.properties && !schema.items) {
    const nonNull = variants.find((entry) => entry.type !== "null");
    if (nonNull) return resolveSchemaNode(nonNull, root);
  }
  return schema;
}

function primaryType(schema: JsonSchemaLike | undefined, root?: JsonSchemaLike): string | undefined {
  const resolved = resolveSchemaNode(schema, root);
  if (!resolved) return undefined;
  const type = resolved.type;
  if (typeof type === "string") return type;
  if (Array.isArray(type)) return type.find((entry) => entry !== "null");
  if (resolved.properties) return "object";
  if (resolved.items) return "array";
  return undefined;
}

/** 值是否可能是该字段的合法取值（只做粗粒度类型判断，用来避免把 filePath 误填进 newContent）。 */
function valueFitsSchemaType(value: unknown, schema: JsonSchemaLike | undefined, root?: JsonSchemaLike): boolean {
  const resolved = resolveSchemaNode(schema, root);
  const type = primaryType(resolved, root);
  if (!type) return true;
  if (value === null) return true;
  if (type === "string") return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
  if (type === "number" || type === "integer") return typeof value === "number" || (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)));
  if (type === "boolean") return typeof value === "boolean" || value === "true" || value === "false";
  if (type === "array") {
    if (Array.isArray(value)) return true;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) return true;
    }
    return valueFitsSchemaType(value, resolved?.items, root);
  }
  if (type === "object") return (typeof value === "object" && value !== null && !Array.isArray(value)) || typeof value === "string";
  return true;
}

/** 0 = 不匹配；3 = 归一化后同名；2.5 = 明确同义字段组；2 = 名称互为子串（content → newContent 这类漂移）。 */
function keyMatchScore(providedKey: string, targetKey: string): number {
  const provided = normalizeKey(providedKey);
  const target = normalizeKey(targetKey);
  if (!provided || !target) return 0;
  if (provided === target) return 3;
  const providedGroup = ALIAS_GROUP_BY_KEY.get(provided);
  if (providedGroup !== undefined && providedGroup === ALIAS_GROUP_BY_KEY.get(target)) return 2.5;
  if (provided.length >= 4 && target.length >= 4 && (target.includes(provided) || provided.includes(target))) return 2;
  return 0;
}

/** 字符串感知的 JSON 尾逗号移除器：只移除 `}` / `]` 之前多余的逗号，绝不触碰字符串字面量内部。 */
function stripJsonTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

/** 尽量安全解析工具参数 JSON（兼容 markdown 围栏、尾逗号、双重 JSON 字符串编码）。 */
function parseRawToolArgsObject(rawArgs: unknown): Record<string, unknown> | undefined {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>;
  }
  if (typeof rawArgs !== "string") return undefined;
  const trimmed = rawArgs.trim();
  if (trimmed === "") return {};

  const tryParse = (input: string): unknown => {
    try {
      return JSON.parse(input);
    } catch {
      return undefined;
    }
  };

  let parsed = tryParse(trimmed);
  if (parsed === undefined) {
    const unfenced = trimmed
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    parsed = tryParse(unfenced) ?? tryParse(stripJsonTrailingCommas(unfenced));
  }
  // 某些模型会把参数对象双重序列化成 JSON 字符串："{\"filePath\":\"a.ts\"}"
  if (typeof parsed === "string") {
    const inner = parsed.trim();
    if (inner.startsWith("{") && inner.endsWith("}")) {
      parsed = tryParse(inner) ?? tryParse(stripJsonTrailingCommas(inner));
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  return parsed as Record<string, unknown>;
}

function alignObjectToSchema(
  provided: Record<string, unknown>,
  schema: JsonSchemaLike,
  root: JsonSchemaLike,
  depth = 0
): Record<string, unknown> | undefined {
  if (depth > 4) return provided;
  const resolved = resolveSchemaNode(schema, root);
  const properties = resolved?.properties;
  if (!properties) return provided;
  const propertyKeys = Object.keys(properties);
  if (propertyKeys.length === 0) return provided;
  const required = new Set(resolved.required ?? []);

  const result: Record<string, unknown> = {};
  const used = new Set<string>();
  for (const key of Object.keys(provided)) {
    if (key in properties) {
      result[key] = provided[key];
      used.add(key);
    }
  }

  const missing = propertyKeys
    .filter((key) => !(key in result))
    .sort((a, b) => Number(required.has(b)) - Number(required.has(a)));

  // 一个模型提供的字段能等强匹配多个目标字段（例如 text → aText / bText）时是语义歧义：
  // 宁可整单放弃、把参数结构回灌给模型自己写，也不要把内容塞进猜出来的字段里。
  const unmatchedKeys = Object.keys(provided).filter((key) => !(key in properties));
  for (const key of unmatchedKeys) {
    let best = 0;
    let bestCount = 0;
    for (const target of missing) {
      const score = keyMatchScore(key, target);
      if (score > best) {
        best = score;
        bestCount = 1;
      } else if (score > 0 && score === best) {
        bestCount++;
      }
    }
    if (best > 0 && bestCount > 1) return undefined;
  }

  for (const target of missing) {
    const candidates = unmatchedKeys
      .filter((key) => !used.has(key) && valueFitsSchemaType(provided[key], properties[target], root))
      .map((key) => ({ key, score: keyMatchScore(key, target) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score);
    if (candidates.length === 0) continue;
    // 同样高的匹配有多个 → 存在歧义，宁可交给模型自己改，也不猜
    if (candidates.length > 1 && candidates[0].score === candidates[1].score) continue;
    result[target] = provided[candidates[0].key];
    used.add(candidates[0].key);
  }

  const coerced: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(result)) {
    const next = coerceValue(value, properties[key], root, depth + 1);
    if (next === AMBIGUOUS_REPAIR) return undefined;
    coerced[key] = next;
  }
  return coerced;
}

const AMBIGUOUS_REPAIR = Symbol("ambiguous-repair");

function coerceValue(
  value: unknown,
  schema: JsonSchemaLike | undefined,
  root: JsonSchemaLike,
  depth = 0
): unknown {
  const resolved = resolveSchemaNode(schema, root);
  const type = primaryType(resolved, root);
  if (!type) return value;
  if (type === "string" && typeof value !== "string" && (typeof value === "number" || typeof value === "boolean")) {
    return String(value);
  }
  if ((type === "number" || type === "integer") && typeof value === "string" && value.trim() !== "") {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : value;
  }
  if (type === "boolean" && typeof value === "string") {
    const lowered = value.trim().toLowerCase();
    if (lowered === "true") return true;
    if (lowered === "false") return false;
  }
  if (type === "array") {
    let itemsValue: unknown[] | undefined;
    if (Array.isArray(value)) {
      itemsValue = value;
    } else if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        try {
          const parsed = JSON.parse(stripJsonTrailingCommas(trimmed));
          if (Array.isArray(parsed)) itemsValue = parsed;
        } catch {
          // 保持原值，交给外层校验处理
        }
      }
      if (!itemsValue && valueFitsSchemaType(value, resolved?.items, root)) {
        itemsValue = [value];
      }
    } else if (valueFitsSchemaType(value, resolved?.items, root)) {
      itemsValue = [value];
    }
    if (!itemsValue) return value;
    const out: unknown[] = [];
    for (const item of itemsValue) {
      const next = coerceValue(item, resolved?.items, root, depth + 1);
      if (next === AMBIGUOUS_REPAIR) return AMBIGUOUS_REPAIR;
      out.push(next);
    }
    return out;
  }
  if (type === "object") {
    let obj: Record<string, unknown> | undefined;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      obj = value as Record<string, unknown>;
    } else if (typeof value === "string") {
      obj = parseRawToolArgsObject(value);
    }
    if (!obj) return value;
    if (resolved?.properties) {
      const aligned = alignObjectToSchema(obj, resolved, root, depth);
      if (!aligned) return AMBIGUOUS_REPAIR;
      return aligned;
    }
    return obj;
  }
  return value;
}

function readJsonSchema(parameters: unknown): JsonSchemaLike | undefined {
  const schema = parameters as ZodLikeSchema & JsonSchemaLike;
  if (!schema || typeof schema !== "object") return undefined;
  // 已直接传 JSON Schema 的情况
  if (schema.properties && typeof schema.properties === "object") return schema;
  try {
    // zod → JSON Schema，只用来拿字段名 / 必填项 / 粗粒度类型
    return zodToJsonSchema(parameters as never) as JsonSchemaLike;
  } catch {
    return undefined;
  }
}

/**
 * 把模型写的参数尽量对齐到工具 schema：
 * - 解包 markdown 围栏 / 尾逗号 / 双重 JSON 编码；
 * - 精确同名字段直接保留；
 * - 命名风格漂移（content ↔ new_content ↔ newContent、old_string ↔ oldText）在不产生歧义时改名；
 * - 对嵌套对象与对象数组（如 fs.editFile 的 edits）递归对齐；
 * - 标量/数组/对象做保守类型纠正；
 * - 最终必须通过真实 zod schema 校验才返回，否则返回 undefined（交给模型自我纠正）。
 */
export function repairToolCallArgs(parameters: unknown, rawArgs: unknown): Record<string, unknown> | undefined {
  try {
    const schema = parameters as ZodLikeSchema | undefined;
    if (!schema || typeof schema.safeParse !== "function") return undefined;
    const provided = parseRawToolArgsObject(rawArgs);
    if (!provided) return undefined;
    const jsonSchema = readJsonSchema(parameters);
    if (!jsonSchema?.properties || Object.keys(jsonSchema.properties).length === 0) return undefined;

    const aligned = alignObjectToSchema(provided, jsonSchema, jsonSchema, 0);
    if (!aligned) return undefined;

    const parsed = schema.safeParse(aligned);
    if (!parsed.success) return undefined;
    const data = parsed.data;
    return data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function formatSchemaType(schema: JsonSchemaLike | undefined, root: JsonSchemaLike, depth = 0): string {
  const resolved = resolveSchemaNode(schema, root);
  const type = primaryType(resolved, root) ?? "any";
  if (type === "array" && resolved?.items && depth < 1) {
    const itemType = formatSchemaType(resolved.items, root, depth + 1);
    return `array<${itemType}>`;
  }
  if (type === "object" && resolved?.properties && depth < 2) {
    const req = new Set(resolved.required ?? []);
    const entries = Object.entries(resolved.properties).slice(0, 8).map(([key, prop]) => {
      const propType = primaryType(prop, root) ?? "any";
      return `${key}${req.has(key) ? "" : "?"}: ${propType}`;
    });
    if (entries.length > 0) return `{ ${entries.join(", ")} }`;
  }
  return type;
}

/** 工具参数结构的可读描述，作为纠错指令回灌给模型（包含嵌套数组/对象字段）。 */
export function describeToolArgsSchema(parameters: unknown): string {
  const jsonSchema = readJsonSchema(parameters);
  const properties = jsonSchema?.properties ?? {};
  const required = new Set(jsonSchema?.required ?? []);
  const lines = Object.entries(properties).map(([key, value]) => {
    const type = formatSchemaType(value, jsonSchema ?? {}, 0);
    return `- ${key}: ${type}（${required.has(key) ? "必填" : "可选"}）`;
  });
  return lines.length > 0 ? lines.join("\n") : "（该工具无参数）";
}

interface ExtractedErrorDetails {
  toolName: string;
  rawArgs: string;
  parsedValue?: Record<string, unknown>;
  zodIssues: ZodIssueLike[];
  jsonParseMessage?: string;
  availableTools: string[];
  rawMessage: string;
}

function walkErrorChain(error: unknown): unknown[] {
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

function formatZodIssue(issue: ZodIssueLike): string {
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
function stripVerboseValueDump(message: string): string {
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

function extractErrorDetails(error: unknown): ExtractedErrorDetails {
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

/**
 * 统一管理单个节点内的工具参数自愈预算：
 * - 连续写错达到 `maxConsecutive`（默认 3 次）即止损；
 * - 任一后续步骤正常通过后立即重置连续计数，不误杀长任务；
 * - 同时设置单节点总上限 `maxTotal`（默认 6 次），防止长任务持续抖动。
 */
export class ToolArgSelfRepairTracker {
  private consecutive = 0;
  private total = 0;

  constructor(
    private readonly maxConsecutive = MAX_TOOL_ARG_SELF_REPAIR_ROUNDS,
    private readonly maxTotal = MAX_TOOL_ARG_TOTAL_SELF_REPAIRS
  ) {}

  /** 当前步骤正常结束（未触发工具格式错误）时重置连续失败计数。 */
  recordSuccess(): void {
    this.consecutive = 0;
  }

  /** 尝试消耗一次自愈配额；若超限则直接返回可读失败错误。 */
  tryConsume(error: unknown):
    | { allowed: true; consecutive: number; maxConsecutive: number; total: number; maxTotal: number }
    | { allowed: false; failure: Error } {
    if (this.consecutive >= this.maxConsecutive) {
      return {
        allowed: false,
        failure: describeToolArgSelfRepairFailure(error, this.consecutive, { reason: "consecutive" })
      };
    }
    if (this.total >= this.maxTotal) {
      return {
        allowed: false,
        failure: describeToolArgSelfRepairFailure(error, this.total, { reason: "total" })
      };
    }
    this.consecutive++;
    this.total++;
    return {
      allowed: true,
      consecutive: this.consecutive,
      maxConsecutive: this.maxConsecutive,
      total: this.total,
      maxTotal: this.maxTotal
    };
  }
}
