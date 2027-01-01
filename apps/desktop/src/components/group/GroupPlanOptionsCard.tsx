import React, { useId, useMemo, useState } from "react";
import { ArrowRight, Check, ChevronDown, ChevronUp, ListChecks, Loader2, MessageSquare, Zap } from "lucide-react";
import type { GroupPlanOption } from "@myagent/protocol-sdk";
import type { GroupDispatchCandidate } from "../../lib/group-dispatch";
import {
  resolveOptionTargetBotIds,
  type PendingGroupPlanOptions
} from "../../lib/group-plan-options";
import "../visual/decision-card.css";

export interface GroupPlanOptionsCardProps {
  pending: PendingGroupPlanOptions;
  authorName: string;
  members: GroupDispatchCandidate[];
  selectedTargets: string[];
  isolation?: "local" | "worktree";
  busy?: boolean;
  disabled?: boolean;
  onDispatchOption: (option: GroupPlanOption, targetBotIds: string[], note: string) => void;
  onReplyOption: (option: GroupPlanOption, note: string) => void;
  expandRequest?: number;
  onDismiss: () => void;
}

/**
 * 群聊方案选择卡片（A / B / C / D）：
 * 当 Bot 讨论输出具体备选方案后，自动浮在输入区上方，风格与 DecisionCard 一致。
 * 点选 A/B/C/D 后可一键直接派活开工（跟随群执行位置：直连同一分支或并行 worktree），或仅回复选择继续讨论。
 */
export function GroupPlanOptionsCard({
  pending,
  authorName,
  members,
  selectedTargets,
  isolation = "local",
  busy,
  disabled,
  onDispatchOption,
  onReplyOption,
  expandRequest,
  onDismiss
}: GroupPlanOptionsCardProps) {
  const titleId = useId();
  const panelId = useId();
  const options = pending.proposal.options;
  const defaultKey = useMemo(
    () => options.find((opt) => opt.recommended)?.key ?? options[0]?.key ?? "A",
    [options]
  );
  const [selectedKey, setSelectedKey] = useState(defaultKey);
  const [note, setNote] = useState("");
  const [collapsed, setCollapsed] = useState(false);
  React.useEffect(() => { if (expandRequest) setCollapsed(false); }, [expandRequest]);

  const activeOption = options.find((opt) => opt.key === selectedKey) ?? options[0];
  if (!activeOption) return null;

  const targetBotIds = resolveOptionTargetBotIds(activeOption, members, selectedTargets, pending.botId);
  const memberNameById = new Map(members.map((m) => [m.id, m.name]));
  const targetNames = targetBotIds.map((id) => memberNameById.get(id)).filter((n): n is string => Boolean(n));
  const blocked = Boolean(busy || disabled);

  return (
    <section
      className="oc-decision mb-1.5"
      data-decision="question"
      data-collapsed={collapsed}
      aria-labelledby={titleId}
      aria-busy={busy}
    >
      <div className="flex min-w-0 items-center gap-2 px-1">
        <ListChecks size={15} aria-hidden className="shrink-0 text-accent" />
        <span id={titleId} className="shrink-0 text-xs font-medium text-fg">
          选择方案
        </span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-fg-muted">
          {authorName} 给出了 {options.length} 个备选方案
        </span>
        <button
          type="button"
          className="inline-flex min-h-6 shrink-0 items-center rounded-md px-1.5 text-[11px] text-fg-faint hover:bg-hover hover:text-fg"
          onClick={onDismiss}
        >
          忽略
        </button>
        <button
          type="button"
          className="inline-flex min-h-7 shrink-0 items-center justify-center rounded-lg px-1.5 text-fg-muted hover:bg-hover hover:text-fg"
          aria-controls={panelId}
          aria-expanded={!collapsed}
          aria-label={collapsed ? "展开方案选项" : "收起方案选项"}
          onClick={() => setCollapsed((v) => !v)}
        >
          {collapsed ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>
      </div>

      <div id={panelId} hidden={collapsed} className="oc-decision-panel">
        <div className="oc-decision-body">
          {pending.proposal.question && (
            <h3 className="m-0 mb-2 text-[13.5px] leading-5 font-semibold text-fg">
              {pending.proposal.question}
            </h3>
          )}
          <div role="radiogroup" aria-label="方案选项">
            {options.map((opt) => {
              const checked = opt.key === activeOption.key;
              const optTargets = resolveOptionTargetBotIds(opt, members, selectedTargets, pending.botId)
                .map((id) => memberNameById.get(id))
                .filter((n): n is string => Boolean(n));
              return (
                <label
                  key={opt.key}
                  className="oc-decision-option"
                  data-selected={checked}
                >
                  <input
                    type="radio"
                    className="sr-only"
                    name={panelId}
                    checked={checked}
                    disabled={blocked}
                    onChange={() => setSelectedKey(opt.key)}
                  />
                  <span className="oc-decision-check" aria-hidden>
                    {checked ? <Check size={12} /> : opt.key}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-fg">
                        {opt.key}. {opt.title}
                      </span>
                      {opt.recommended && (
                        <span className="rounded-full bg-green-bg px-1.5 py-px text-[10px] font-medium text-green">
                          推荐
                        </span>
                      )}
                      {opt.bots && opt.bots.length > 0 && optTargets.length > 0 && (
                        <span className="rounded-full bg-subtle px-1.5 py-px text-[10px] text-fg-muted">
                          {optTargets.join("、")}
                        </span>
                      )}
                    </span>
                    {opt.summary && (
                      <span className="mt-0.5 block text-[11.5px] leading-[1.5] text-fg-muted">
                        {opt.summary}
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
          </div>
          <input
            type="text"
            maxLength={500}
            disabled={blocked}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="补充要求（可选，如指定细节或约束）…"
            aria-label="补充要求"
            className="oc-field mt-1.5 block w-full rounded-xl px-3 py-1.5 text-[12px] text-fg placeholder:text-fg-faint"
          />
        </div>

        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate pl-1 text-[11px] text-fg-muted">
            {targetNames.length > 0
              ? `派给：${targetNames.join("、")}${targetNames.length > 1 ? (isolation === "worktree" ? "（并行独立工作树）" : "（并行直连当前分支）") : ""}`
              : "将派给默认成员执行"}
          </span>
          <button
            type="button"
            disabled={blocked}
            className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-lg px-2.5 text-xs text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-45"
            title="仅在群里回复你的选择，继续讨论而不立即开工"
            onClick={() => onReplyOption(activeOption, note)}
          >
            <MessageSquare size={12} />
            仅回复选择
          </button>
          <button
            type="button"
            disabled={blocked}
            className="inline-flex min-h-8 shrink-0 items-center justify-center gap-1.5 rounded-full bg-accent px-3.5 text-xs font-medium text-accent-contrast hover:opacity-90 disabled:opacity-40"
            onClick={() => onDispatchOption(activeOption, targetBotIds, note)}
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Zap size={12} />}
            按方案 {activeOption.key} 派活开工
            {!busy && <ArrowRight size={13} aria-hidden />}
          </button>
        </div>
      </div>
    </section>
  );
}
