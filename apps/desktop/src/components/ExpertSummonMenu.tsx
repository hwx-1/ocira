import React from "react";
import { AtSign, Bot, Slash, X } from "lucide-react";
import { EXPERT_DOMAIN_META, type ExpertConfig } from "@myagent/protocol-sdk";

export interface ExpertSummonMenuProps {
  trigger: "@" | "/";
  query: string;
  experts: ExpertConfig[];
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onSelect: (expert: ExpertConfig) => void;
  onClose: () => void;
}

/** 输入框上方弹出的 @ / 专家单轮召唤浮层（对齐 Trae / Codex / Claude 显式召唤体验） */
export function ExpertSummonMenu({
  trigger,
  query,
  experts,
  activeIndex,
  onActiveIndexChange,
  onSelect,
  onClose
}: ExpertSummonMenuProps) {
  return (
    <div
      role="listbox"
      aria-label="召唤专家"
      className="absolute right-0 bottom-full left-0 z-30 mb-1.5 overflow-hidden rounded-xl border border-line-strong bg-surface shadow-[0_12px_32px_rgba(0,0,0,0.14)]"
    >
      <div className="flex items-center justify-between border-b border-line bg-subtle/70 px-3 py-1.5 text-[11px] text-fg-muted">
        <span className="flex items-center gap-1.5 font-medium text-fg">
          {trigger === "@" ? <AtSign size={12} className="text-amber" /> : <Slash size={12} className="text-amber" />}
          <span>召唤专家（仅本次消息生效）</span>
          {query && <span className="font-code text-fg-faint">· {trigger}{query}</span>}
        </span>
        <span className="text-[10.5px] text-fg-faint">↑↓ 选择 · Enter 确认 · Esc 关闭</span>
      </div>
      <div className="max-h-[240px] overflow-y-auto p-1">
        {experts.length === 0 ? (
          <div className="px-3 py-4 text-center text-[12px] text-fg-faint">没有匹配的启用专家</div>
        ) : (
          experts.map((expert, index) => {
            const active = index === activeIndex;
            const domainLabel = EXPERT_DOMAIN_META[expert.domain]?.label ?? expert.domain;
            return (
              <button
                key={expert.id}
                type="button"
                role="option"
                aria-selected={active}
                className={`flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
                  active ? "bg-active text-fg" : "text-fg hover:bg-hover"
                }`}
                onMouseEnter={() => onActiveIndexChange(index)}
                onMouseDown={(e) => {
                  // 阻止抢走 textarea 焦点，选中后光标仍留在输入框
                  e.preventDefault();
                  onSelect(expert);
                }}
              >
                <Bot size={14} className="mt-0.5 shrink-0 text-amber" />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-[12.5px] font-medium">
                    <span className="truncate">{expert.name}</span>
                    <span className="shrink-0 rounded bg-subtle px-1.5 py-0.5 text-[10px] font-normal text-fg-faint">
                      {domainLabel}
                    </span>
                    <span className="truncate font-code text-[10.5px] font-normal text-fg-faint">
                      {expert.id}
                    </span>
                  </span>
                  <span className="mt-0.5 block truncate text-[11px] text-fg-muted">
                    {expert.skills.slice(0, 4).join(" · ") || expert.description}
                  </span>
                </span>
              </button>
            );
          })
        )}
      </div>
      <div className="flex items-center justify-end border-t border-line px-2.5 py-1 text-[10.5px] text-fg-faint">
        <button type="button" className="hover:text-fg" onMouseDown={(e) => { e.preventDefault(); onClose(); }}>
          关闭
        </button>
      </div>
    </div>
  );
}

/** 单轮召唤胶囊：明确区分“仅本次生效”与“持续绑定”，发送后自动清除。 */
export function TurnExpertBadge({
  expert,
  onClear
}: {
  expert: ExpertConfig;
  onClear: () => void;
}) {
  return (
    <span
      className="inline-flex h-7 max-w-[240px] items-center gap-1 rounded-full border border-amber-border bg-amber-bg px-2.5 text-[12px] font-medium text-amber"
      title={`本次消息将由「${expert.name}」执行，发送后自动恢复默认模式`}
    >
      <AtSign size={12} className="shrink-0" />
      <span className="shrink-0 text-[11px] opacity-80">单轮</span>
      <span className="truncate">{expert.name}</span>
      <button
        type="button"
        className="ml-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full hover:bg-black/10"
        title="取消本次专家召唤"
        aria-label="取消本次专家召唤"
        onClick={onClear}
      >
        <X size={11} />
      </button>
    </span>
  );
}
