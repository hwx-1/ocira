import { timing } from "../context/turn-timing.js";
import { spawn } from "node:child_process";
import os from "node:os";
import type { LocalCliRunParams, LocalCliStreamResult } from "./cli/contracts.js";
import { buildLocalCliCommand } from "./cli/command.js";
import { runAntigravityAgentApi } from "./cli/agent-api.js";
import { localCliEnv } from "./local-agents/discovery.js";

export function runLocalCliStream(params: LocalCliRunParams): LocalCliStreamResult {
  const { args, mode, stdin } = buildLocalCliCommand(params);
  // A local CLI is opaque: count the process, never infer its internal model turns.
  timing()?.call();
  timing()?.attempt();
  if (mode === "antigravity-agentapi") {
    return runAntigravityAgentApi(params, args);
  }
  if (!params.ephemeral && params.cliKind === "openclaw") {
    const targetSessionId = params.cliSessionId?.trim() || params.ociraSessionId?.trim();
    if (targetSessionId) params.onSessionId?.(targetSessionId);
  }
  const child = spawn(params.cliPath, args, {
    cwd: params.cwd || os.homedir(),
    env: localCliEnv(params.cliPath),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });

  // 启动后立刻监听。路径失效会触发 error，进程也可能在 stdout 消费完之前就关闭。
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  exit.catch(() => undefined);
  child.stdin.on("error", () => { /* CLI 提前退出，保留它返回的具体错误 */ });
  child.stdin.end(stdin);

  let resolveUsage!: (u: { promptTokens: number; completionTokens: number }) => void;
  let rejectUsage!: (err: unknown) => void;
  const usage = new Promise<{ promptTokens: number; completionTokens: number }>((resolve, reject) => {
    resolveUsage = resolve;
    rejectUsage = reject;
  });
  usage.catch(() => undefined);

  const onAbort = () => {
    try {
      child.kill("SIGTERM");
    } catch {
      /* 已退出 */
    }
  };
  if (params.abortSignal) {
    if (params.abortSignal.aborted) onAbort();
    else params.abortSignal.addEventListener("abort", onAbort, { once: true });
  }

  async function* iterate(): AsyncIterable<string> {
    let stderrTail = "";
    let emittedAny = false;
    let finalUsage = { promptTokens: 0, completionTokens: 0 };
    let claudeResultText = "";
    let runError = "";
    let buffer = "";

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
    });

    const handleLine = (line: string): string | null => {
      const trimmed = line.trim();
      if (!trimmed) return null;
      if (mode === "raw") return line + "\n";
      let evt: any;
      try {
        evt = JSON.parse(trimmed);
      } catch {
        return mode === "kimi-json" ? line + "\n" : null; // 非 JSON 日志行忽略（kimi 兼容文本降级）
      }
      if (mode === "agy-json") {
        if (evt?.event === "init" && evt.init?.model && params.model && !["auto", "default"].includes(params.model)
          && evt.init.model !== params.model) {
          throw new Error(`[LocalCLI:antigravity] 实际启动的模型与所选型号 ${params.model} 不一致，请重新扫描`);
        }
        // 中间步骤包含工具事件和思考内容，仅返回终态的最终回复。
        if (evt?.event !== "result" || !evt.result) return null;
        const result = evt.result;
        if (result.status !== "SUCCESS" || result.error) {
          runError = result.error || result.finished_reason || "Antigravity 未完成回复";
          return null;
        }
        if (!params.ephemeral && typeof result.conversation_id === "string" && result.conversation_id.trim()) {
          params.onSessionId?.(result.conversation_id.trim());
        }
        finalUsage = {
          promptTokens: (result.usage?.input_tokens ?? 0) + (result.usage?.cache_read_tokens ?? 0),
          completionTokens: result.usage?.output_tokens ?? 0
        };
        return typeof result.response === "string" ? result.response : null;
      }
      if (mode === "claude-json" || mode === "kimi-json") {
        if (typeof evt.session_id === "string" && evt.session_id.trim()) {
          params.onSessionId?.(evt.session_id.trim());
        }
        if (evt.type === "assistant" && Array.isArray(evt.message?.content)) {
          const texts = evt.message.content
            .filter((c: any) => c?.type === "text" && typeof c.text === "string")
            .map((c: any) => c.text);
          return texts.length > 0 ? texts.join("") + "\n" : null;
        }
        if (mode === "kimi-json" && typeof evt.content === "string" && evt.role === "assistant") {
          return evt.content + "\n";
        }
        if (mode === "kimi-json" && typeof evt.text === "string" && !evt.is_error) {
          return evt.text + "\n";
        }
        if (evt.type === "result") {
          finalUsage = {
            promptTokens:
              (evt.usage?.input_tokens ?? 0) +
              (evt.usage?.cache_read_input_tokens ?? 0) +
              (evt.usage?.cache_creation_input_tokens ?? 0),
            completionTokens: evt.usage?.output_tokens ?? 0
          };
          if (typeof evt.result === "string") claudeResultText = evt.result;
          if (evt.is_error) runError = evt.result || `${params.cliKind} 返回错误`;
        }
        return null;
      }
      if (mode === "gemini-json") {
        if (typeof evt.session_id === "string" && evt.session_id.trim()) {
          params.onSessionId?.(evt.session_id.trim());
        }
        if (evt.type === "message" && evt.role === "assistant" && typeof evt.content === "string") {
          return evt.content;
        }
        if (evt.type === "result") {
          finalUsage = {
            promptTokens: evt.stats?.input_tokens ?? evt.usage?.input_tokens ?? 0,
            completionTokens: evt.stats?.output_tokens ?? evt.usage?.output_tokens ?? 0
          };
          if (evt.status === "error" || evt.is_error) {
            runError = evt.error?.message || evt.message || "Gemini CLI 返回错误";
          }
        }
        return null;
      }
      if (mode === "opencode-json") {
        const sid = evt.sessionID || evt.session_id;
        if (typeof sid === "string" && sid.trim()) {
          params.onSessionId?.(sid.trim());
        }
        if (evt.type === "text" && evt.part?.type === "text" && typeof evt.part.text === "string") {
          return evt.part.text;
        }
        if (evt.type === "step_finish" && evt.part?.tokens) {
          finalUsage = {
            promptTokens: (evt.part.tokens.input ?? 0) + (evt.part.tokens.cache?.read ?? 0),
            completionTokens: evt.part.tokens.output ?? 0
          };
        }
        if (evt.type === "error") {
          runError = evt.error?.message || evt.message || "OpenCode 返回错误";
        }
        return null;
      }
      // codex-json
      if (evt.type === "thread.started" && typeof evt.thread_id === "string" && evt.thread_id.trim()) {
        params.onSessionId?.(evt.thread_id.trim());
        return null;
      }
      if (evt.type === "item.completed" && evt.item?.type === "agent_message" && typeof evt.item.text === "string") {
        return evt.item.text + "\n";
      }
      if (evt.type === "turn.completed") {
        runError = ""; // 重连成功后忽略中途的临时 error 事件
        finalUsage = {
          promptTokens: evt.usage?.input_tokens ?? 0,
          completionTokens: evt.usage?.output_tokens ?? 0
        };
      }
      if (evt.type === "error" || evt.type === "turn.failed") {
        runError = evt.message || evt.error?.message || "Codex 执行失败";
      }
      return null;
    };

    try {
      child.stdout.setEncoding("utf8");
      for await (const chunk of child.stdout) {
        if (mode === "raw") {
          if (String(chunk).trim()) emittedAny = true;
          yield String(chunk);
          continue;
        }
        buffer += String(chunk);
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          const out = handleLine(line);
          if (out?.trim()) {
            emittedAny = true;
            yield out;
          }
        }
      }
      if (buffer.trim()) {
        const out = handleLine(buffer);
        if (out?.trim()) {
          emittedAny = true;
          yield out;
        }
      }

      const exitCode = await exit;

      // claude / kimi 只发 result 不发 assistant 消息时兜底输出 result 文本
      if (!emittedAny && (mode === "claude-json" || mode === "kimi-json") && claudeResultText.trim() && !runError) {
        emittedAny = true;
        yield claudeResultText;
      }

      if (params.abortSignal?.aborted) {
        // 用户主动取消：正常收尾
      } else if (runError) {
        throw new Error(`[LocalCLI:${params.cliKind}] ${runError}`);
      } else if (!emittedAny || exitCode !== 0) {
        throw new Error(
          `[LocalCLI:${params.cliKind}] 退出码 ${exitCode}${emittedAny ? "" : "，无输出"}。${stderrTail ? `stderr: ${stderrTail.slice(-600)}` : "请检查该 CLI 是否已登录（如 claude / codex login）"}`
        );
      }
      resolveUsage(finalUsage);
    } catch (err) {
      rejectUsage(err);
      onAbort();
      throw err;
    } finally {
      params.abortSignal?.removeEventListener("abort", onAbort);
    }
  }

  return { textStream: iterate(), usage };
}

/** 收集完整文本（探针 / 非流式生成用） */
export async function collectLocalCliText(params: LocalCliRunParams): Promise<{
  text: string;
  usage: { promptTokens: number; completionTokens: number };
}> {
  const result = runLocalCliStream(params);
  let text = "";
  for await (const chunk of result.textStream) text += chunk;
  const usage = await result.usage;
  return { text: text.trim(), usage };
}
export type { LocalCliMessage } from "./cli/contracts.js";
export type { LocalCliRunParams } from "./cli/contracts.js";
export type { LocalCliStreamResult } from "./cli/contracts.js";
export { isAntigravityCli } from "./cli/command.js";
export { buildLocalCliCommand } from "./cli/command.js";
