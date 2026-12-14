/**
 * 工具调用「自愈」纯逻辑。
 *
 * 背景：直连通道（byok / 官方通道）走 AI SDK 的 streamText，模型一旦把工具参数写错
 * （例如 fs.writeFile 传 content 而不是 newContent，或缺必填的 reason），
 * SDK 会抛 AI_InvalidToolArgumentsError，整条流就此中断 —— 节点、甚至整轮任务直接失败，
 * 必须用户再发一条消息才能继续。而第三方进程 Provider 通道对同样的错误是把校验结果作为
 * 工具结果回灌给模型，模型自己改对即可继续。这里把直连通道补齐成同样的自愈能力：
 *
 * 1. `repairToolCallArgs`：对「命名风格漂移 / 同义字段」做确定性修复，且只在修复结果能通过
 *    真实 zod schema 校验时才采用，绝不猜测语义、绝不把错参数执行掉。
 * 2. `buildToolArgSelfRepairMessage`：修不了的时候，把校验错误 + 该工具要求的参数结构回灌给
 *    模型，让它在同一轮内自行重试（由编排器 / 子 Agent 循环执行重试预算）。
 * 3. `appendToolArgSelfRepairInstruction`：把纠错指令安全地接到对话末尾（不产生连续两条 user 消息）。
 *
 * 同样的自愈也覆盖「模型调用了不存在的工具」（AI_NoSuchToolError）：那同样是模型自己写错了
 * 工具名，而不是环境故障。
 */

import { zodToJsonSchema } from "zod-to-json-schema";

/** 同一节点内允许因为「工具参数写错」自我纠正的最大轮数（避免模型反复写错导致死循环）。 */
export const MAX_TOOL_ARG_SELF_REPAIR_ROUNDS = 2;

/** 某个工具调用因参数校验失败而未被执行时，补进历史里的工具结果说明。 */
export const TOOL_CALL_NOT_EXECUTED_RESULT = "该工具调用因自身参数校验失败，未被执行。";

/** 按 name 识别 AI SDK 错误（跨包实例时 instanceof 不可靠），并穿透 cause / originalError 包装。 */
function matchesErrorName(error: unknown, name: string): boolean {
  if (!error || typeof error !== "object") return false;
  const named = error as { name?: unknown; cause?: unknown; originalError?: unknown };
  if (named.name === name) return true;
  return matchesErrorName(named.cause, name) || matchesErrorName(named.originalError, name);
}

/** 识别 AI SDK 的 AI_InvalidToolArgumentsError。 */
export function isInvalidToolArgumentsError(error: unknown): boolean {
  return matchesErrorName(error, "AI_InvalidToolArgumentsError");
}

/** 识别 AI SDK 的 AI_NoSuchToolError（模型调用了不存在的工具）。 */
export function isNoSuchToolError(error: unknown): boolean {
  return matchesErrorName(error, "AI_NoSuchToolError");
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
};

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function primaryType(schema: JsonSchemaLike | undefined): string | undefined {
  if (!schema) return undefined;
  const type = schema.type;
  if (typeof type === "string") return type;
  if (Array.isArray(type)) return type.find((entry) => entry !== "null");
  return undefined;
}

/** 值是否可能是该字段的合法取值（只做粗粒度类型判断，用来避免把 filePath 误填进 newContent）。 */
function valueFitsSchemaType(value: unknown, schema: JsonSchemaLike | undefined): boolean {
  const type = primaryType(schema);
  if (!type) return true;
  if (value === null) return true;
  if (type === "string") return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
  if (type === "number" || type === "integer") return typeof value === "number" || (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)));
  if (type === "boolean") return typeof value === "boolean" || value === "true" || value === "false";
  if (type === "array") return Array.isArray(value) || valueFitsSchemaType(value, schema?.items);
  if (type === "object") return (typeof value === "object" && value !== null && !Array.isArray(value)) || typeof value === "string";
  return true;
}

/** 0 = 不匹配；3 = 归一化后同名；2 = 名称互为子串（content → newContent 这类漂移）。 */
function keyMatchScore(providedKey: string, targetKey: string): number {
  const provided = normalizeKey(providedKey);
  const target = normalizeKey(targetKey);
  if (!provided || !target) return 0;
  if (provided === target) return 3;
  if (provided.length >= 4 && target.length >= 4 && (target.includes(provided) || provided.includes(target))) return 2;
  return 0;
}

