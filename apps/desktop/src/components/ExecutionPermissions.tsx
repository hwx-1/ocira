import { useEffect, useRef, useState } from "react";
import type { ApprovalConversation, ApprovalPolicy, SandboxMode } from "@myagent/protocol-sdk";
import { Check, ChevronDown, Folder, Settings2, ShieldAlert, ShieldCheck } from "lucide-react";
import { Popover } from "radix-ui";
import { useI18n } from "../lib/i18n";
import { RestoreApprovals, useConversationApproval } from "./ConversationApproval";

import { type PermissionConversation, activePermissionPreset, approvalLabelKey, permissionPresets } from "../lib/permission-presets";

interface Props {
  conversation?: ApprovalConversation;
  mode: SandboxMode;
  approval: ApprovalPolicy;
  ready: boolean;
  disabled: boolean;
  roots: readonly string[];
  followUp: boolean;
  canResumeWithFullAccess?: boolean;
  onChange: (mode: SandboxMode) => void;
  onPolicyChange?: (policy: ApprovalPolicy) => void;
  onOpenApprovalSettings: () => void;
}

export type ConversationPermissions = (
  scope: PermissionConversation | null, tasks: readonly string[]
) => Omit<Props, "roots" | "followUp">;

/** Display settings separately from task scope; presets never grant additional project roots. */
export function ExecutionPermissions({ mode, approval, ready, disabled, roots, followUp, conversation, canResumeWithFullAccess, onChange, onPolicyChange, onOpenApprovalSettings }: Props) {
  const { t, lang } = useI18n();
  const grant = useConversationApproval(ready ? conversation : undefined);
  const always = lang === "en" ? "Always allow" : "始终允许";
  const trigger = useRef<HTMLButtonElement>(null);
  const keepFocus = useRef(false);
  const [open, setOpen] = useState(false);
  const selected = activePermissionPreset(mode, approval);
  const customShell = mode === "full-access" && !selected;
  const label = !ready ? t("composer.permission.unavailable")
    : customShell ? t("composer.permission.customShell")
    : t(`general.permission.${permissionPresets.find(([value]) => value === mode)?.[1] ?? "workspaceWrite"}`);
  const policy = t(approvalLabelKey[approval]);
  const labelText = ready && !selected ? t("composer.permission.custom", { mode: label, policy }) : label;
  useEffect(() => {
    if (!ready) setOpen(false);
  }, [ready]);

  // Modal and settings use their own focus management. Close the popover first,
  // with focus on its trigger, so Escape restores focus to a surviving control.
  const go = (callback: () => void) => {
    keepFocus.current = true;
    trigger.current?.focus({ preventScroll: true });
    setOpen(false);
    callback();
  };
  return (
    <Popover.Root open={ready && open} onOpenChange={setOpen}>
      <Popover.Trigger ref={trigger} type="button" disabled={!ready || disabled}
        data-execution-permissions data-access={ready ? mode : undefined}
        aria-label={ready ? t("composer.permission.trigger", { mode: label, policy: grant ? always : policy }) : label}
        title={grant ? (lang === "en" ? "Always allow in this conversation" : "当前对话已设为始终允许")
          : ready ? `${t("general.mode")}: ${label} · ${t("configuration.policy")}: ${policy}` : label}
        className={`flex h-7 min-w-0 max-w-[280px] items-center gap-1.5 rounded-full px-2 text-xs disabled:opacity-50 ${
          ready && (mode === "full-access" || grant) ? "text-amber" : "text-fg-muted hover:bg-hover"
        }`}>
        {ready && mode === "full-access" ? <ShieldAlert size={13} className="shrink-0" aria-hidden /> : <ShieldCheck size={13} className="shrink-0" aria-hidden />}
        <span className="truncate">{grant ? label + " · " + always : labelText}</span>
        <ChevronDown size={12} className="shrink-0" aria-hidden />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content side="top" align="start" sideOffset={6} collisionPadding={8}
          aria-label={t("composer.permissionTitle")}
          onCloseAutoFocus={event => {
            if (keepFocus.current) {
              event.preventDefault();
              keepFocus.current = false;
            }
          }}
          className="oc-dialog-surface z-[80] w-72 max-w-[calc((100vw-16px)/var(--ui-zoom,1))] max-h-[calc(var(--radix-popover-content-available-height)/var(--ui-zoom,1))] overflow-y-auto p-1.5">
          {grant && <div className="mb-1 border-b border-line/60 pb-1">
            <div className="px-2 py-1 text-[11px] text-fg-muted">{lang === "en" ? "This conversation" : "当前对话"}</div>
            <RestoreApprovals scope={grant} onDone={() => setOpen(false)} />
          </div>}
          <div className="flex items-center justify-between gap-2 px-2 pt-1 pb-1.5">
            <h3 className="m-0 text-[12.5px] font-semibold text-fg">{t("composer.permissionTitle")}</h3>
            <span className="text-[10.5px] text-fg-faint" title={t("composer.permissionHint")}>
              {t("composer.permissionGlobalTag")}
            </span>
          </div>
          {customShell && (
            <p className="m-0 px-2 pb-1.5 text-[11px] leading-snug text-amber">
              {t("composer.permission.customShellHint", { policy })}
            </p>
          )}
          <div role="group" aria-label={t("general.mode")} className="flex flex-col gap-0.5">
            {permissionPresets.map(([value, key]) => (
              <button type="button" key={value} disabled={disabled} aria-pressed={selected === value}
                onClick={() => go(() => onChange(value))}
                className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left text-fg ${selected === value ? "bg-active" : "hover:bg-hover"}`}>
                {value === "full-access" ? <ShieldAlert className="mt-0.5 shrink-0 text-amber" size={14} aria-hidden />
                  : <ShieldCheck className="mt-0.5 shrink-0 text-fg-muted" size={14} aria-hidden />}
                <span className="min-w-0 flex-1">
                  <span className="block text-[12.5px] font-medium leading-tight">{t(`general.permission.${key}`)}</span>
                  <span className="mt-0.5 block text-[11px] leading-snug text-fg-muted">
                    {value === "full-access" && selected === value && canResumeWithFullAccess
                      ? t("composer.permission.resumePending") : t(`composer.permission.${key}Desc`)}
                  </span>
                </span>
                {selected === value && <Check className="mt-0.5 shrink-0" size={14} aria-hidden />}
              </button>
            ))}
          </div>
          {mode === "workspace-write" && onPolicyChange && (
            <div className="mt-1.5 border-t border-line/60 px-2 pt-1.5 pb-0.5">
              <div className="mb-1 text-[10.5px] text-fg-faint">
                {lang === "en" ? "Workspace writes" : "工作区写入方式"}
              </div>
              <div className="grid grid-cols-2 gap-1 rounded-lg bg-subtle p-0.5" role="group" aria-label={lang === "en" ? "Workspace write approval" : "工作区写入方式"}>
                <button
                  type="button"
                  disabled={disabled}
                  aria-pressed={approval === "workspace-auto"}
                  onClick={() => go(() => onPolicyChange("workspace-auto"))}
                  className={`rounded-md px-2 py-1 text-[11px] transition-colors ${
                    approval === "workspace-auto" ? "bg-surface font-medium text-fg shadow-xs" : "text-fg-muted hover:text-fg"
                  }`}
                >
                  {lang === "en" ? "Auto-apply" : "自动落盘"}
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  aria-pressed={approval === "by-risk"}
                  onClick={() => go(() => onPolicyChange("by-risk"))}
                  className={`rounded-md px-2 py-1 text-[11px] transition-colors ${
                    approval === "by-risk" ? "bg-surface font-medium text-fg shadow-xs" : "text-fg-muted hover:text-fg"
                  }`}
                >
                  {lang === "en" ? "Ask per edit" : "写前审批"}
                </button>
              </div>
            </div>
          )}
          <div className="mt-1.5 border-t border-line/60 pt-1.5">
            <div
              className="flex min-w-0 items-center gap-1.5 px-2 py-1 text-[11px] text-fg-muted"
              title={roots.length ? roots.join("\n") : t(followUp ? "composer.permission.noActiveRoot" : "composer.permission.noRoot")}
            >
              <Folder size={12} className="shrink-0 text-fg-faint" aria-hidden />
              <span className="min-w-0 flex-1 truncate" dir="auto">
                {roots.length
                  ? roots[0]
                  : t(followUp ? "composer.permission.noActiveRoot" : "composer.permission.noRoot")}
              </span>
              {roots.length > 1 && <span className="shrink-0 text-[10.5px] text-fg-faint">+{roots.length - 1}</span>}
            </div>
            <button type="button" onClick={() => go(onOpenApprovalSettings)}
              aria-label={t("composer.permission.editApproval", { policy })}
              className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-fg hover:bg-hover">
              <Settings2 size={13.5} className="shrink-0 text-fg-muted" aria-hidden />
              <span className="flex-1 text-fg-muted">{t("configuration.policy")}</span>
              <span className="truncate font-medium">{policy}</span>
            </button>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
