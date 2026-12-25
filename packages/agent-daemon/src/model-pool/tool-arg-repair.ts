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
import { alignObjectToSchema } from "./tool-repair/normalize.js";
import { type ZodLikeSchema, readJsonSchema } from "./tool-repair/schema.js";
import { describeToolArgSelfRepairFailure } from "./tool-repair/diagnostics.js";
import { parseRawToolArgsObject } from "./tool-repair/parse.js";

/** 连续因为「工具调用写错」触发自动纠错的最大轮数（任一后续步骤正常即清零）。 */
export const MAX_TOOL_ARG_SELF_REPAIR_ROUNDS = 3;

/** 单个节点全生命周期内允许自动纠错的总次数上限（防止长任务反复写错无限空转）。 */
export const MAX_TOOL_ARG_TOTAL_SELF_REPAIRS = 6;

/** 某个工具调用因参数校验失败而未被执行时，补进历史里的工具结果说明。 */
export const TOOL_CALL_NOT_EXECUTED_RESULT = "该工具调用因自身参数校验失败，未被执行。";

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
export { isInvalidToolArgumentsError } from "./tool-repair/errors.js";
export { isNoSuchToolError } from "./tool-repair/errors.js";
export { isToolCallJsonParseError } from "./tool-repair/errors.js";
export { isToolCallFormatError } from "./tool-repair/errors.js";
export { describeToolArgsSchema } from "./tool-repair/schema.js";
export { extractToolCallValidationSummary } from "./tool-repair/diagnostics.js";
export { describeToolArgSelfRepairFailure } from "./tool-repair/diagnostics.js";
export { buildToolArgSelfRepairMessage } from "./tool-repair/instructions.js";
export { appendToolArgSelfRepairInstruction } from "./tool-repair/instructions.js";
