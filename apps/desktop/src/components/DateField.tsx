import React, { useRef, useState } from "react";
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { Popover } from "radix-ui";
import { useI18n } from "../lib/i18n";
import { useDialogPortalRef } from "../lib/dialog-focus";
import { calendarDay, calendarGrid, localMinute, moveDay, moveMonth } from "../lib/local-calendar";
import "../styles/controls.css";

/** Optional, local wall time. Neither keyboard navigation nor dismissal mutates the stored value. */
export function DateField({ label, value, onChange, disabled }: {
  label: string; value: string; onChange: (value: string) => void; disabled: boolean;
}) {
  const { t, lang } = useI18n();
  const en = lang === "en";
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(() => new Date());
  const [draft, setDraft] = useState("");
  const [clock, setClock] = useState(["", ""]);
  const trigger = useRef<HTMLButtonElement>(null);
  const register = useDialogPortalRef(() => trigger.current);
  const grid = useRef<HTMLDivElement>(null);
  const dates = calendarGrid(cursor);
  const today = calendarDay(new Date());
  const parsed = localMinute(draft, clock[0], clock[1]);
  const change = (next: boolean) => {
    if (next) {
      const date = value ? new Date(value) : new Date();
      setCursor(date);
      setDraft(calendarDay(date));
      setClock(value ? value.slice(11, 16).split(":") : ["23", "59"]);
    }
    setOpen(next);
  };
  const focusDay = () => grid.current?.querySelector<HTMLButtonElement>("button[tabindex='0']")?.focus();
  const navigate = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const index = (cursor.getDay() + 6) % 7;
    const jumps: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7, Home: -index, End: 6 - index };
    const step = event.shiftKey ? 12 : 1;
    const next = event.key === "PageUp" ? moveMonth(cursor, -step) : event.key === "PageDown" ? moveMonth(cursor, step)
      : Object.hasOwn(jumps, event.key) ? moveDay(cursor, jumps[event.key]) : null;
    if (!next) return;
    event.preventDefault();
    setCursor(next);
    requestAnimationFrame(focusDay);
  };
  const updateClock = (i: number, text: string) => setClock(existing => existing.map((v, idx) => idx === i ? text : v));
  return <Popover.Root open={open && !disabled} onOpenChange={change}>
    <Popover.Trigger type="button" className="oc-choice oc-date-field" disabled={disabled} ref={trigger}
      aria-label={label} title={label}>
      <CalendarDays size={15} aria-hidden />
      <span>{value ? value.replace("T", "  ") : en ? "No expiry" : "长期有效"}</span>
      <ChevronDown size={14} aria-hidden />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content align="end" sideOffset={6} ref={register} collisionPadding={10} className="oc-date-popover" aria-label={label}
        onOpenAutoFocus={event => { event.preventDefault(); focusDay(); }}
        onKeyDown={event => event.stopPropagation()}>
        <div className="mb-2 flex items-center gap-1">
          <strong aria-live="polite" className="mr-auto text-sm font-semibold">
            {cursor.toLocaleDateString(en ? "en-US" : "zh-CN", { year: "numeric", month: "long" })}
          </strong>
          {[-1, 1].map(delta => <button key={delta} type="button" className="oc-date-arrow"
            aria-label={delta < 0 ? (en ? "Previous month" : "上个月") : (en ? "Next month" : "下个月")}
            onClick={() => setCursor(moveMonth(cursor, delta))}>
            {delta < 0 ? <ChevronLeft size={16} /> : <ChevronRight size={16} />}
          </button>)}
        </div>
        <div ref={grid} className="oc-date-grid">
          {(en ? ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"] : [..."一二三四五六日"]).map(d => <span key={d} aria-hidden>{d}</span>)}
          {dates.map(d => {
            const iso = calendarDay(d);
            return <button key={iso} type="button" aria-label={iso} aria-current={iso === today ? "date" : undefined}
              data-muted={d.getMonth() !== cursor.getMonth()} aria-pressed={iso === draft}
              tabIndex={iso === calendarDay(cursor) ? 0 : -1}
              onKeyDown={navigate} onClick={() => { setCursor(d); setDraft(iso); }}>{d.getDate()}</button>;
          })}
        </div>
        <div className="mt-3 flex items-center justify-between">
          <span className="text-[13px] text-fg-muted">{en ? "Local time" : "本地时间"}</span>
          <div className="oc-date-clock">
            {clock.map((text, i) => <React.Fragment key={i}>
              {i === 1 && <span aria-hidden>:</span>}
              <input type="text" aria-label={i ? (en ? "Minute" : "分钟") : (en ? "Hour" : "小时")}
                value={text} inputMode="numeric" maxLength={2}
                aria-invalid={!text || Number(text) >= (i ? 60 : 24)}
                onClick={event => event.currentTarget.select()}
                onChange={event => updateClock(i, event.target.value.replace(/\D/g, ""))}
                onBlur={() => { if (text) updateClock(i, text.padStart(2, "0")); }}
                onKeyDown={event => {
                  if (event.key === "Enter") event.preventDefault();
                  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                  event.preventDefault();
                  const cycle = i ? 60 : 24;
                  updateClock(i, String((Number(text) + (event.key === "ArrowUp" ? 1 : -1) + cycle) % cycle).padStart(2, "0"));
                }} />
            </React.Fragment>)}
          </div>
        </div>
        {!parsed && <div role="alert" className="mt-2 text-xs text-red">{en ? "Enter a valid local time." : "请输入有效的本地时间。"}</div>}
        <div className="mt-5 flex items-center justify-end gap-2">
          <button type="button" disabled={!value} className="oc-button mr-auto"
            onClick={() => { onChange(""); setOpen(false); }}>{en ? "Clear" : "清除"}</button>
          <Popover.Close type="button" className="oc-button">{t("common.cancel")}</Popover.Close>
          <button type="button" className="oc-button oc-button--primary" disabled={!parsed}
            onClick={() => { if (parsed) { onChange(parsed); setOpen(false); } }}>{t("common.save")}</button>
        </div>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
