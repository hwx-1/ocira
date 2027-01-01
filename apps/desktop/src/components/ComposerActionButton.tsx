import React from "react";
import { ArrowUp, AudioLines, Loader2, Mic, Square } from "lucide-react";
import type { ComposerAction } from "../lib/composer-control";

export interface ComposerActionButtonProps {
  action: ComposerAction;
  /** 无障碍名称（缺省同时作为 title）：随三态切换 */
  label: string;
  /** 悬停提示（需要与 aria-label 不同措辞时传入） */
  title?: string;
  onClick: () => void;
}

/**
 * 输入区右下角的三合一操作键（发送 / 停止生成 / 录音识别是同一个按钮）：
 * - data-state="idle"：↑ 发送（无内容时为麦克风，承担工具栏里唯一的语音入口）
 * - data-state="streaming"：■ 停止生成
 * - data-state="recording"：波形（录音中，点击停止录音）；语音准备 / 识别中显示 spinner 并禁用
 * 视觉规格集中在 .oc-action-btn 与 --oc-action-* 变量（styles/codex.css、styles/desktop.css）。
 */
export function ComposerActionButton({ action, label, title, onClick }: ComposerActionButtonProps) {
  return (
    <button
      type="button"
      className="oc-action-btn"
      data-state={action.state}
      data-icon={action.icon}
      data-voice-entry={action.voice ? "true" : undefined}
      aria-label={label}
      title={title ?? label}
      aria-busy={action.busy ? "true" : undefined}
      aria-pressed={action.state === "recording" ? "true" : undefined}
      disabled={action.disabled}
      onClick={onClick}
    >
      {action.icon === "stop" ? (
        <Square size={14} fill="currentColor" aria-hidden />
      ) : action.icon === "waveform" ? (
        <AudioLines size={18} aria-hidden />
      ) : action.icon === "mic" ? (
        <Mic size={18} aria-hidden />
      ) : action.icon === "spinner" ? (
        <Loader2 size={18} className="animate-spin" aria-hidden />
      ) : (
        <ArrowUp size={18} aria-hidden />
      )}
    </button>
  );
}
