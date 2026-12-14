import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  MAX_TOOL_ARG_SELF_REPAIR_ROUNDS,
  buildToolArgSelfRepairMessage,
  describeToolArgSelfRepairFailure,
  describeToolArgsSchema,
  isInvalidToolArgumentsError,
  repairToolCallArgs
} from "./tool-arg-repair.js";

const writeFileSchema = z.object({
  filePath: z.string(),
  newContent: z.string(),
  reason: z.string(),
  root: z.string().optional()
});

const invalidArgsError = (toolName: string, toolArgs: string) =>
  Object.assign(new Error(`Invalid arguments for tool ${toolName}: Type validation failed`), {
    name: "AI_InvalidToolArgumentsError",
    toolName,
    toolArgs
  });

describe("工具参数自愈：确定性修复", () => {
  it("把 content 这类命名漂移字段改名回 schema 要求的新字段", () => {
    // 真实事故复现：模型对 fs.writeFile 写了 content 而不是 newContent
    const repaired = repairToolCallArgs(
      writeFileSchema,
      JSON.stringify({ filePath: "a.ts", content: "完整内容", reason: "修复滚动位置" })
    );
    expect(repaired).toEqual({ filePath: "a.ts", newContent: "完整内容", reason: "修复滚动位置" });
  });

  it("支持 snake_case 参数与 JSON 对象输入", () => {
    expect(repairToolCallArgs(writeFileSchema, { file_path: "b.ts", new_content: "x", reason: "r" }))
      .toEqual({ filePath: "b.ts", newContent: "x", reason: "r" });
    expect(repairToolCallArgs(writeFileSchema, JSON.stringify({ filePath: "b.ts", newContent: "x", reason: "r" })))
      .toEqual({ filePath: "b.ts", newContent: "x", reason: "r" });
  });

  it("缺必填字段修不了时返回 undefined，交给模型自我纠正", () => {
    // reason 是必填项，模型没写：不能瞎猜，必须回灌让模型自己改
    expect(repairToolCallArgs(writeFileSchema, JSON.stringify({ filePath: "a.ts", content: "x" }))).toBeUndefined();
  });

  it("歧义匹配、非法 JSON、非对象参数都不做猜测", () => {
    const ambiguous = z.object({ aText: z.string().optional(), bText: z.string().optional() });
    expect(repairToolCallArgs(ambiguous, { text: "x" })).toBeUndefined();
    expect(repairToolCallArgs(writeFileSchema, "{不是 JSON")).toBeUndefined();
    expect(repairToolCallArgs(writeFileSchema, '"just a string"')).toBeUndefined();
    expect(repairToolCallArgs(undefined, { filePath: "a.ts" })).toBeUndefined();
  });

  it("对标量与数组做保守类型纠正，且必须通过真实 schema 校验", () => {
    const schema = z.object({ count: z.number(), flag: z.boolean(), tags: z.array(z.string()) });
    expect(repairToolCallArgs(schema, { count: "3", flag: "true", tags: "single" }))
      .toEqual({ count: 3, flag: true, tags: ["single"] });
    expect(repairToolCallArgs(schema, { count: "abc", flag: true, tags: [] })).toBeUndefined();
  });

  it("已正确的参数原样通过，未知字段被 schema 剔除", () => {
    expect(repairToolCallArgs(writeFileSchema, { filePath: "a.ts", newContent: "x", reason: "r", extra: 1 }))
      .toEqual({ filePath: "a.ts", newContent: "x", reason: "r" });
  });
});

describe("工具参数自愈：错误识别与纠错指令", () => {
  it("按 name 识别 AI_InvalidToolArgumentsError（含 cause 嵌套）", () => {
    expect(isInvalidToolArgumentsError(invalidArgsError("fs.writeFile", "{}"))).toBe(true);
    expect(isInvalidToolArgumentsError(new Error("wrapper", { cause: invalidArgsError("fs.writeFile", "{}") }))).toBe(true);
    expect(isInvalidToolArgumentsError(new Error("普通错误"))).toBe(false);
    expect(isInvalidToolArgumentsError(undefined)).toBe(false);
  });

  it("纠错指令说明是模型自己写错了参数，并附上目标工具的参数结构与必填项", () => {
    const message = buildToolArgSelfRepairMessage({
      error: invalidArgsError("fs.writeFile", '{"filePath":"a.ts","content":"x"}'),
      tools: { "fs.writeFile": { parameters: writeFileSchema } }
    });
    expect(message).toContain("工具参数自愈");
    expect(message).toContain("出错工具：fs.writeFile");
    expect(message).toContain("Type validation failed");
    expect(message).toContain("- newContent: string（必填）");
    expect(message).toContain("- root: string（可选）");
    expect(message).toContain("重新调用同一个工具");
  });

  it("工具名带点/下划线差异时仍能取到参数结构，未知工具则降级为纯文字提示", () => {
    expect(describeToolArgsSchema(writeFileSchema)).toContain("filePath: string（必填）");
    const withDots = buildToolArgSelfRepairMessage({
      error: invalidArgsError("fs_writeFile", "{}"),
      tools: { "fs.writeFile": { parameters: writeFileSchema } }
    });
    expect(withDots).toContain("newContent: string（必填）");
    const unknown = buildToolArgSelfRepairMessage({ error: invalidArgsError("mcp_tool", "{}"), tools: {} });
    expect(unknown).toContain("mcp_tool");
    expect(unknown).not.toContain("参数结构");
  });

  it("自愈重试预算是有限值，避免模型反复写错导致死循环", () => {
    expect(MAX_TOOL_ARG_SELF_REPAIR_ROUNDS).toBeGreaterThan(0);
    expect(MAX_TOOL_ARG_SELF_REPAIR_ROUNDS).toBeLessThanOrEqual(3);
  });

  it("预算用尽后的错误说明「模型反复写错参数」，且仍能被识别为参数错误", () => {
    const cause = invalidArgsError("fs.writeFile", "{}");
    const failure = describeToolArgSelfRepairFailure(cause, MAX_TOOL_ARG_SELF_REPAIR_ROUNDS);
    expect(failure.message).toContain("自动纠错未成功");
    expect(failure.message).toContain(`连续 ${MAX_TOOL_ARG_SELF_REPAIR_ROUNDS} 次`);
    expect(failure.message).toContain("Type validation failed");
    expect(isInvalidToolArgumentsError(failure)).toBe(true);
  });
});
