export type ComposerControl = "send" | "stop";

export interface ComposerControlInput {
  /** 是否有进行中的对话/任务（执行中） */
  busy: boolean;
  /** 执行中是否允许排队追加（false = 执行中禁止追加，只能停止） */
  allowQueue: boolean;
  /** 输入框里是否有可发送的内容（文本或附件） */
  hasDraft: boolean;
  /** 发送是否被其它原因阻断（模型不可用、附件解析中、未连接等） */
  sendBlocked: boolean;
}

/**
 * 发送键与停止键合并成 Codex 风格的单个按钮：
 * - 空闲：显示发送键，点击直接发送
 * - 执行中：显示停止键；仅当允许排队且输入框里有内容时，才切换为发送键（把追问加入等待队列）
 */
export function composerControl({
  busy,
  allowQueue,
  hasDraft,
  sendBlocked
}: ComposerControlInput): ComposerControl {
  if (!busy) return "send";
  if (allowQueue && hasDraft && !sendBlocked) return "send";
  return "stop";
}
