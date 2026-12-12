import React from "react";
import { Loader2 } from "lucide-react";
import { t } from "../../lib/i18n";
import { eventToKeys } from "../../lib/shortcuts";

/** 设置页通用控件：全部走 Tailwind 工具类，风格与 Codex 设置页一致（紧凑行、分段控件、胶囊按钮） */

export function SectionHeader({ title, desc }: { title: string; desc?: string }) {
  return (
    <header className="mb-5">
      <h2 className="m-0 text-[19px] font-semibold text-fg">{title}</h2>
      {desc && <p className="m-0 mt-1 text-[12.5px] leading-[1.6] text-fg-muted">{desc}</p>}
    </header>
  );
}

export function Card({
  title,
  right,
  children,
  className = ""
}: {
  title?: string;
  right?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={`mb-4 rounded-xl border border-line bg-subtle p-4.5 ${className}`}>
      {(title || right) && (
        <div className="mb-3 flex items-center justify-between gap-2">
          {title && <h3 className="m-0 text-sm font-semibold text-fg">{title}</h3>}
          {right}
        </div>
      )}
      {children}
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
  return (
    <div
      className={`gap-x-3 gap-y-2 border-t border-line py-2.5 first:border-t-0 ${
        stacked ? "flex flex-col items-stretch" : "flex flex-wrap items-center justify-between"
      }`}
    >
      <div className={stacked ? "min-w-0" : "min-w-0 flex-1 basis-40"}>
        <div className="text-[12.5px] text-fg">{label}</div>
        {desc && <div className="mt-0.5 text-[11.5px] leading-[1.5] text-fg-faint">{desc}</div>}
      </div>
      {children && (
        <div className={stacked ? "" : "flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2"}>
          {children}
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
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:opacity-50 ${checked ? "bg-green" : "bg-active"}`}
    >
      <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-surface shadow-sm transition-all ${checked ? "left-[18px]" : "left-0.5"}`} />
    </button>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  disabled
}: {
  value: T;
  options: Array<[T, string]>;
  onChange: (id: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className="inline-flex max-w-full flex-wrap overflow-hidden rounded-lg border border-line-strong">
      {options.map(([id, label], index) => (
        <button
          type="button"
          key={id}
          disabled={disabled}
          aria-pressed={value === id}
          className={`px-3 py-1.5 text-xs disabled:opacity-50 ${index > 0 ? "border-l border-line" : ""} ${
            value === id ? "bg-accent text-accent-contrast" : "bg-surface text-fg-muted hover:bg-hover"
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
  return (
    <select
      aria-label={label}
      className={`rounded-lg border border-line-strong bg-surface px-2 py-1.5 text-xs text-fg outline-none focus:border-amber-border disabled:opacity-50 ${className}`}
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
  "w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-xs text-fg outline-none focus:border-amber-border disabled:opacity-50";

export function TextInput(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={`${INPUT_CLASS} ${props.className ?? ""}`} />;
}

export function TextArea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={`${INPUT_CLASS} resize-y ${props.className ?? ""}`} />;
}

export function Button({
  children,
  onClick,
  variant = "outline",
  disabled,
  busy,
  type = "button",
  title
}: {
  children: React.ReactNode;
  onClick?: () => void;
  variant?: "primary" | "outline" | "danger";
  disabled?: boolean;
  busy?: boolean;
  type?: "button" | "submit";
  title?: string;
}) {
  const tone =
    variant === "primary"
      ? "bg-accent text-accent-contrast hover:opacity-90"
      : variant === "danger"
        ? "border border-line-strong bg-surface text-red hover:bg-red-bg"
        : "border border-line-strong bg-surface text-fg hover:bg-hover";
  return (
    <button
      type={type}
      title={title}
      onClick={onClick}
      disabled={disabled || busy}
      className={`flex shrink-0 items-center justify-center gap-1.5 rounded-full px-3 py-1.5 text-[12.5px] font-medium disabled:opacity-50 ${tone}`}
    >
      {busy && <Loader2 size={13} className="animate-spin" />}
      {children}
    </button>
  );
}

export function Note({ tone = "muted", children }: { tone?: "muted" | "ok" | "err" | "warn"; children: React.ReactNode }) {
  const cls =
    tone === "ok" ? "text-green" : tone === "err" ? "text-red" : tone === "warn" ? "text-amber" : "text-fg-muted";
  return <p className={`m-0 mt-2 text-xs leading-[1.6] ${cls}`}>{children}</p>;
}

/** 危险操作：点一次进入确认态，再点一次才执行（Esc 取消） */
export function DangerConfirm({
  label,
  confirmLabel,
  onConfirm,
  disabled
}: {
  label: string;
  confirmLabel: string;
  onConfirm: () => void;
  disabled?: boolean;
}) {
  const [armed, setArmed] = React.useState(false);
  React.useEffect(() => {
    if (!armed) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setArmed(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [armed]);

  if (!armed) {
    return (
      <Button variant="danger" onClick={() => setArmed(true)} disabled={disabled}>
        {label}
      </Button>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <Button
        variant="danger"
        onClick={() => {
          setArmed(false);
          onConfirm();
        }}
        disabled={disabled}
      >
        {confirmLabel}
      </Button>
      <Button onClick={() => setArmed(false)}>{t("common.cancel")}</Button>
    </div>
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
      className="rounded-md border border-line bg-surface px-2.5 py-1.5 text-left text-xs text-fg outline-none focus:border-accent"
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
    <div className="rounded-xl border border-line bg-subtle p-6 text-center text-xs text-fg-faint">{t("common.comingSoon")}</div>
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
