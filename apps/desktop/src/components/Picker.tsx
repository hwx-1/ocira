import React, { useState } from "react";
import { ChevronDown } from "lucide-react";

interface PickerProps {
  icon?: React.ReactNode;
  label: string;
  alignRight?: boolean;
  children: (close: () => void) => React.ReactNode;
  title?: string;
}

/** Composer 底部的胶囊选择器 + 上弹菜单（对齐 Codex 输入框工具条交互） */
export function Picker({ icon, label, alignRight, children, title }: PickerProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className="dropdown-anchor">
      <button type="button" className="picker-btn" title={title} onClick={() => setOpen((v) => !v)}>
        {icon}
        <span className="picker-label">{label}</span>
        <ChevronDown size={12} />
      </button>
      {open && (
        <>
          <div className="dropdown-backdrop" onClick={() => setOpen(false)} />
          <div className={`dropdown-menu${alignRight ? " align-right" : ""}`}>{children(() => setOpen(false))}</div>
        </>
      )}
    </div>
  );
}

interface MenuItemProps {
  selected?: boolean;
  onClick: () => void;
  primary: string;
  sub?: string;
  icon?: React.ReactNode;
}

export function MenuItem({ selected, onClick, primary, sub, icon }: MenuItemProps) {
  return (
    <button type="button" className={`dropdown-item${selected ? " selected" : ""}`} onClick={onClick}>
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