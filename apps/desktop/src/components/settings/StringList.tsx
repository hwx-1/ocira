import React, { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { t } from "../../lib/i18n";
import { Button, TextInput } from "./primitives";

/** 字符串列表编辑器（免审命令前缀 / 免审可写路径 / 浏览器域名黑白名单共用） */
export function StringList({
  items,
  placeholder,
  disabled,
  onChange
}: {
  items: string[];
  placeholder: string;
  disabled?: boolean;
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const value = draft.trim();
    if (!value || items.includes(value)) return;
    onChange([...items, value]);
    setDraft("");
  };
  return (
    <div className="flex flex-col gap-1.5">
      {items.map((item) => (
        <div key={item} className="flex items-center gap-2 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs">
          <span className="min-w-0 flex-1 truncate font-code text-[11.5px] text-fg">{item}</span>
          <button
            type="button"
            className="shrink-0 rounded p-1 text-fg-muted hover:bg-hover hover:text-red"
            title={t("common.delete")}
            disabled={disabled}
            onClick={() => onChange(items.filter((entry) => entry !== item))}
          >
            <Trash2 size={12} />
          </button>
        </div>
      ))}
      <div className="flex items-center gap-2">
        <TextInput
          value={draft}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        <Button onClick={add} disabled={disabled || !draft.trim()}>
          <Plus size={13} />
          {t("common.add")}
        </Button>
      </div>
    </div>
  );
}
