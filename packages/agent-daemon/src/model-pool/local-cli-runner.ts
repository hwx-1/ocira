import { timing } from "./turn-timing.js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
  /** 任务执行节点允许本机 CLI 在指定 cwd 内写入代码（普通纯对话保持只读） */
  allowWrite?: boolean;
  /** 内部探测或结构化规划时为 true，避免写入用户客户端会话列表 */
  ephemeral?: boolean;
  /** Ocira 侧会话 ID，供支持外部指定 session-id 的客户端复用 */
  ociraSessionId?: string;
  /** 续聊时传入本机 CLI 自己的会话/线程 ID（如 Codex thread_id / Claude session_id） */
  cliSessionId?: string;
  /** CLI 返回或新建会话 ID 时回调，便于持久化到对应对话 */
  onSessionId?: (sessionId: string) => void;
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
  const lastUser = [...nonSystem].reverse().find((m) => m.role === "user");
  if (!params.ephemeral && params.cliSessionId && lastUser) {
    // 续聊已知的客户端会话时只传最新一条用户消息，由客户端自身携带历史上下文
    prompt = lastUser.content;
  } else if (nonSystem.length === 1 && nonSystem[0].role === "user") {
    prompt = nonSystem[0].content;
  } else {
    prompt =
      "以下是此前对话记录，请以助手身份直接回复最后一条用户消息，不要复述记录：\n\n" +
      nonSystem.map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.content}`).join("\n\n");
  }
  return { prompt, systemText: systemParts.join("\n\n") };
}

type CliOutputMode = "claude-json" | "codex-json" | "gemini-json" | "opencode-json" | "kimi-json" | "agy-json" | "antigravity-agentapi" | "raw";

export function isAntigravityCli(cliPath: string): boolean {
  return /^agy(?:\.(?:exe|cmd|bat|ps1))?$/i.test(path.basename(cliPath));
}

export function buildLocalCliCommand(params: LocalCliRunParams): { args: string[]; mode: CliOutputMode; stdin?: string } {
  const { prompt, systemText } = buildPrompt(params);
  const model = params.model?.trim();
  const useModel = model && model !== "default" && model !== "auto";
  const resumeId = !params.ephemeral ? params.cliSessionId?.trim() : undefined;

  if (params.cliKind === "claude-code") {
    const args = ["-p", prompt, "--output-format", "stream-json", "--verbose"];
    if (params.ephemeral) args.push("--no-session-persistence");
    else if (resumeId) args.push("--resume", resumeId);
    if (params.allowWrite) args.push("--permission-mode", "acceptEdits");
    if (systemText) args.push("--append-system-prompt", systemText);
    if (useModel) args.push("--model", model);
    return { args, mode: "claude-json" };
  }
  if (params.cliKind === "codex") {
    const fullPrompt = !resumeId && systemText ? `${systemText}\n\n${prompt}` : prompt;
    const args = resumeId
      ? ["exec", "resume", "--json", "--skip-git-repo-check"]
      : ["exec", "--json", "--skip-git-repo-check"];
    if (params.ephemeral) args.push("--ephemeral");
    if (!resumeId) args.push("--sandbox", params.allowWrite ? "workspace-write" : "read-only");
    if (useModel) args.push("-m", model);
    if (resumeId) args.push(resumeId);
    // Bot 历史和系统提示可能很长，也不应出现在进程参数里。
    args.push("-");
    return { args, mode: "codex-json", stdin: fullPrompt };
  }
  if (params.cliKind === "openclaw") {
    const targetSessionId = !params.ephemeral ? (resumeId || params.ociraSessionId?.trim()) : undefined;
    const fullPrompt = !resumeId && systemText ? `${systemText}\n\n${prompt}` : prompt;
    const args = ["agent", "--message", fullPrompt];
    if (targetSessionId) args.push("--session-id", targetSessionId);
    if (useModel) args.push("--model", model);
    return { args, mode: "raw" };
  }
  if (params.cliKind === "opencode") {
    const fullPrompt = !resumeId && systemText ? `${systemText}\n\n${prompt}` : prompt;
    if (!params.ephemeral) {
      const args = ["run", "--format", "json"];
      if (resumeId) args.push("--session", resumeId);
      if (useModel) args.push("-m", model);
      args.push(fullPrompt);
      return { args, mode: "opencode-json" };
    }
    const args = ["run", fullPrompt];
    if (useModel) args.push("-m", model);
    return { args, mode: "raw" };
  }
  if (params.cliKind === "kimi-cli") {
    const fullPrompt = !resumeId && systemText ? `${systemText}\n\n${prompt}` : prompt;
    if (!params.ephemeral) {
      const args = ["-p", fullPrompt, "--output-format", "stream-json"];
      if (resumeId) args.push("--session", resumeId);
      if (useModel) args.push("-m", model);
      return { args, mode: "kimi-json" };
    }
    const args = ["-p", fullPrompt, "--output-format", "text"];
    if (useModel) args.push("-m", model);
    return { args, mode: "raw" };
  }
  if (params.cliKind === "antigravity") {
    if (isAntigravityCli(params.cliPath)) {
      // agy 从管道读取纯文本时自动进入 print 模式，不把 Bot 提示词和历史放进进程参数。
      const args = ["--output-format", "stream-json", "--sandbox", "--disable-slash-commands", "--print-timeout", "120s"];
      if (useModel) args.push("--model", model);
      if (resumeId) args.push("--conversation", resumeId);
      return { args, mode: "agy-json", stdin: !resumeId && systemText ? `${systemText}\n\n${prompt}` : prompt };
    }
    // 兼容桌面端 agentapi。new-conversation 不续接旧会话，须带上完整上下文。
    const history = resumeId ? buildPrompt({ ...params, cliSessionId: undefined }).prompt : prompt;
    const fullPrompt = systemText ? `${systemText}\n\n${history}` : history;
    const entry = path.basename(params.cliPath).replace(/\.(exe|cmd|bat|ps1)$/i, "");
    const args = entry === "agentapi" ? ["new-conversation"] : ["agentapi", "new-conversation"];
    if (useModel) args.push(`--model=${model}`);
    // 提示词放在 `--` 之后，避免以 - 开头的指令被解析成参数
    args.push("--", fullPrompt);
    return { args, mode: "antigravity-agentapi" };
  }
  // gemini-cli：用户对话走 stream-json 以记录并续接 session_id；内部探测保持纯文本
  const fullPrompt = !resumeId && systemText ? `${systemText}\n\n${prompt}` : prompt;
  if (!params.ephemeral) {
    const args = ["-p", fullPrompt, "--output-format", "stream-json"];
    if (resumeId) args.push("--resume", resumeId);
    if (useModel) args.push("-m", model);
    return { args, mode: "gemini-json" };
  }
  const args = ["-p", fullPrompt];
  if (useModel) args.push("-m", model);
  return { args, mode: "raw" };
}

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

/**
 * agentapi 必须连到正在运行的 Antigravity language server：地址与 CSRF token 由 hub 写在
 * 本机发现文件 ~/.gemini/antigravity/daemon/hub_<pid>.json 里，缺任一项都会直接报
 * "ANTIGRAVITY_LS_ADDRESS is not set" / "missing CSRF token"。已显式配置的环境变量优先，不覆盖。
 */
function resolveAntigravityLanguageServerEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) return env;
  const dir = path.join(os.homedir(), ".gemini", "antigravity", "daemon");
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((name) => /^hub_\d+\.json$/.test(name));
  } catch {
    return env;
  }
  // 可能残留已退出的 hub：只认进程仍存活的发现文件
  const hubs = files
    .map((name) => {
      try {
        const hub = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as {
          pid?: number;
          httpPort?: number;
          httpsPort?: number;
          csrfToken?: string;
        };
        if (typeof hub.pid === "number") process.kill(hub.pid, 0);
        return hub;
      } catch {
        return null;
      }
    })
    .filter((hub): hub is NonNullable<typeof hub> => hub !== null);
  const hub = hubs[0];
  if (!hub) return env;
  const port = hub.httpPort ?? hub.httpsPort;
  if (!process.env.ANTIGRAVITY_LS_ADDRESS && port) env.ANTIGRAVITY_LS_ADDRESS = `http://127.0.0.1:${port}`;
  if (!process.env.ANTIGRAVITY_CSRF_TOKEN && hub.csrfToken) env.ANTIGRAVITY_CSRF_TOKEN = hub.csrfToken;
  return env;
}

