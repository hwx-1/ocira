import { ArrowUp, AtSign, ImagePlus, Loader2, MessagesSquare, Slash, Square, Users, Zap } from "lucide-react";
import { GROUP_ATTACHMENT_ERROR_MESSAGES, GROUP_IMAGE_LIMITS } from "@myagent/protocol-sdk";
import type { ReactNode } from "react";

export function GroupComposerActions({ task, effectiveTask, autoSwitched, coordinator, automatic, saving, canMention, canPick,
  picking, selected, busy, stoppingPlan = false, canStopPlan = false, disabled, empty, sendDisabledReason,
  imageCount = 0, imageMax = GROUP_IMAGE_LIMITS.maxImagesPerMessage, uploadingImages = false, permissions,
  onAttachImages, onMode, onAuto, onPick, onInsert, onStopPlan, onSend }: {
  task: boolean; effectiveTask?: boolean; autoSwitched?: boolean;
  coordinator: boolean; automatic: boolean; saving: boolean;
  canMention: boolean; canPick: boolean; picking: boolean; selected: number;
  busy: boolean; stoppingPlan?: boolean; canStopPlan?: boolean; disabled: boolean; empty: boolean;
  sendDisabledReason?: string;
  imageCount?: number; imageMax?: number; uploadingImages?: boolean;
  permissions: ReactNode;
  onAttachImages?: () => void;
  onMode: () => void; onAuto: () => void; onPick: () => void;
  onInsert: (trigger: "@" | "/") => void; onStopPlan?: () => void; onSend: () => void;
}) {
  const activeTask = effectiveTask ?? task;
  const locked = busy || stoppingPlan;
  const imageFull = imageCount >= imageMax;
  const modeLabel = activeTask ? "立即开工" : "群内讨论";
  const modeTitle = autoSwitched ? modeLabel + " · 自动识别"
    : task ? "切换为群内讨论" : coordinator ? "立即开工，由总控分工" : "立即开工，直接派给成员";
  const attachTitle = imageFull
    ? GROUP_ATTACHMENT_ERROR_MESSAGES.too_many_images
    : `添加图片（最多 ${imageMax} 张，支持多选、Ctrl/⌘+V 粘贴或拖入）`;
  const sendTitle = sendDisabledReason || (activeTask ? "发送执行指令" : "发送讨论消息");
  const sendDisabled = empty || locked || disabled || Boolean(sendDisabledReason);
  return <div className="gc-actions">
    <div className="gc-actions-tools">
      {onAttachImages && (
        <button
          type="button"
          className="gc-icon gc-attach-btn relative"
          title={attachTitle}
          aria-label={imageCount > 0 ? `添加图片（已选 ${imageCount}/${imageMax} 张）` : "添加图片"}
          disabled={disabled || locked || imageFull}
          onClick={onAttachImages}
        >
          {uploadingImages ? <Loader2 size={15} className="animate-spin" aria-hidden /> : <ImagePlus size={15} aria-hidden />}
          <span className="gc-tool-label">图片</span>
          {imageCount > 0 && (
            <span className="text-[11px] font-medium tabular-nums text-fg" aria-hidden>{imageCount}</span>
          )}
        </button>
      )}
      <button type="button" className="gc-icon" title="提及成员" aria-label="提及成员"
        disabled={disabled || locked || !canMention} onClick={() => onInsert("@")}>
        <AtSign size={15} aria-hidden />
        <span className="gc-tool-label">提及</span>
      </button>
      <button type="button" className="gc-icon" title="调用技能" aria-label="调用技能"
        disabled={disabled || locked} onClick={() => onInsert("/")}>
        <Slash size={14} aria-hidden />
        <span className="gc-tool-label">技能</span>
      </button>
      <button type="button" className="gc-send-mode" aria-label="立即开工" aria-pressed={activeTask}
        title={modeTitle} disabled={disabled || locked}
        onClick={onMode}>{activeTask ? <Zap size={14} /> : <MessagesSquare size={14} />}
        {modeLabel}
      </button>
      {canPick && <button type="button" className="gc-pick" aria-expanded={picking} disabled={disabled || locked}
        title={picking ? "清空并关闭成员选择" : "选择参与讨论或执行任务的成员"} onClick={onPick}>
        <Users size={14} />{selected ? "成员 " + selected : "成员"}
      </button>}
      {(!activeTask || coordinator) && <button type="button" disabled={saving || disabled || locked} aria-pressed={automatic}
        title={automatic ? "暂停所有群的自动派活与自动开工切换" : "允许所有群在讨论形成结论或发出开工指令时自动派活"}
        className="gc-auto" onClick={onAuto}><i />自动派活</button>}
    </div>
    {permissions}
    <div className="gc-send-group">
      {canStopPlan && (
        <button
          className="gc-stop"
          type="button"
          disabled={disabled || locked || !onStopPlan}
          title="停止计划"
          aria-label="停止计划"
          aria-busy={stoppingPlan || undefined}
          onMouseDown={event => event.preventDefault()}
          onClick={onStopPlan}
        >
          {stoppingPlan ? <Loader2 size={16} className="animate-spin" aria-hidden /> : <Square size={13} fill="currentColor" aria-hidden />}
        </button>
      )}
      <button className="gc-send" type="button" disabled={sendDisabled}
        title={sendTitle} aria-label="发送消息"
        aria-busy={busy || undefined}
        onMouseDown={event => event.preventDefault()} onClick={onSend}>
        {busy ? <Loader2 size={17} className="animate-spin" aria-hidden /> : <ArrowUp size={20} aria-hidden />}
      </button>
    </div>
  </div>;
}
