import { ArrowUp, AtSign, Loader2, MessagesSquare, Slash, Square, Users, Zap } from "lucide-react";
import type { ReactNode } from "react";

export function GroupComposerActions({ task, effectiveTask, autoSwitched, coordinator, automatic, saving, canMention, canPick,
  picking, selected, busy, stoppingPlan = false, canStopPlan = false, disabled, empty, permissions,
  onMode, onAuto, onPick, onInsert, onStopPlan, onSend }: {
  task: boolean; effectiveTask?: boolean; autoSwitched?: boolean;
  coordinator: boolean; automatic: boolean; saving: boolean;
  canMention: boolean; canPick: boolean; picking: boolean; selected: number;
  busy: boolean; stoppingPlan?: boolean; canStopPlan?: boolean; disabled: boolean; empty: boolean; permissions: ReactNode;
  onMode: () => void; onAuto: () => void; onPick: () => void;
  onInsert: (trigger: "@" | "/") => void; onStopPlan?: () => void; onSend: () => void;
}) {
  const activeTask = effectiveTask ?? task;
  const locked = busy || stoppingPlan;
  const modeLabel = activeTask ? "立即开工" : "群内讨论";
  const modeTitle = autoSwitched ? modeLabel + " · 自动识别"
    : task ? "切换为群内讨论" : coordinator ? "立即开工，由总控分工" : "立即开工，直接派给成员";
  const sendTitle = activeTask ? "发送执行指令" : "发送讨论消息";
  return <div className="gc-actions">
    <div className="gc-actions-tools">
      <button type="button" className="gc-icon" title="提及成员" aria-label="提及成员"
        disabled={disabled || locked || !canMention} onClick={() => onInsert("@")}><AtSign size={17} /></button>
      <button type="button" className="gc-icon" title="调用技能" aria-label="调用技能"
        disabled={disabled || locked} onClick={() => onInsert("/")}><Slash size={16} /></button>
      <button type="button" className="gc-send-mode" aria-label="立即开工" aria-pressed={activeTask}
        title={modeTitle} disabled={disabled || locked}
        onClick={onMode}>{activeTask ? <Zap size={14} /> : <MessagesSquare size={14} />}
        {modeLabel}
      </button>
      {canPick && <button type="button" className="gc-pick" aria-expanded={picking} disabled={disabled || locked}
        title={picking ? "清空并关闭成员选择" : "选择参与讨论或执行任务的成员"} onClick={onPick}>
        <Users size={15} />{selected ? "成员 " + selected : "成员"}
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
      <button className="gc-send" type="button" disabled={empty || locked || disabled}
        title={sendTitle} aria-label="发送消息"
        aria-busy={busy || undefined}
        onMouseDown={event => event.preventDefault()} onClick={onSend}>
        {busy ? <Loader2 size={17} className="animate-spin" aria-hidden /> : <ArrowUp size={20} aria-hidden />}
      </button>
    </div>
  </div>;
}