function runAntigravityAgentApi(params: LocalCliRunParams, args: string[]): LocalCliStreamResult {
  let resolveUsage!: (u: { promptTokens: number; completionTokens: number }) => void;
  let rejectUsage!: (err: unknown) => void;
  const usage = new Promise<{ promptTokens: number; completionTokens: number }>((resolve, reject) => {
    resolveUsage = resolve;
    rejectUsage = reject;
  });
  usage.catch(() => undefined);

  async function* iterate(): AsyncIterable<string> {
    let finalUsage = { promptTokens: 0, completionTokens: 0 };
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = spawn(params.cliPath, args, {
          cwd: params.cwd || os.homedir(),
          env: { ...process.env, ...resolveAntigravityLanguageServerEnv() },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true
        });
        let out = "";
        let errOut = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (c: string) => { out += c; });
        child.stderr.on("data", (c: string) => { errOut = (errOut + c).slice(-1200); });
        child.once("error", reject);
        child.once("close", (code) => {
          if (code !== 0) {
            const detail = errOut || out;
            // 桌面端没起来时 agentapi 只会报缺环境变量，这里补一句可操作的提示
            const hint = detail.includes("ANTIGRAVITY_LS_ADDRESS") ? "（请先启动并登录 Antigravity 桌面端）" : "";
            reject(new Error(`[LocalCLI:antigravity] 退出码 ${code}：${detail}${hint}`));
          } else resolve(out);
        });
      });

      const parsed = JSON.parse(stdout) as {
        error?: string;
        response?: { newConversation?: { conversationId?: string } };
      };
      if (parsed.error) throw new Error(`[LocalCLI:antigravity] ${parsed.error}`);
      const conversationId = parsed.response?.newConversation?.conversationId;
      if (!conversationId) {
        throw new Error("[LocalCLI:antigravity] 未返回 conversationId");
      }
      if (!params.ephemeral) params.onSessionId?.(conversationId);

      const transcriptPath = path.join(
        os.homedir(), ".gemini", "antigravity", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl"
      );
      const deadline = Date.now() + 120_000;
      let replyText = "";
      while (Date.now() < deadline) {
        if (params.abortSignal?.aborted) break;
        if (fs.existsSync(transcriptPath)) {
          const lines = fs.readFileSync(transcriptPath, "utf8").split(/\r?\n/).filter(Boolean);
          for (let i = lines.length - 1; i >= 0; i--) {
            try {
              const evt = JSON.parse(lines[i]) as {
                type?: string;
                status?: string;
                content?: string;
                tool_calls?: unknown[];
                input_tokens?: number;
                cache_read_tokens?: number;
                output_tokens?: number;
              };
              if (evt.type === "PLANNER_RESPONSE" && evt.status === "DONE" && !evt.tool_calls?.length && typeof evt.content === "string" && evt.content.trim()) {
                replyText = evt.content;
                finalUsage = {
                  promptTokens: (evt.input_tokens ?? 0) + (evt.cache_read_tokens ?? 0),
                  completionTokens: evt.output_tokens ?? 0
                };
                break;
              }
            } catch {
              /* 忽略未写完的最后一行 */
            }
          }
          if (replyText) break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!params.abortSignal?.aborted && !replyText.trim()) {
        throw new Error("[LocalCLI:antigravity] 等待 Antigravity 回复超时，请确认 Antigravity 桌面端已登录并运行");
      }
      if (replyText) yield replyText;
      resolveUsage(finalUsage);
    } catch (err) {
      rejectUsage(err);
      throw err;
    }
  }

  return { textStream: iterate(), usage };
}
