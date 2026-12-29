import React, { useId, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";

interface PickerProps {
  icon?: React.ReactNode;
  label: string;
  alignRight?: boolean;
  /** 追加给弹层的工具类（如模型菜单需要更宽的最小宽度） */
  menuClassName?: string;
  /** chip = 带边框的上下文胶囊（输入框上方的上下文行）；缺省为工具条里的无边框胶囊 */
  variant?: "chip" | "model";
  disabled?: boolean;
  /** 警示态：如「完全访问」使用琥珀色，提示权限已放开 */
  warning?: boolean;
  children: (close: () => void) => React.ReactNode;
  title?: string;
}

/** Composer 底部的胶囊选择器 + 上弹菜单（对齐 Codex 输入框工具条交互） */
export function Picker({ icon, label, alignRight, menuClassName, variant, disabled, warning, children, title }: PickerProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = (restore = false) => {
    const hadMenuFocus = menuRef.current?.contains(document.activeElement);
    setOpen(false);
    if (restore || hadMenuFocus) triggerRef.current?.focus({ preventScroll: true });
  };
  const trigger = variant === "chip"
    ? `px-2.5 text-[12px] ${open ? "bg-active text-fg" : "bg-hover/70 text-fg-muted hover:bg-hover hover:text-fg"}`
    : warning
      ? "text-amber hover:bg-amber-bg"
      : open ? "bg-hover text-fg" : "text-fg-muted hover:bg-hover";
  return (
    <div className="relative" onKeyDown={(event) => {
      if (event.key === "Escape" && open) {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      }
    }}>
      <button
        ref={triggerRef}
        data-picker={variant}
        type="button"
        title={title}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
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
          <div className="fixed inset-0 z-50" aria-hidden="true" onClick={() => close()} />
          <div ref={menuRef} id={id}
            className={`oc-popover absolute bottom-[calc(100%+6px)] z-[60] max-h-[300px] w-max max-w-[320px] overflow-y-auto p-1.5 ${
              alignRight ? "right-0" : "left-0"
            } ${menuClassName ?? ""}`}
          >
            {children(() => close())}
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
  hint?: string;
  icon?: React.ReactNode;
}

export function MenuItem({ selected, disabled, onClick, primary, sub, icon, hint }: MenuItemProps) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      title={hint}
      aria-description={hint}
      onClick={onClick}
      className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-fg disabled:cursor-default disabled:opacity-60 ${
        selected ? "bg-active" : "hover:bg-hover"
      }`}
    >
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block truncate" title={hint || primary}>{primary}</span>
        {sub && <span className="block truncate text-[11px] text-fg-faint">{sub}</span>}
      </span>
    </button>
  );
}
