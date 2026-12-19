import React, { useId, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { useI18n } from "../lib/i18n";
import { matchingPrompts, type PromptPrediction } from "../lib/prompt-prediction";

type Props = Omit<React.ComponentPropsWithoutRef<"textarea">, "value"> & {
  fieldRef?: React.RefObject<HTMLTextAreaElement | null>;
  prediction: PromptPrediction | null;
  value: string;
  onAccept: (text: string) => void;
};

/** The ghost lives in exactly the same grid cell as the native input. Neither
 * form submission nor draft persistence can see it until explicit acceptance. */
export function PromptTextarea({ fieldRef, prediction, value, onAccept, className, placeholder,
  onKeyDown, onSelect, onCompositionStart, onCompositionEnd, ...props }: Props) {
  const { t, lang } = useI18n();
  const ownRef = useRef<HTMLTextAreaElement>(null);
  const ref = fieldRef ?? ownRef;
  const descriptionId = useId();
  const [composing, setComposing] = useState(false);
  const [atEnd, setAtEnd] = useState(true);
  const [choice, setChoice] = useState<{ turn: string; index: number }>();
  const turn = `${lang}:${prediction?.turn}`;
  const candidates = !prediction || props.disabled || composing || (value && !atEnd)
    ? [] : matchingPrompts(prediction.prompts, value);
  const index = choice?.turn === turn ? choice.index : 0;
  const prompt = index < 0 ? undefined : candidates[index] ?? candidates[0];
  const atCaret = (el: HTMLTextAreaElement) =>
    el.selectionStart === el.value.length && el.selectionEnd === el.value.length;

  const accept = () => {
    const field = ref.current;
    if (!field || !prompt || field.disabled || field.value !== value || !atCaret(field)) return;
    field.focus();
    onAccept(prompt);
  };

  return (
    <div className="grid min-w-0 flex-1 items-start">
      <textarea
        {...props}
        ref={ref}
        className={`col-start-1 row-start-1 block ${className}`}
        value={value}
        aria-label={props["aria-label"] ?? placeholder}
        aria-describedby={[props["aria-describedby"], prompt && descriptionId].filter(Boolean).join(" ") || undefined}
        placeholder={prompt ? "" : placeholder}
        onSelect={(event) => {
          setAtEnd(atCaret(event.currentTarget));
          onSelect?.(event);
        }}
        onCompositionStart={(event) => { setComposing(true); onCompositionStart?.(event); }}
        onCompositionEnd={(event) => { setComposing(false); onCompositionEnd?.(event); }}
        onKeyDown={(event) => {
          if (composing || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (prompt && event.currentTarget.value === value && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey &&
              (event.key === "Tab" || event.key === "Escape") && atCaret(event.currentTarget)) {
            event.preventDefault();
            event.stopPropagation();
            if (event.key === "Tab") accept();
            else setChoice({ turn, index: -1 });
            return;
          }
          onKeyDown?.(event);
        }}
      />
      {prompt && (
        <div
          id={descriptionId}
          data-prompt-prediction
          className="pointer-events-none col-start-1 row-start-1 flex min-w-0 max-w-full items-center gap-1.5 overflow-hidden select-none py-0.5 pl-1 text-[13px] leading-[1.6] text-fg-muted"
        >
          <span aria-hidden className="min-w-0 truncate">
            <span className="invisible whitespace-pre">{value}</span>
            <span className="whitespace-pre">{prompt.slice(value.length)}</span>
          </span>
          <span className="sr-only">{t("prediction.help", { prompt })}</span>
          <span className="pointer-events-auto inline-flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              title={t("prediction.accept", { prompt })}
              aria-label={t("prediction.accept", { prompt })}
              className="inline-flex h-5 items-center rounded border border-line/80 bg-hover/90 px-1.5 text-[10.5px] font-medium leading-none text-fg-muted hover:bg-active hover:text-fg"
              onMouseDown={(event) => event.preventDefault()}
              onClick={accept}
            >
              Tab
            </button>
            {candidates.length > 1 && (
              <button
                type="button"
                title={t("prediction.cycle")}
                aria-label={t("prediction.cycle")}
                className="inline-flex size-5 items-center justify-center rounded text-fg-faint hover:bg-active hover:text-fg"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setChoice({ turn, index: (index + 1) % candidates.length })}
              >
                <RefreshCw size={11} aria-hidden />
              </button>
            )}
          </span>
        </div>
      )}
    </div>
  );
}
