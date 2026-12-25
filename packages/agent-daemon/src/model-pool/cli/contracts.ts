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

export type CliOutputMode = "claude-json" | "codex-json" | "gemini-json" | "opencode-json" | "kimi-json" | "agy-json" | "antigravity-agentapi" | "raw";
