import React, { useRef, useState } from "react";
import { X } from "lucide-react";
import { Popover } from "radix-ui";
import { useDialogPortalRef } from "../lib/dialog-focus";
import { useI18n } from "../lib/i18n";
import { parseHexColor } from "../lib/prefs";
import { ValueSlider } from "./Controls";

const colors = ["#1b1e22", "#ffffff", "#1d6bf5", "#6644b3", "#007765", "#1f6b3b", "#fcb11b", "#ff6a4a", "#b9302c"];

export function ColorField({ value, label, onChange, disabled }: {
  value: string; label: string; onChange: (color: string) => void; disabled?: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(value);
  const parsed = parseHexColor(draft);
  const color = parsed || parseHexColor(value) || "#1b1e22";
  const rgb = [1, 3, 5].map(index => parseInt(color.slice(index, index + 2), 16));
  const trigger = useRef<HTMLButtonElement>(null);
  const portal = useDialogPortalRef(() => trigger.current);
  function commit() {
    if (!parsed || disabled) return;
    if (parsed !== value) onChange(parsed);
    setOpen(false);
  }
  return <Popover.Root open={open && !disabled} onOpenChange={next => {
    if (next) setDraft(value);
    setOpen(next);
  }}>
    <Popover.Trigger type="button" className="oc-color-trigger" aria-label={label}
      disabled={disabled} title={value} ref={trigger}>
      <span style={{ backgroundColor: value }} />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content className="oc-color-popover" ref={portal} align="end" sideOffset={6}
        collisionPadding={12} aria-label={label}
        onKeyDown={event => event.stopPropagation()}>
        <div className="flex items-center justify-between gap-2">
          <strong className="text-sm font-semibold">{label}</strong>
          <Popover.Close type="button" className="oc-icon-button" aria-label={t("common.close")}><X size={16} /></Popover.Close>
        </div>
        <div className="oc-color-swatches">
          {colors.map(item => <button type="button" key={item} className="oc-color-swatch"
            aria-pressed={parsed === item} aria-label={item} title={item} onClick={() => setDraft(item)}>
            <span style={{ backgroundColor: item }} />
          </button>)}
        </div>
        {["R", "G", "B"].map((name, i) =>
          <div key={name} className="oc-color-channel">
            <span>{name}</span>
            <ValueSlider label={name} max={255} value={rgb[i]} onChange={n =>
              setDraft("#" + rgb.map((v, idx) => (idx === i ? n : v).toString(16).padStart(2, "0")).join(""))
            } />
            <output>{rgb[i]}</output>
          </div>
        )}
        <div className="oc-color-value">
          <input type="text" className="oc-field" aria-label="HEX" aria-invalid={!parsed}
            spellCheck={false} value={draft} onChange={event => setDraft(event.currentTarget.value)}
            onKeyDown={event => {
              if (!event.nativeEvent.isComposing && event.key === "Enter") { event.preventDefault(); commit(); }
            }} />
          <span style={{ backgroundColor: color }} />
        </div>
        {!parsed && <p role="alert" className="mt-2 text-xs text-red">{t("appearance.invalidColor")}</p>}
        <div className="mt-5 flex items-center justify-end gap-2">
          <Popover.Close type="button" className="oc-button">{t("common.cancel")}</Popover.Close>
          <button type="button" className="oc-button oc-button--primary" onClick={commit} disabled={!parsed}>
            {t("common.save")}
          </button>
        </div>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
