import { describe, expect, it } from "vitest";
import { StreamContinuationCapture } from "./stream-continuation.js";

const REASON = "该工具调用因自身参数校验失败，未被执行。";

it("并行工具按请求顺序归档，常规收尾不补造缺失的结果", () => {
  for (const complete of [true, false]) {
    const capture = new StreamContinuationCapture();
    for (const id of ["slow", "fast", "last"]) capture.addCall(id, "fs_readFile", { filePath: id });
    capture.addResult("fast", "fs_readFile", "b");
    capture.addResult("last", "fs_readFile", "c");
    if (complete) capture.addResult("slow", "fs_readFile", "a");
    capture.finishStep();
    const parts = capture.messages[1].content as Array<{ toolCallId: string; result: string }>;
    const expected = [["slow", "a"], ["fast", "b"], ["last", "c"]];
    expect(parts.map(part => [part.toolCallId, part.result])).toEqual(complete ? expected : expected.slice(1));
    expect(capture.safe).toBe(complete);
  }
});

describe("异常中断时的步骤收尾", () => {
  it("已拿到结果的调用原样保留，未拿到结果的调用补一条「未执行」结果", () => {
    const capture = new StreamContinuationCapture();
    capture.addText("先读配置再写入。");
    capture.addCall("c1", "read_file", { path: "a" });
    capture.addCall("c2", "write_file", { path: "b" });
    capture.addResult("c1", "read_file", "file content");

    const messages = capture.closeUnfinishedStep(REASON);
    expect(messages.map((m) => m.role)).toEqual(["assistant", "tool"]);
    const assistant = messages[0].content as Array<{ type: string; toolCallId?: string }>;
    expect(assistant[0]).toMatchObject({ type: "text", text: "先读配置再写入。" });
    expect(assistant.filter((part) => part.type === "tool-call").map((part) => part.toolCallId)).toEqual(["c1", "c2"]);
    const toolContent = messages[1].content as Array<{ toolCallId: string; result: unknown }>;
    expect(toolContent).toHaveLength(2);
    expect(toolContent[0]).toMatchObject({ toolCallId: "c1", result: "file content" });
    expect(toolContent[1]).toMatchObject({ toolCallId: "c2", result: { isError: true, error: REASON } });
  });

  it("收尾后状态被清空，不会把同一步内容重复带进下一步", () => {
    const capture = new StreamContinuationCapture();
    capture.addCall("c1", "read_file", {});
    capture.closeUnfinishedStep(REASON);
    expect(capture.closeUnfinishedStep(REASON)).toEqual([]);
    expect(capture.messages).toEqual([]);
  });

  it("结果与调用的工具名不一致时宁可标「未执行」，也不把别的工具结果张冠李戴", () => {
    const capture = new StreamContinuationCapture();
    capture.addCall("c1", "write_file", {});
    capture.addResult("c1", "read_file", "file content");
    const messages = capture.closeUnfinishedStep(REASON);
    const toolContent = messages[1].content as Array<{ toolCallId: string; result: unknown }>;
    expect(toolContent[0]).toMatchObject({ toolCallId: "c1", toolName: "write_file", result: { isError: true, error: REASON } });
  });

  it("重复的 toolCallId 无法构成合法序列时宁可返回空，也不伪造结果", () => {
    const capture = new StreamContinuationCapture();
    capture.addCall("dup", "read_file", {});
    capture.addCall("dup", "write_file", {});
    expect(capture.closeUnfinishedStep(REASON)).toEqual([]);
    expect(capture.safe).toBe(false);
  });

  it("只有正文没有工具调用时只产出一条 assistant 消息", () => {
    const capture = new StreamContinuationCapture();
    capture.addText("我正在分析。");
    const messages = capture.closeUnfinishedStep(REASON);
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("assistant");
    expect(messages[0].content).toEqual([{ type: "text", text: "我正在分析。" }]);
  });

  it("没有任何内容时不产出消息（不会给对话塞空 assistant）", () => {
    const capture = new StreamContinuationCapture();
    expect(capture.closeUnfinishedStep(REASON)).toEqual([]);
  });

  it("超长工具结果在收尾时同样被裁剪，避免异常重试把上下文撑爆", () => {
    const capture = new StreamContinuationCapture();
    capture.addCall("c1", "read_file", {});
    capture.addResult("c1", "read_file", "x".repeat(40_000));
    const messages = capture.closeUnfinishedStep(REASON);
    const toolContent = messages[1].content as Array<{ result: string }>;
    expect(toolContent[0].result.length).toBeLessThan(40_000);
    expect(toolContent[0].result).toContain("工具结果过长");
  });
});

describe("工具回执在上下文预算之前保留执行语义", () => {
  it.each(["pending", "awaiting_approval", "waiting_for_user", "rejected", "denied"])(
    "%s 的审批和反馈在常规与异常收尾时均原样保留", status => {
      for (const size of [16, 50_000]) {
        const receipt = { status, message: "保留".repeat(size) };
        for (const result of [receipt, JSON.stringify(receipt)]) {
          const capture = new StreamContinuationCapture();
          capture.addCall("c1", "fs_editFile", {});
          capture.addResult("c1", "fs_editFile", result);
          capture.finishStep();
          expect(capture.safe).toBe(true);
          const parts = capture.messages[1].content as Array<{ result: unknown }>;
          expect(parts[0].result).toBe(result);
          capture.addCall("c2", "fs_editFile", {});
          capture.addResult("c2", "fs_editFile", result);
          const closed = capture.closeUnfinishedStep(REASON);
          expect((closed[1].content as Array<{ result: unknown }>)[0].result).toBe(result);
        }
      }
    }
  );

  it("超过传输上限的日志在两个截取点之间记录的失败状态不能丢失", () => {
    const receipt = { stdout: "A".repeat(30_000), exitCode: 9, error: "校验出错", status: "failed", stderr: "Z".repeat(30_000) };
    for (const result of [receipt, JSON.stringify(receipt)]) {
      const capture = new StreamContinuationCapture();
      capture.addCall("c1", "pty_execCommand", {});
      capture.addResult("c1", "pty_execCommand", result);
      capture.finishStep();
      const parts = capture.messages[1].content as Array<{ result: unknown }>;
      const projected = typeof result === "string" ? JSON.parse(String(parts[0].result)) : parts[0].result;
      expect(projected).toMatchObject({
        truncated: true, exitCode: 9, status: "failed", error: "校验出错",
        preview: expect.stringMatching(/勿重放.*AAAA.*ZZZZ/s)
      });
      expect(JSON.stringify(projected).length).toBeLessThan(36_000);
    }
  });
});