function coerceValue(value: unknown, schema: JsonSchemaLike | undefined): unknown {
  const type = primaryType(schema);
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
  if (type === "array" && !Array.isArray(value)) {
    if (valueFitsSchemaType(value, schema?.items)) return [coerceValue(value, schema?.items)];
    return value;
  }
  if (type === "object" && typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      return value;
    }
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
 * - 精确同名字段直接保留；
 * - 命名风格漂移（content ↔ new_content ↔ newContent）在不产生歧义时改名；
 * - 标量/数组/对象做保守类型纠正；
 * - 最终必须通过真实 zod schema 校验才返回，否则返回 undefined（交给模型自我纠正）。
 */
export function repairToolCallArgs(parameters: unknown, rawArgs: unknown): Record<string, unknown> | undefined {
  try {
    const schema = parameters as ZodLikeSchema | undefined;
    if (!schema || typeof schema.safeParse !== "function") return undefined;
    let args: unknown = rawArgs;
    if (typeof args === "string") {
      if (args.trim() === "") args = {};
      else {
        try { args = JSON.parse(args); } catch { return undefined; }
      }
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
    const provided = args as Record<string, unknown>;
    const jsonSchema = readJsonSchema(parameters);
    const properties = jsonSchema?.properties ?? {};
    const propertyKeys = Object.keys(properties);
    if (propertyKeys.length === 0) return undefined;
    const required = new Set(jsonSchema?.required ?? []);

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
    const ambiguousKeys = new Set<string>();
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
      if (best > 0 && bestCount > 1) ambiguousKeys.add(key);
    }
    if (ambiguousKeys.size > 0) return undefined;

    for (const target of missing) {
      const candidates = unmatchedKeys
        .filter((key) => !used.has(key) && valueFitsSchemaType(provided[key], properties[target]))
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
      coerced[key] = coerceValue(value, properties[key]);
    }

    const parsed = schema.safeParse(coerced);
    if (!parsed.success) return undefined;
    const data = parsed.data;
    return data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** 工具参数结构的可读描述，作为纠错指令回灌给模型。 */
export function describeToolArgsSchema(parameters: unknown): string {
  const jsonSchema = readJsonSchema(parameters);
  const properties = jsonSchema?.properties ?? {};
  const required = new Set(jsonSchema?.required ?? []);
  const lines = Object.entries(properties).map(([key, value]) => {
    const type = primaryType(value) ?? "any";
    return `- ${key}: ${type}（${required.has(key) ? "必填" : "可选"}）`;
  });
  return lines.length > 0 ? lines.join("\n") : "（该工具无参数）";
}

/**
 * 自愈预算用尽后对外抛出的最终错误：明确告诉用户 / 编排器「模型反复写错参数」，
 * 而不是给一句看不出所以然的原始校验异常。保留 cause，便于上层继续识别为参数错误。
 */
export function describeToolArgSelfRepairFailure(error: unknown, rounds: number): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(`模型连续 ${rounds} 次提交非法的工具调用（参数或工具名写错），自动纠错未成功：${detail}`, { cause: error });
}

/**
 * 生成回灌给模型的纠错指令：告诉它刚才哪个工具的参数写错了、错在哪、正确的参数结构是什么，
 * 并要求它在同一轮内立刻重试。明确「这是你自己写错了参数」以免模型误判为环境故障而放弃。
 */
export function buildToolArgSelfRepairMessage(params: {
  error: unknown;
  tools?: Record<string, { parameters?: unknown } | undefined>;
}): string {
  const { error } = params;
  const named = (error && typeof error === "object" ? error : {}) as {
    toolName?: unknown;
    toolArgs?: unknown;
    message?: unknown;
    availableTools?: unknown;
  };
  const toolName = typeof named.toolName === "string" ? named.toolName : "";
  const rawArgs = typeof named.toolArgs === "string" ? named.toolArgs : "";
  const errorText = typeof named.message === "string" ? named.message : String(error);
  const noSuchTool = isNoSuchToolError(error);
  const availableTools = Array.from(new Set([
    ...(Array.isArray(named.availableTools) ? named.availableTools.filter((n): n is string => typeof n === "string") : []),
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

  const lines = [
    noSuchTool
      ? "【工具参数自愈】你上一次调用了不存在的工具 —— 这是你自己写错了工具名，不是环境或权限故障。"
      : "【工具参数自愈】你上一次的工具调用被参数校验拦下了 —— 这是你自己写错了参数，不是环境或权限故障。",
    toolName ? `出错工具：${toolName}` : "",
    `${noSuchTool ? "错误信息" : "校验错误"}：${errorText.slice(0, 700)}`,
    rawArgs ? `你提交的参数（可能被截断）：${rawArgs.slice(0, 700)}` : "",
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
