export type ComposerControl = "send" | "stop";

export interface ComposerControlInput {
  /** 是否有进行中的对话/任务（执行中） */
  busy: boolean;
}

/**
 * 发送键与停止键合并成 Codex 风格的单个按钮：
 * - 空闲（没有进行中的对话）：显示发送键，点击直接发送
 * - 执行中：始终显示停止键，只有鼠标点击这个按钮才会停止当前对话；
 *   此时按 Enter / 发送快捷键不会打断对话，而是把输入内容加入等待队列（由调用方在
 *   执行中仍允许提交来实现）。
 */
export function composerControl({ busy }: ComposerControlInput): ComposerControl {
  return busy ? "stop" : "send";
}
