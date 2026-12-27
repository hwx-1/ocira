import React, { useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight, Search, X } from "lucide-react";
import { useDialogFocus } from "../lib/dialog-focus";
import { useI18n } from "../lib/i18n";

export interface Destination {
  id: string;
  name: string;
  section: string;
  hint?: string;
  run: () => void;
}

export function searchDestinations(items: Destination[], input: string) {
  const words = input.toLowerCase().trim().split(/\s+/);
  return items.filter(item => {
    const content = [item.name, item.section, item.hint].join(" ").toLowerCase();
    return words.every(word => content.includes(word));
  });
}

export function DesktopSearch({ items, onClose }: { items: Destination[]; onClose: () => void }) {
  const en = useI18n().lang === "en";
  const label = en ? "Find tasks, projects, agents and pages" : "搜索任务、项目、智能体和页面";
  const dialog = useDialogFocus({ onClose, initialFocus: "input" });
  const list = useId();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const options = searchDestinations(items, query);
  const current = Math.min(index, options.length - 1);
  const active = useRef<HTMLButtonElement>(null);
  useEffect(() => { active.current?.scrollIntoView({ block: "nearest" }); }, [current, query]);
  function choose(item: Destination) {
    onClose();
    item.run();
  }
  return <div className="oc-dialog-backdrop fixed inset-0 z-[180] flex items-start justify-center px-5 pt-[14vh]"
    onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div ref={dialog} className="oc-dialog-surface w-full max-w-[600px] overflow-hidden" role="dialog" aria-modal="true" aria-label={label}>
      <div className="flex items-center gap-3 border-b border-line px-5 py-3">
        <Search size={18} aria-hidden className="text-fg-muted" />
        <input className="min-w-0 flex-1 text-[15px]" value={query} placeholder={label} aria-label={label}
          role="combobox" aria-expanded aria-controls={list} aria-autocomplete="list"
          aria-activedescendant={current >= 0 ? list + current : undefined}
          onChange={e => { setQuery(e.target.value); setIndex(0); }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || !options.length) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setIndex((current + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
            } else if (e.key === "Enter") {
              e.preventDefault();
              choose(options[current]);
            }
          }} />
        <button className="oc-button oc-button--icon" aria-label={en ? "Close" : "关闭"} onClick={onClose}><X size={16} /></button>
      </div>
      <div className="max-h-[52vh] overflow-auto p-2" role="listbox" id={list} aria-label={label}>
        {options.map((item, i) => <button type="button" key={item.id} tabIndex={-1} id={list + i}
          ref={current === i ? active : null} role="option" aria-selected={current === i} onClick={() => choose(item)}
          className="flex w-full items-center gap-3 rounded-lg px-3 py-3 text-left hover:bg-hover aria-selected:bg-active">
          <span className="w-16 shrink-0 truncate text-xs text-fg-muted">{item.section}</span>
          <span className="truncate font-medium">{item.name}</span>
          <span className="ml-auto max-w-[40%] truncate text-xs text-fg-muted" title={item.hint}>{item.hint}</span>
          <ArrowUpRight size={14} className="shrink-0 text-fg-faint" />
        </button>)}
      </div>
      {!options.length && <p role="status" className="p-6 text-center text-fg-muted">{en ? "No matching results" : "没有匹配的结果"}</p>}
    </div>
  </div>;
}
