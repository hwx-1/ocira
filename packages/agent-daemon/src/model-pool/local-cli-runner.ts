import { spawn } from "node:child_process";
import os from "node:os";
import type { LocalCliKind } from "@myagent/protocol-sdk";

/**
 * 本机 Agent CLI headless 执行器：以非交互模式调用用户电脑上已安装的
 * Claude Code / Codex / Gemini CLI，复用其自身登录态与订阅，把输出转成统一流。
 *
 * 只做纯文本对话生成，不开放 CLI 自带的文件/终端工具（各 CLI 的 headless
 * 默认策略 + 平台侧沙箱审批仍是本地执行的唯一通道）。
 */

export interface LocalCliMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LocalCliRunParams {
  cliKind: LocalCliKind;
  cliPath: string;
  /** "default" / 空 → 沿用 CLI 自身配置的默认模型 */
  model?: string;
  system?: string;
  messages: LocalCliMessage[];
  abortSignal?: AbortSignal;
  cwd?: string;
}

export interface LocalCliStreamResult {
  textStream: AsyncIterable<string>;
  usage: Promise<{ promptTokens: number; completionTokens: number }>;
}

function buildPrompt(params: LocalCliRunParams): { prompt: string; systemText: string } {
  const nonSystem = params.messages.filter((m) => m.role !== "system");
  const systemParts = [
    params.system,
    ...params.messages.filter((m) => m.role === "system").map((m) => m.content)
  ].filter(Boolean);

  let prompt: string;
  if (nonSystem.length === 1 && nonSystem[0].role === "user") {
    prompt = nonSystem[0].content;
  } else {
    prompt =
      "以下是此前对话记录，请以助手身份直接回复最后一条用户消息，不要复述记录：\n\n" +
      nonSystem.map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.content}`).join("\n\n");
  }
  return { prompt, systemText: systemParts.join("\n\n") };
}

function buildCommand(params: LocalCliRunParams): { args: string[]; mode: "claude-json" | "codex-json" | "raw"; stdin?: string } {
  const { prompt, systemText } = buildPrompt(params);
  const model = params.model?.trim();
  const useModel = model && model !== "default" && model !== "auto";

  if (params.cliKind === "claude-code") {
    const args = ["-p", prompt, "--output-format", "stream-json", "--verbose"];
    if (systemText) args.push("--append-system-prompt", systemText);
    if (useModel) args.push("--model", model);
    return { args, mode: "claude-json" };
  }
  if (params.cliKind === "codex") {
    const fullPrompt = systemText ? `${systemText}\n\n${prompt}` : prompt;
    const args = ["exec", "--json", "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only"];
    if (useModel) args.push("-m", model);
    // Bot 历史和系统提示可能很长，也不应出现在进程参数里。
    args.push("-");
    return { args, mode: "codex-json", stdin: fullPrompt };
  }
  if (params.cliKind === "openclaw") {
    const fullPrompt = systemText ? `${systemText}\n\n${prompt}` : prompt;
    const args = ["agent", "--message", fullPrompt];
    if (useModel) args.push("--model", model);
    return { args, mode: "raw" };
  }
  if (params.cliKind === "opencode") {
    const fullPrompt = systemText ? `${systemText}\n\n${prompt}` : prompt;
    const args = ["run", fullPrompt];
    if (useModel) args.push("-m", model);
    return { args, mode: "raw" };
  }
  // gemini-cli：-p 非交互模式，stdout 即回复文本
  const fullPrompt = systemText ? `${systemText}\n\n${prompt}` : prompt;
  const args = ["-p", fullPrompt];
  if (useModel) args.push("-m", model);
  return { args, mode: "raw" };
}

export function runLocalCliStream(params: LocalCliRunParams): LocalCliStreamResult {
  const { args, mode, stdin } = buildCommand(params);
  const child = spawn(params.cliPath, args, {
    cwd: params.cwd || os.homedir(),
    env: process.env,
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
        return null; // 非 JSON 日志行忽略
      }
      if (mode === "claude-json") {
        if (evt.type === "assistant" && Array.isArray(evt.message?.content)) {
          const texts = evt.message.content
            .filter((c: any) => c?.type === "text" && typeof c.text === "string")
            .map((c: any) => c.text);
          return texts.length > 0 ? texts.join("") + "\n" : null;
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
          if (evt.is_error) runError = evt.result || "Claude Code 返回错误";
        }
        return null;
      }
      // codex-json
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

      // claude 只发 result 不发 assistant 消息时兜底输出 result 文本
      if (!emittedAny && mode === "claude-json" && claudeResultText.trim() && !runError) {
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
