import type { CoreMessage } from "ai";

const MAX_CAPTURED_TOOL_RESULT_CHARS = 36_000;

function boundToolResult(result: unknown): unknown {
  if (typeof result === "string") {
    if (result.length <= MAX_CAPTURED_TOOL_RESULT_CHARS) return result;
    return `${result.slice(0, 14_000)}\n…[工具结果过长，已省略中间 ${result.length - 28_000} 字符]…\n${result.slice(-14_000)}`;
  }
  try {
    const serialized = JSON.stringify(result);
    if (!serialized || serialized.length <= MAX_CAPTURED_TOOL_RESULT_CHARS) return result;
    return {
      truncated: true,
      originalLength: serialized.length,
      preview: `${serialized.slice(0, 14_000)}\n…[工具结果过长，已省略中间 ${serialized.length - 28_000} 字符]…\n${serialized.slice(-14_000)}`
    };
  } catch {
    return result;
  }
}

/** Reconstruct completed model/tool turns without ever executing a tool twice. */
export class StreamContinuationCapture {
  private text = "";
  private calls: Array<{ type: "tool-call"; toolCallId: string; toolName: string; args: unknown }> = [];
  private results: Array<{ type: "tool-result"; toolCallId: string; toolName: string; result: unknown }> = [];
  readonly messages: CoreMessage[] = [];
  lastText = "";
  lastStepHadTools = false;
  safe = true;

  addText(text: string) { this.text += text; }
  addCall(id: unknown, name: unknown, args: unknown) {
    if (typeof id !== "string" || typeof name !== "string") { this.safe = false; return; }
    this.calls.push({ type: "tool-call", toolCallId: id, toolName: name, args });
  }
  addResult(id: unknown, name: unknown, result: unknown) {
    if (typeof id !== "string" || typeof name !== "string") { this.safe = false; return; }
    this.results.push({ type: "tool-result", toolCallId: id, toolName: name, result: boundToolResult(result) });
  }
  /**
   * 异常中断（例如某个工具调用参数校验失败）时关闭当前步：
   * - 已经执行完并拿到结果的调用原样保留（不重放，避免重复副作用）；
   * - 还没拿到结果的调用补一条「未执行」的工具结果，让 tool-call / tool-result 成对、消息序列合法。
   * 重复的 toolCallId 无法构成合法序列时返回空数组（宁可丢掉这一步，也不能伪造结果）。
   */
  closeUnfinishedStep(unexecutedReason: string): CoreMessage[] {
    const calls = this.calls;
    const results = this.results;
    const text = this.text;
    this.text = "";
    this.calls = [];
    this.results = [];
    const callIds = new Set(calls.map((call) => call.toolCallId));
    const duplicated = callIds.size !== calls.length || new Set(results.map((r) => r.toolCallId)).size !== results.length;
    if (duplicated) {
      this.safe = false;
      return [];
    }
    const resultsById = new Map(results.map((result) => [result.toolCallId, result]));
    const messages: CoreMessage[] = [];
    const content = [
      ...(text ? [{ type: "text" as const, text }] : []),
      ...calls
    ];
    if (content.length) messages.push({ role: "assistant", content });
    const toolResults = calls.map((call) => {
      const existing = resultsById.get(call.toolCallId);
      if (existing && existing.toolName === call.toolName) return existing;
      return {
        type: "tool-result" as const,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        result: { isError: true, error: unexecutedReason }
      };
    });
    if (toolResults.length) messages.push({ role: "tool", content: toolResults });
    return messages;
  }

  finishStep(force = false, replacement?: string) {
    if (replacement !== undefined) this.text = replacement;
    if (!this.text && !this.calls.length && !this.results.length) {
      if (force) { this.lastText = ""; this.lastStepHadTools = false; }
      return;
    }
    this.lastText = this.text;
    this.lastStepHadTools = this.calls.length > 0;
    const calls = this.calls;
    const results = this.results;
    const ids = new Set(calls.map((call) => call.toolCallId));
    if (ids.size !== calls.length || results.length !== calls.length ||
        results.some((result) => !ids.has(result.toolCallId) || calls.find((call) => call.toolCallId === result.toolCallId)?.toolName !== result.toolName) ||
        new Set(results.map((result) => result.toolCallId)).size !== results.length) this.safe = false;
    const content = [
      ...(this.text ? [{ type: "text" as const, text: this.text }] : []),
      ...calls
    ];
    if (content.length) this.messages.push({ role: "assistant", content });
    if (results.length) this.messages.push({ role: "tool", content: results });
    this.text = "";
    this.calls = [];
    this.results = [];
  }
}
