import { useEffect, useRef, useState } from "react";
import type { ApprovalPolicy, SandboxMode } from "@myagent/protocol-sdk";
import { Check, ChevronDown, Settings2, ShieldAlert, ShieldCheck } from "lucide-react";
import { Popover } from "radix-ui";
import { useI18n } from "../lib/i18n";

import { activePermissionPreset, approvalLabelKey, permissionPresets } from "../lib/permission-presets";

interface Props {
  mode: SandboxMode;
  approval: ApprovalPolicy;
  ready: boolean;
  disabled: boolean;
  roots: readonly string[];
  followUp: boolean;
  canResumeWithFullAccess?: boolean;
  onChange: (mode: SandboxMode) => void;
  onOpenApprovalSettings: () => void;
}

/** Display settings separately from task scope; presets never grant additional project roots. */
export function ExecutionPermissions({ mode, approval, ready, disabled, roots, followUp, canResumeWithFullAccess, onChange, onOpenApprovalSettings }: Props) {
  const { t } = useI18n();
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
        data-execution-permissions aria-label={ready ? t("composer.permission.trigger", { mode: label, policy }) : label}
        title={ready ? `${t("general.mode")}: ${label} · ${t("configuration.policy")}: ${policy}` : label}
        className={`flex h-7 min-w-0 max-w-[240px] items-center gap-1.5 rounded-full px-2 text-xs disabled:opacity-50 ${
          ready && mode === "full-access" ? "text-amber hover:bg-amber-bg" : "text-fg-muted hover:bg-hover"
        }`}>
        {ready && mode === "full-access" ? <ShieldAlert size={13} aria-hidden /> : <ShieldCheck size={13} aria-hidden />}
        <span className="truncate">{labelText}</span>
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
          className="oc-dialog-surface z-[80] w-80 max-w-[calc(100vw-16px)] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto p-2">
          <div className="px-2 pt-1 pb-2">
            <h3 className="m-0 text-[13px] font-semibold text-fg">{t("composer.permissionTitle")}</h3>
            <p className="m-0 mt-0.5 text-[11px] leading-relaxed text-fg-muted">{t("composer.permissionHint")}</p>
            {customShell && <p className="m-0 mt-1 text-[11px] leading-relaxed text-amber">
              {t("composer.permission.customShellHint", { policy })}
            </p>}
          </div>
          <div role="group" aria-label={t("general.mode")}>
            {permissionPresets.map(([value, key]) => (
              <button type="button" key={value} disabled={disabled} aria-pressed={selected === value}
                onClick={() => go(() => onChange(value))}
                className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left text-fg ${selected === value ? "bg-active" : "hover:bg-hover"}`}>
                {value === "full-access" ? <ShieldAlert className="mt-0.5 shrink-0 text-amber" size={14} aria-hidden />
                  : <ShieldCheck className="mt-0.5 shrink-0 text-fg-muted" size={14} aria-hidden />}
                <span className="min-w-0 flex-1">
                  <span className="block text-[12.5px] font-medium">{t(`general.permission.${key}`)}</span>
                  <span className="block text-[11px] leading-relaxed text-fg-muted">
                    {value === "full-access" && selected === value && canResumeWithFullAccess
                      ? t("composer.permission.resumePending") : t(`composer.permission.${key}Desc`)}
                  </span>
                </span>
                {selected === value && <Check className="mt-0.5 shrink-0" size={14} aria-hidden />}
              </button>
            ))}
          </div>
          <div className="px-2 pt-2 pb-1">
            <div className="text-[11px] font-medium text-fg">{t("composer.permission.fileScope")}</div>
            {roots.length ? <ul className="m-0 mt-0.5 max-h-20 list-none overflow-y-auto p-0 text-[11px] leading-relaxed text-fg-muted">
              {roots.map(path => <li key={path} className="break-all" dir="auto">{path}</li>)}
            </ul> : <p className="m-0 text-[11px] text-fg-muted">{t(followUp ? "composer.permission.noActiveRoot" : "composer.permission.noRoot")}</p>}
            <p className="m-0 mt-1 text-[11px] leading-relaxed text-fg-muted">{t("composer.permission.platformLimits")}</p>
          </div>
          <button type="button" onClick={() => go(onOpenApprovalSettings)}
            aria-label={t("composer.permission.editApproval", { policy })}
            className="mt-1 flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-fg hover:bg-hover">
            <Settings2 size={14} className="shrink-0 text-fg-muted" aria-hidden />
            <span className="flex-1">{t("configuration.policy")}</span>
            <span className="font-medium">{policy}</span>
          </button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
