import React, { useRef } from "react";
import { Check, ChevronDown, Minus } from "lucide-react";
import { Checkbox, DropdownMenu as Menu, Slider } from "radix-ui";
import { useDialogPortalRef } from "../lib/dialog-focus";
import "../styles/controls.css";

export type Choice = readonly [value: string, label: string, disabled?: boolean];

type ChoiceProps = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "value" | "onChange" | "children"> & {
  value: string;
  options: readonly Choice[];
  onChange: (value: string) => void;
  placeholder?: string;
};

/** Radio menu instead of a platform picker. Empty strings are valid choices, e.g. a cleared assignment. */
export function ChoiceField({ value, options, onChange, disabled, className, placeholder, ...props }: ChoiceProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const portal = useDialogPortalRef(() => trigger.current);
  const current = options.find(([id]) => id === value);
  const caption = current?.[1] ?? placeholder ?? value;
  return <Menu.Root modal={false}>
    <Menu.Trigger ref={trigger} type="button" {...props}
      disabled={disabled || !options.length} title={props.title ?? caption}
      className={`oc-choice ${className ?? ""}`}>
      <span>{caption || "—"}</span><ChevronDown size={14} aria-hidden="true" />
    </Menu.Trigger>
    <Menu.Portal>
      <Menu.Content ref={portal} align="end" sideOffset={6} collisionPadding={10}
        className="oc-choice-menu" aria-label={props["aria-label"]} aria-labelledby={props["aria-labelledby"]}
        onKeyDown={event => event.stopPropagation()}>
        <Menu.RadioGroup value={value} onValueChange={next => {
          if (!disabled && next !== value && options.some(([id, , off]) => id === next && !off)) onChange(next);
        }}>
          {options.map(([key, text, off]) => <Menu.RadioItem key={key} value={key} disabled={off} textValue={text}
            className="oc-choice-item">
            <span>{text}</span>
            <Menu.ItemIndicator><Check size={14} aria-hidden="true" /></Menu.ItemIndicator>
          </Menu.RadioItem>)}
        </Menu.RadioGroup>
      </Menu.Content>
    </Menu.Portal>
  </Menu.Root>;
}

export function ChoiceCheck({ checked, onChange, ...props }: {
  checked: boolean | "indeterminate";
  onChange: (next: boolean) => void;
  disabled?: boolean;
  "aria-label"?: string;
  "aria-describedby"?: string;
  title?: string;
  id?: string;
}) {
  return <Checkbox.Root {...props} className="oc-check" checked={checked}
    onCheckedChange={next => onChange(next === true)}>
    <Checkbox.Indicator>{checked === "indeterminate" ? <Minus size={12} /> : <Check size={12} />}</Checkbox.Indicator>
  </Checkbox.Root>;
}

export function ValueSlider({ value, label, onChange, max = 100, disabled }: {
  value: number; label: string; onChange: (next: number) => void; max?: number; disabled?: boolean;
}) {
  return <Slider.Root className="oc-slider" min={0} max={max} step={1} disabled={disabled}
    value={[value]} onValueChange={([next]) => onChange(next)}>
    <Slider.Track><Slider.Range /></Slider.Track>
    <Slider.Thumb aria-label={label} aria-valuenow={value} />
  </Slider.Root>;
}

/** Render reported progress only. A waiting task without a measurement has no percentage. */
export function TaskProgress({ label, value, state }: {
  label: string;
  value?: number;
  state: "running" | "review" | "completed" | "failed" | "idle";
}) {
  if (value == null || !Number.isFinite(value) || value < 0 || value > 100) return null;
  return <div className="oc-task-progress" data-phase={state} role="progressbar"
    aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
    <span style={{ width: `${value}%` }} />
  </div>;
}
