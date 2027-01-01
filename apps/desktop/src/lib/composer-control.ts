import type { VoiceState } from "./voice";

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

// ---------- 三合一操作键（发送 / 停止生成 / 语音识别） ----------

/** 按钮的三种视觉状态（data-state） */
export type ComposerActionState = "idle" | "streaming" | "recording";

/** 按钮内的图标形态：三态之下再细分「是否能发、是否在语音流程中」 */
export type ComposerActionIcon = "send" | "stop" | "waveform" | "mic" | "spinner";

export interface ComposerActionInput {
  /** 任务执行中（followUp 且 running）→ streaming：按钮变为「停止生成」 */
  busy: boolean;
  /** 语音能力层（lib/voice）的当前状态 */
  voice: VoiceState;
  /** 当前允许发送（有草稿且权限 / 模型 / 附件都就绪） */
  canSend: boolean;
  submitting: boolean;
  /** 输入区有内容或附件 */
  hasDraft: boolean;
  /** 整个输入区被禁用 */
  locked?: boolean;
}

export interface ComposerAction {
  state: ComposerActionState;
  icon: ComposerActionIcon;
  disabled: boolean;
  /** 该按钮此刻承担语音入口 / 语音交互进行中（工具栏里唯一的语音入口） */
  voice: boolean;
  /** 语音识别或提交进行中（aria-busy） */
  busy: boolean;
}

/**
 * 三合一操作键的状态推导（纯函数，便于逐态覆盖）：
 * - recording：录音中（波形，点击停止录音并识别）与语音准备 / 识别中（spinner，禁用）；
 * - streaming：任务执行中（■ 停止生成）；
 * - idle：有内容 → ↑ 发送（不可发送时置灰禁用）；无内容 → 同一按钮承担唯一的语音入口（麦克风）。
 */
export function composerAction(input: ComposerActionInput): ComposerAction {
  const { busy, voice, canSend, submitting, hasDraft, locked } = input;
  if (voice === "recording") {
    return { state: "recording", icon: "waveform", disabled: false, voice: true, busy: false };
  }
  if (voice === "starting" || voice === "transcribing") {
    return { state: "recording", icon: "spinner", disabled: true, voice: true, busy: true };
  }
  if (busy) {
    return { state: "streaming", icon: "stop", disabled: Boolean(locked), voice: false, busy: false };
  }
  if (!hasDraft) {
    // 没有可发送内容：不置灰，同一个按钮就是语音入口（点一下开始录音）
    return { state: "idle", icon: "mic", disabled: Boolean(locked), voice: true, busy: submitting };
  }
  return {
    state: "idle",
    icon: submitting ? "spinner" : "send",
    disabled: !canSend,
    voice: false,
    busy: submitting
  };
}
