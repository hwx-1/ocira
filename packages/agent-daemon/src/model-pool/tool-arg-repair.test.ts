import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  MAX_TOOL_ARG_SELF_REPAIR_ROUNDS,
  MAX_TOOL_ARG_TOTAL_SELF_REPAIRS,
  ToolArgSelfRepairTracker,
  buildToolArgSelfRepairMessage,
  describeToolArgSelfRepairFailure,
  describeToolArgsSchema,
  extractToolCallValidationSummary,
  isInvalidToolArgumentsError,
  repairToolCallArgs
} from "./tool-arg-repair.js";

const writeFileSchema = z.object({
  filePath: z.string(),
  newContent: z.string(),
  reason: z.string(),
  root: z.string().optional()
});

const editFileSchema = z.object({
  filePath: z.string(),
  oldText: z.string().optional(),
  newText: z.string().optional(),
  replaceAll: z.boolean().optional(),
  edits: z.array(z.object({
    oldText: z.string(),
    newText: z.string(),
    replaceAll: z.boolean().optional()
  })).optional(),
  reason: z.string().optional().default("局部编辑文件")
});

const invalidArgsError = (toolName: string, toolArgs: string, cause?: unknown, message?: string) =>
  Object.assign(
    new Error(message ?? `Invalid arguments for tool ${toolName}: Type validation failed`),
    {
      name: "AI_InvalidToolArgumentsError",
      toolName,
      toolArgs,
      ...(cause ? { cause } : {})
    }
  );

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

  it("支持 fs.editFile 常见同义别名、嵌套 edits 数组对齐与省略可选 reason", () => {
    expect(repairToolCallArgs(editFileSchema, {
      path: "src/window_state.rs",
      old_string: "let a = 1;",
      new_string: "let a = 2;",
      replace_all: "false"
    })).toEqual({
      filePath: "src/window_state.rs",
      oldText: "let a = 1;",
      newText: "let a = 2;",
      replaceAll: false,
      reason: "局部编辑文件"
    });

    expect(repairToolCallArgs(editFileSchema, {
      filePath: "src/window_state.rs",
      edits: JSON.stringify([{ old_str: "foo", new_str: "bar", replace_all: "true" }])
    })).toEqual({
      filePath: "src/window_state.rs",
      edits: [{ oldText: "foo", newText: "bar", replaceAll: true }],
      reason: "局部编辑文件"
    });
  });

  it("兼容双重 JSON 编码、markdown 围栏与尾逗号，但不破坏字符串内部的逗号", () => {
    const doubleEncoded = JSON.stringify(JSON.stringify({ filePath: "a.ts", newContent: "x, }", reason: "r" }));
    expect(repairToolCallArgs(writeFileSchema, doubleEncoded))
      .toEqual({ filePath: "a.ts", newContent: "x, }", reason: "r" });

    const fencedWithTrailingComma = "```json\n{\"filePath\":\"a.ts\",\"newContent\":\"fn(a, b,)\",\"reason\":\"r\",}\n```";
    expect(repairToolCallArgs(writeFileSchema, fencedWithTrailingComma))
      .toEqual({ filePath: "a.ts", newContent: "fn(a, b,)", reason: "r" });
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

describe("工具参数自愈：错误识别、精准摘要与纠错指令", () => {
  it("按 name 识别 AI_InvalidToolArgumentsError（含 cause 嵌套）", () => {
    expect(isInvalidToolArgumentsError(invalidArgsError("fs.writeFile", "{}"))).toBe(true);
    expect(isInvalidToolArgumentsError(new Error("wrapper", { cause: invalidArgsError("fs.writeFile", "{}") }))).toBe(true);
    expect(isInvalidToolArgumentsError(new Error("普通错误"))).toBe(false);
    expect(isInvalidToolArgumentsError(undefined)).toBe(false);
  });

  it("当参数含超长代码片段时，精准提取 Zod 缺失字段而不被 Value 正文截断（真实事故回归）", () => {
    const hugeCode = "let monitors = vec![monitor(0, 0, 3840, 2160, 1.0)];\n".repeat(40);
    const parsed = writeFileSchema.safeParse({ filePath: "window_state.rs", newContent: hugeCode });
    expect(parsed.success).toBe(false);
    const zodErr = parsed.success ? undefined : parsed.error;
    const rawArgs = JSON.stringify({ filePath: "window_state.rs", newContent: hugeCode });
    const typeValErr = Object.assign(
      new Error(`Type validation failed: Value: ${rawArgs}.\nError message: ${zodErr?.message}`),
      { name: "AI_TypeValidationError", value: { filePath: "window_state.rs", newContent: hugeCode }, cause: zodErr }
    );
    const err = invalidArgsError(
      "fs_writeFile",
      rawArgs,
      typeValErr,
      `Invalid arguments for tool fs_writeFile: ${typeValErr.message}`
    );

    const summary = extractToolCallValidationSummary(err);
    expect(summary).toContain('字段 "reason" 缺失');
    expect(summary).not.toContain("let monitors = vec!");

    const message = buildToolArgSelfRepairMessage({
      error: err,
      tools: { "fs.writeFile": { parameters: writeFileSchema } }
    });
    expect(message).toContain('字段 "reason" 缺失');
    expect(message).toContain("缺少必填字段：reason");
    expect(message).toContain("你提交的字段：filePath, newContent");

    const failure = describeToolArgSelfRepairFailure(err, MAX_TOOL_ARG_SELF_REPAIR_ROUNDS);
    expect(failure.message.length).toBeLessThan(460);
    expect(failure.message).toContain('字段 "reason" 缺失');
  });

  it("即使只有字符串错误（无 cause 对象），也能剥离超长 Value 正文保留 Error message", () => {
    const huge = "x".repeat(1500);
    const err = invalidArgsError(
      "fs_editFile",
      `{"filePath":"a.rs","oldText":"${huge}"}`,
      undefined,
      `Invalid arguments for tool fs_editFile: Type validation failed: Value: {"filePath":"a.rs","oldText":"${huge}"}.\nError message: [{"path":["reason"],"message":"Required"}]`
    );
    const summary = extractToolCallValidationSummary(err);
    expect(summary).toContain("Required");
    expect(summary).not.toContain("x".repeat(200));
  });

  it("JSON 语法解析失败时给出头尾片段与拆分局部编辑提示", () => {
    const truncated = `{"filePath":"a.rs","oldText":"${"line();\n".repeat(100)}`;
    const jsonErr = Object.assign(new Error("Unexpected end of JSON input"), { name: "AI_JSONParseError" });
    const err = invalidArgsError("fs_editFile", truncated, jsonErr, "Invalid arguments for tool fs_editFile: JSON parsing failed");
    const message = buildToolArgSelfRepairMessage({
      error: err,
      tools: { "fs.editFile": { parameters: editFileSchema } }
    });
    expect(message).toContain("JSON 解析失败");
    expect(message).toContain("拆分为多次较小的局部替换");
    expect(message).toContain("edits: array<{ oldText: string, newText: string, replaceAll?: boolean }>（可选）");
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
    expect(message).toContain("未定义字段（请改名或移除）：content");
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
    expect(MAX_TOOL_ARG_TOTAL_SELF_REPAIRS).toBeGreaterThanOrEqual(MAX_TOOL_ARG_SELF_REPAIR_ROUNDS);
  });

  it("ToolArgSelfRepairTracker 在步骤成功后重置连续计数，同时保留单节点总上限", () => {
    const tracker = new ToolArgSelfRepairTracker(2, 4);
    const err = invalidArgsError("fs.writeFile", "{}");
    expect(tracker.tryConsume(err)).toMatchObject({ allowed: true, consecutive: 1, total: 1 });
    expect(tracker.tryConsume(err)).toMatchObject({ allowed: true, consecutive: 2, total: 2 });
    // 正常完成后清零连续计数，允许后续步骤再遇到偶发拼写失误
    tracker.recordSuccess();
    expect(tracker.tryConsume(err)).toMatchObject({ allowed: true, consecutive: 1, total: 3 });
    expect(tracker.tryConsume(err)).toMatchObject({ allowed: true, consecutive: 2, total: 4 });
    tracker.recordSuccess();
    const blocked = tracker.tryConsume(err);
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) expect(blocked.failure.message).toContain("累计 4 次");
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
