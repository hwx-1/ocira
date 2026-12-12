import React, { useState } from "react";
import { ChevronDown } from "lucide-react";

interface PickerProps {
  icon?: React.ReactNode;
  label: string;
  alignRight?: boolean;
  /** 追加给弹层的工具类（如模型菜单需要更宽的最小宽度） */
  menuClassName?: string;
  /** chip = 带边框的上下文胶囊（输入框上方的上下文行）；缺省为工具条里的无边框胶囊 */
  variant?: "chip";
  disabled?: boolean;
  /** 警示态：如「完全访问」使用琥珀色，提示权限已放开 */
  warning?: boolean;
  children: (close: () => void) => React.ReactNode;
  title?: string;
}

/** Composer 底部的胶囊选择器 + 上弹菜单（对齐 Codex 输入框工具条交互） */
export function Picker({ icon, label, alignRight, menuClassName, variant, disabled, warning, children, title }: PickerProps) {
  const [open, setOpen] = useState(false);
  const trigger = variant === "chip"
    ? `border px-2.5 text-[12px] ${open ? "border-line-strong bg-hover text-fg" : "border-line bg-subtle text-fg-muted hover:bg-hover"}`
    : warning
      ? "text-amber hover:bg-amber-bg"
      : open ? "bg-hover text-fg" : "text-fg-muted hover:bg-hover";
  return (
    <div className="relative" onKeyDown={(event) => {
      if (event.key === "Escape" && open) {
        event.stopPropagation();
        setOpen(false);
      }
    }}>
      <button
        type="button"
        title={title}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className={`flex h-7 min-w-0 max-w-[220px] items-center gap-1.5 rounded-full px-2 text-xs disabled:cursor-default disabled:opacity-50 ${trigger}`}
      >
        {icon}
        <span className="truncate" title={label}>{label}</span>
        <ChevronDown size={12} className="shrink-0" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-50" onClick={() => setOpen(false)} />
          <div
            className={`absolute bottom-[calc(100%+6px)] z-[60] max-h-[300px] w-max max-w-[320px] overflow-y-auto rounded-xl border border-line bg-surface p-1 shadow-[0_8px_28px_rgba(0,0,0,0.12)] ${
              alignRight ? "right-0" : "left-0"
            } ${menuClassName ?? ""}`}
          >
            {children(() => setOpen(false))}
          </div>
        </>
      )}
    </div>
  );
}

interface MenuItemProps {
  selected?: boolean;
  disabled?: boolean;
  onClick: () => void;
  primary: string;
  sub?: string;
  icon?: React.ReactNode;
}

export function MenuItem({ selected, disabled, onClick, primary, sub, icon }: MenuItemProps) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      onClick={onClick}
      className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-fg disabled:cursor-default disabled:opacity-60 ${
        selected ? "bg-active" : "hover:bg-hover"
      }`}
    >
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block truncate" title={primary}>{primary}</span>
        {sub && <span className="block truncate text-[11px] text-fg-faint">{sub}</span>}
      </span>
    </button>
  );
}
