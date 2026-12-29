import { ChoiceField } from "./Controls";
import React from "react";
import type { BotApprovalMode, ExpertConfig } from "@myagent/protocol-sdk";

const LABEL = "mb-1.5 block text-[11.5px] font-medium text-fg-muted";
const FIELD = "oc-field h-9 w-full min-w-0 truncate rounded-xl text-[12.5px]";

export function BotExpertField({
  experts, expertId, legacyExpertId, onChange, isEn, disabled
}: {
  experts: ReadonlyArray<Pick<ExpertConfig, "id" | "name" | "enabled">>;
  expertId: string | null;
  legacyExpertId?: string | null;
  onChange: (expertId: string | null) => void;
  isEn: boolean;
  disabled?: boolean;
}) {
  const available = experts.filter((expert) => expert.enabled);
  const bound = experts.find((expert) => expert.id === expertId);
  const legacy = experts.find((expert) => expert.id === legacyExpertId);
  const unavailable = expertId && !bound?.enabled;
  const missingLabel = isEn ? "Missing" : "未安装";
  const disabledLabel = isEn ? "Disabled" : "已停用";

  return (
    <div className="min-w-0 space-y-1.5">
      <label className="block">
        <span className={LABEL}>{isEn ? "Role template (optional)" : "绑定角色模板（可选）"}</span>
        <span className="relative block">
          <ChoiceField className={FIELD} value={expertId ?? ""} disabled={disabled || (!expertId && !available.length)}
            options={[
              ["", isEn ? "No template" : "不绑定模板"],
              ...(unavailable ? [[expertId ?? "", `${bound?.name ?? expertId} · ${bound ? disabledLabel : missingLabel}`, true] as const] : []),
              ...available.map(expert => [expert.id, expert.name] as const)
            ]}
            onChange={choiceValue => onChange(choiceValue || null)} />
        </span>
      </label>
      <p className="text-[11px] leading-4 text-fg-muted">
        {isEn
          ? "SOUL.md defines the bot’s role. A role template adds guidance. Tool approvals are set separately."
          : "职责由 SOUL.md 定义。角色模板补充工作方法，工具审批单独设置。"}
      </p>
      {unavailable && (
        <p className="text-[11px] leading-4 text-amber">
          {isEn ? "This template is unavailable. Choose another or select No template." : "该模板当前不可用，可更换或选择「不绑定模板」解除绑定。"}
        </p>
      )}
      {legacyExpertId && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-4 text-fg-muted">
          <span className="break-all">
            {isEn ? "Inactive binding" : "未生效的旧绑定"} · {legacy?.name ?? legacyExpertId}
            {!legacy?.enabled && ` · ${legacy ? disabledLabel : missingLabel}`}
          </span>
          {legacy?.enabled && (
            <button type="button" disabled={disabled} onClick={() => onChange(legacy.id)} className="font-medium text-fg hover:underline">
              {isEn ? "Bind again" : "重新绑定"}
            </button>
          )}
          <button type="button" disabled={disabled} onClick={() => onChange(null)} className="hover:text-fg hover:underline">
            {isEn ? "Remove" : "移除旧绑定"}
          </button>
        </div>
      )}
    </div>
  );
}

export function BotApprovalField({ value, onChange, isEn }: {
  value: BotApprovalMode;
  onChange: (value: BotApprovalMode) => void;
  isEn: boolean;
}) {
  return (
    <label className="block min-w-0">
      <span className={LABEL}>{isEn ? "Tool approvals" : "工具审批"}</span>
      <span className="relative block">
        <ChoiceField className={FIELD} value={value}
          options={[
            ["manual", isEn ? "Manual (recommended)" : "人工审批（推荐）"],
            ["policy", isEn ? "Follow global policy" : "沿用全局审批策略"]
          ]}
          onChange={choiceValue => onChange(choiceValue === "policy" ? "policy" : "manual")} />
      </span>
    </label>
  );
}
