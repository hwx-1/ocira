import React, { createContext, useContext, useId } from "react";
import { Loader2 } from "lucide-react";
import { t } from "../../lib/i18n";
import { eventToKeys } from "../../lib/shortcuts";
import { SettingsConfirmDialog } from "./SettingsConfirmDialog";

const RowLabelContext = createContext<{ labelId: string; descriptionId?: string } | null>(null);

function useRowA11y(explicitLabel?: string) {
  const row = useContext(RowLabelContext);
  if (!row) return {};
  return {
    ...(!explicitLabel ? { "aria-labelledby": row.labelId } : {}),
    "aria-describedby": row.descriptionId
  };
}

export function SectionDescription({ desc }: { desc: string }) {
  return <p className="settings-description">{desc}</p>;
}

export function Card({
  title,
  right,
  plain,
  children,
  className = ""
}: {
  title?: string;
  right?: React.ReactNode;
  plain?: boolean;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={`oc-pref-card mb-6 ${className}`}>
      {(title || right) && (
        <div className="oc-pref-card-head">
          {title && <h3 className="m-0 text-[13px] font-semibold text-fg">{title}</h3>}
          {right}
        </div>
      )}
      {plain ? children : <div className="settings-panel">{children}</div>}
    </section>
  );
}

export function Row({
  label,
  desc,
  children,
  stacked
}: {
  label: React.ReactNode;
  desc?: React.ReactNode;
  children?: React.ReactNode;
  /** 控件独占一行（长输入 / 列表用） */
  stacked?: boolean;
}) {
  const labelId = useId();
  const heading = { labelId, descriptionId: desc ? `${labelId}-description` : undefined };
  return (
    <div
      className={`oc-pref-row gap-x-4 gap-y-2 py-2.5 ${
        stacked ? "flex flex-col items-stretch" : "flex flex-wrap items-center justify-between"
      }`}
    >
      <div className={stacked ? "min-w-0" : "min-w-0 flex-1 basis-40"}>
        <div id={heading.labelId} className="oc-pref-label text-[13px] font-medium text-fg">{label}</div>
        {desc && <div id={heading.descriptionId} className="settings-hint mt-0.5 text-[12px] leading-[1.55] text-fg-muted">{desc}</div>}
      </div>
      {children && (
        <div className={stacked ? "min-w-0" : "flex min-w-0 max-w-full shrink-0 flex-wrap items-center justify-end gap-2"}>
          <RowLabelContext.Provider value={heading}>{children}</RowLabelContext.Provider>
        </div>
      )}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  disabled,
  label
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label?: string;
}) {
  const ari = useRowA11y(label);
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      {...ari}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="settings-switch relative inline-flex h-7 w-10 shrink-0 items-center justify-center rounded-full disabled:opacity-50"
    >
      <span aria-hidden className={`relative h-5 w-9 rounded-full motion-safe:transition-colors ${checked ? "bg-green" : "bg-active"}`}>
        <span className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-surface shadow-sm motion-safe:transition-transform ${checked ? "translate-x-4" : ""}`} />
      </span>
    </button>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  disabled,
  label
}: {
  value: T;
  options: Array<[T, string]>;
  onChange: (id: T) => void;
  disabled?: boolean;
  label?: string;
}) {
  const ari = useRowA11y(label);
  return (
    <div role="group" aria-label={label} {...ari} className="settings-segmented inline-flex max-w-full flex-wrap gap-0.5 rounded-lg bg-subtle p-0.5"
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || disabled) return;
        const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
        if (!keys.includes(event.key)) return;
        const controls = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not([disabled])")];
        if (!controls.length) return;
        const index = controls.indexOf(event.target as HTMLButtonElement);
        const i = event.key === "Home" ? 0 : event.key === "End" ? controls.length - 1
          : (Math.max(index, 0) + (event.key === "ArrowRight" ? 1 : -1) + controls.length) % controls.length;
        event.preventDefault(); controls[i]?.focus();
      }}>
      {options.map(([id, label]) => (
        <button
          type="button"
          key={id}
          disabled={disabled}
          aria-pressed={value === id}
          className={`rounded-md px-3 py-1 text-xs transition-colors disabled:opacity-50 ${
            value === id
              ? "bg-active font-medium text-fg"
              : "text-fg-muted hover:text-fg"
          }`}
          onClick={() => onChange(id)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export function Select({
  value,
  options,
  onChange,
  disabled,
  label,
  className = ""
}: {
  value: string;
  options: Array<[string, string]>;
  onChange: (value: string) => void;
  disabled?: boolean;
  label?: string;
  className?: string;
}) {
  const ari = useRowA11y(label);
  return (
    <select
      aria-label={label}
      {...ari}
      className={`oc-field px-2.5 py-1.5 text-xs disabled:opacity-50 ${className}`}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    >
      {options.map(([id, label]) => (
        <option key={id} value={id}>
          {label}
        </option>
      ))}
    </select>
  );
}

export const INPUT_CLASS =
  "oc-field w-full px-2.5 py-1.5 text-xs disabled:opacity-50";

export function TextInput(props: React.InputHTMLAttributes<HTMLInputElement>) {
  const aria = useRowA11y(props["aria-label"] || props["aria-labelledby"]);
  return <input {...aria} {...props} className={`${INPUT_CLASS} ${props.className ?? ""}`} />;
}

export function TextArea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const aria = useRowA11y(props["aria-label"] || props["aria-labelledby"]);
  return <textarea {...aria} {...props} className={`${INPUT_CLASS} resize-y ${props.className ?? ""}`} />;
}

export function Button({
  children,
  onClick,
  variant = "outline",
  disabled,
  busy,
  type = "button",
  title,
  buttonRef,
  expanded,
  controls,
  ariaLabel
}: {
  children: React.ReactNode;
  onClick?: () => void;
  variant?: "primary" | "outline" | "danger";
  disabled?: boolean;
  busy?: boolean;
  type?: "button" | "submit";
  title?: string;
  buttonRef?: React.Ref<HTMLButtonElement>;
  expanded?: boolean;
  controls?: string;
  ariaLabel?: string;
}) {
  const tone =
    variant === "primary"
      ? "oc-button--primary"
      : variant === "danger"
        ? "oc-button--danger"
        : "oc-button--subtle";
  return (
    <button
      ref={buttonRef}
      type={type}
      title={title}
      aria-label={ariaLabel}
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={onClick}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={`oc-button shrink-0 px-3.5 py-1.5 text-[12.5px] ${tone}`}
    >
      {busy && <Loader2 size={13} className="motion-safe:animate-spin" aria-hidden /> }
      {children}
    </button>
  );
}

export function Note({ tone = "muted", children }: { tone?: "muted" | "ok" | "err" | "warn"; children: React.ReactNode }) {
  const cls =
    tone === "ok" ? "text-green" : tone === "err" ? "text-red" : tone === "warn" ? "text-amber" : "text-fg-muted";
  return <p className={`oc-pref-note m-0 mt-2 text-xs leading-[1.6] ${cls}`}>{children}</p>;
}

/** 危险操作：统一通过确认弹窗二次确认，避免在页面下方展开内联提示。 */
export function DangerConfirm({
  label,
  confirmLabel,
  title,
  description,
  onConfirm,
  disabled,
  busy
}: {
  label: string;
  confirmLabel: string;
  title?: string;
  description?: React.ReactNode;
  onConfirm: () => void;
  disabled?: boolean;
  busy?: boolean;
}) {
  const [open, setOpen] = React.useState(false);

  React.useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  return (
    <>
      <Button variant="danger" onClick={() => setOpen(true)} disabled={disabled} busy={busy}>
        {label}
      </Button>
      <SettingsConfirmDialog
        open={open}
        tone="danger"
        title={title ?? label}
        description={description}
        confirmLabel={confirmLabel}
        confirmDisabled={disabled}
        busy={busy}
        onCancel={() => setOpen(false)}
        onConfirm={() => {
          setOpen(false);
          onConfirm();
        }}
      />
    </>
  );
}

/** 采集一组按键（按下即记录，Esc 取消） */
export function KeyRecorder({ onCapture, onCancel, label = t("shortcuts.record") }: {
  onCapture: (keys: string) => void;
  onCancel: () => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      autoFocus
      data-shortcut-recorder
      className="oc-field px-2.5 py-1.5 text-left text-xs"
      onKeyDown={(event) => {
        if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Escape") {
          onCancel();
          return;
        }
        const keys = eventToKeys(event.nativeEvent);
        if (keys) onCapture(keys);
      }}
    >
      {label}
    </button>
  );
}

/** 尚未接入的分区：明确说明而不是放假开关 */
export function Placeholder({ title }: { title: string }) {
  return (
    <div className="py-8 text-center text-xs text-fg-faint">{t("common.comingSoon")}</div>
  );
}

export function Loading() {
  return (
    <div className="flex items-center gap-2 text-xs text-fg-faint">
      <Loader2 size={13} className="animate-spin" />
      {t("common.loading")}
    </div>
  );
}
