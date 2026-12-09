import React, { useState } from "react";
import { ChevronDown } from "lucide-react";

interface PickerProps {
  icon?: React.ReactNode;
  label: string;
  alignRight?: boolean;
  menuClassName?: string;
  children: (close: () => void) => React.ReactNode;
  title?: string;
}

/** Composer 底部的胶囊选择器 + 上弹菜单（对齐 Codex 输入框工具条交互） */
export function Picker({ icon, label, alignRight, menuClassName, children, title }: PickerProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className="dropdown-anchor" onKeyDown={(event) => {
      if (event.key === "Escape" && open) {
        event.stopPropagation();
        setOpen(false);
      }
    }}>
      <button type="button" className="picker-btn" title={title} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {icon}
        <span className="picker-label">{label}</span>
        <ChevronDown size={12} />
      </button>
      {open && (
        <>
          <div className="dropdown-backdrop" onClick={() => setOpen(false)} />
          <div className={`dropdown-menu${alignRight ? " align-right" : ""}${menuClassName ? " " + menuClassName : ""}`}>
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
    <button type="button" className={`dropdown-item${selected ? " selected" : ""}`} disabled={disabled} aria-pressed={selected} onClick={onClick}>
      {icon}
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {primary}
        </span>
        {sub && <span className="item-sub">{sub}</span>}
      </span>
    </button>
  );
}
