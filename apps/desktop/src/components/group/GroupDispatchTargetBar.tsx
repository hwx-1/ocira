import React from "react";
import { Users } from "lucide-react";
import {
  describeDispatchTargets,
  pruneDispatchTargets,
  type GroupComposerMode,
  type GroupDispatchCandidate
} from "../../lib/group-dispatch";

/**
 * 统一输入区的「成员多选」条：讨论时只让所选成员回应，立即开工时并行派给所选成员（每人一个独立 worktree）。
 * 纯展示组件（不读全局状态），可直接用 renderToStaticMarkup 断言。
 */
export function GroupDispatchTargetBar({
  members,
  selected,
  mode = "chat",
  coordinatorId,
  disabled,
  onToggle,
  onToggleAll
}: {
  members: GroupDispatchCandidate[];
  selected: string[];
  mode?: GroupComposerMode;
  coordinatorId?: string;
  disabled?: boolean;
  onToggle: (botId: string) => void;
  onToggleAll: () => void;
}) {
  const enabled = members.filter((member) => member.enabled);
  if (enabled.length < 2) return null;
  const current = pruneDispatchTargets(selected, members);
  const currentSet = new Set(current);
  const allSelected = current.length === enabled.length;

  return (
    <div className="mb-2 flex flex-wrap items-center gap-1.5 border-b border-line/45 pb-2 text-[11px] text-fg-muted" role="group" aria-label="参与成员">
      <span className="shrink-0 font-medium text-fg-faint">交给</span>
      <button
        type="button"
        aria-pressed={allSelected}
        disabled={disabled}
        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 transition-colors disabled:opacity-50 ${
          allSelected
            ? "border-fg bg-fg font-medium text-surface"
            : "border-line/70 bg-surface text-fg-muted hover:border-line-strong hover:text-fg"
        }`}
        onClick={onToggleAll}
      >
        <Users size={11} aria-hidden />
        全部成员
      </button>
      {enabled.map((member) => {
        const on = currentSet.has(member.id);
        return (
          <button
            key={member.id}
            type="button"
            aria-pressed={on}
            aria-label={`选择 ${member.name}`}
            disabled={disabled}
            className={`rounded-full border px-2 py-0.5 transition-colors disabled:opacity-50 ${
              on
                ? "border-fg bg-fg font-medium text-surface"
                : "border-line/70 bg-surface text-fg-muted hover:border-line-strong hover:text-fg"
            }`}
            onClick={() => onToggle(member.id)}
          >
            {on ? "✓ " : ""}{member.name}
          </button>
        );
      })}
      <span className="w-full text-[10.5px] text-fg-faint">
        {coordinatorId && (!current.length || current.includes(coordinatorId))
          ? (mode === "task" ? "由总控安排分工和验收" : "由总控回应")
          : describeDispatchTargets(current, members, mode)}
      </span>
    </div>
  );
}
