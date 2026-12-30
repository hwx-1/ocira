import React, { useState } from "react";
import {
  ArrowRight,
  Check,
  CheckCircle2,
  CircleHelp,
  Compass,
  Loader2,
  PauseCircle,
  PencilLine,
  ShieldCheck
} from "lucide-react";
import type { NextStepPrompt, TurnFollowUp } from "@myagent/protocol-sdk";
import { useI18n } from "../../lib/i18n";
import type { TurnEndStatus } from "../../lib/workspace-types";

interface StageFollowUpCardProps {
  followUp: TurnFollowUp;
  turnStatus: TurnEndStatus;
  hasSkippedSteps?: boolean;
  /** True only on the latest finished turn when the thread is ready for user follow-up. */
  interactive: boolean;
  disabled?: boolean;
  onSend?: (prompt: string) => Promise<void> | void;
  onFill?: (prompt: string) => void;
}

function StepIcon({ kind, sending }: { kind?: NextStepPrompt["kind"]; sending: boolean }) {
  if (sending) return <Loader2 size={13.5} aria-hidden className="shrink-0 animate-spin text-blue" />;
  switch (kind) {
    case "verify":
      return <ShieldCheck size={13.5} aria-hidden className="shrink-0 text-green" />;
    case "question":
      return <CircleHelp size={13.5} aria-hidden className="shrink-0 text-amber" />;
    case "explore":
      return <Compass size={13.5} aria-hidden className="shrink-0 text-fg-muted" />;
    default:
      return <ArrowRight size={13.5} aria-hidden className="shrink-0 text-blue" />;
  }
}

/**
 * Codex-style stage completion handoff + contextual next-step prompts.
 * - Shows a crisp summary of what was completed in the current stage (and what remains when paused).
 * - On the latest finished turn, renders 2-4 clickable next-step questions/actions:
 *   click to send immediately, or click the edit icon to fill the composer for tweaking.
 */
export function StageFollowUpCard({
  followUp,
  turnStatus,
  hasSkippedSteps,
  interactive,
  disabled = false,
  onSend,
  onFill
}: StageFollowUpCardProps) {
  const { lang } = useI18n();
  const en = lang === "en";
  const [sendingIdx, setSendingIdx] = useState<number | null>(null);
  const { stage, question, nextSteps } = followUp;

  const showStage = Boolean(stage && (interactive || stage.paused || stage.completed.length > 0));
  const showNextSteps = interactive && nextSteps.length > 0 && (Boolean(onSend) || Boolean(onFill));

  if (!showStage && !showNextSteps) return null;

  const handleStepClick = async (step: NextStepPrompt, idx: number) => {
    if (disabled || sendingIdx !== null) return;
    if (onSend) {
      setSendingIdx(idx);
      try {
        await onSend(step.prompt);
      } finally {
        setSendingIdx(null);
      }
    } else {
      onFill?.(step.prompt);
    }
  };

  return (
    <section
      aria-label={en ? "Stage progress and next steps" : "阶段进展与下一步提示"}
      data-stage-follow-up
      className="thread-enter flex min-w-0 flex-col gap-2.5 rounded-2xl bg-subtle/65 px-3.5 py-3"
    >
      {showStage && stage && (
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-[12px]">
            {stage.paused ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-blue/12 px-2 py-0.5 text-[11px] font-medium text-blue">
                <PauseCircle size={12} aria-hidden />
                {en ? "Stage checkpoint" : "阶段完成 · 待确认下一步"}
              </span>
            ) : turnStatus === "failed" ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-red-bg px-2 py-0.5 text-[11px] font-medium text-red">
                {hasSkippedSteps ? (en ? "Turn ended" : "本轮已结束") : (en ? "Stage blocked" : "当前阶段受阻")}
              </span>
            ) : (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-green-bg px-2 py-0.5 text-[11px] font-medium text-green">
                <CheckCircle2 size={12} aria-hidden />
                {en ? "Completed" : "阶段已完成"}
              </span>
            )}
            <span className="min-w-0 truncate font-medium text-fg">{stage.title}</span>
          </div>

          {stage.completed.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-1 p-0 pl-0.5">
              {stage.completed.map((item, idx) => (
                <li key={idx} className="flex items-start gap-1.5 text-[12.5px] leading-[1.55] text-fg-muted">
                  <Check size={12.5} aria-hidden className="mt-[4px] shrink-0 text-green" />
                  <span className="min-w-0 break-words">{item}</span>
                </li>
              ))}
            </ul>
          )}

          {stage.remaining && (
            <div className="pl-0.5 text-[12px] leading-[1.5] text-fg-faint">
              {!hasSkippedSteps && <span className="font-medium text-fg-muted">{en ? "Remaining: " : "后续阶段："}</span>}
              <span>{stage.remaining}</span>
            </div>
          )}
        </div>
      )}

      {showNextSteps && (
        <div className={showStage ? "flex flex-col gap-1.5 border-t border-line/60 pt-2.5" : "flex flex-col gap-1.5"}>
          <div className="text-[12px] font-medium text-fg-muted">
            {question || (en ? "What would you like to do next?" : "接下来希望怎么推进？")}
          </div>
          <div className="flex flex-col gap-1">
            {nextSteps.map((step, idx) => {
              const isSending = sendingIdx === idx;
              const rowDisabled = disabled || sendingIdx !== null;
              const showSubtitle = step.hint || (step.prompt !== step.label && step.prompt.length <= 110 ? step.prompt : undefined);
              return (
                <div
                  key={`${step.label}_${idx}`}
                  className="group/step flex min-w-0 items-center gap-1 rounded-xl bg-surface/85 transition-colors hover:bg-surface"
                >
                  <button
                    type="button"
                    disabled={rowDisabled}
                    onClick={() => void handleStepClick(step, idx)}
                    title={step.prompt}
                    className="flex min-w-0 flex-1 items-start gap-2.5 rounded-xl px-3 py-2 text-left transition-colors disabled:opacity-50"
                  >
                    <span className="mt-[2px]">
                      <StepIcon kind={step.kind} sending={isSending} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12.5px] font-medium text-fg group-hover/step:text-blue">
                        {step.label}
                      </span>
                      {showSubtitle && (
                        <span className="mt-0.5 block truncate text-[11.5px] text-fg-faint">
                          {showSubtitle}
                        </span>
                      )}
                    </span>
                  </button>
                  {onFill && (
                    <button
                      type="button"
                      disabled={rowDisabled}
                      onClick={() => onFill(step.prompt)}
                      title={en ? "Insert into composer to edit" : "填入输入框编辑"}
                      aria-label={en ? `Edit prompt: ${step.label}` : `填入输入框编辑：${step.label}`}
                      className="mr-1.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-fg-faint opacity-70 transition-all hover:bg-hover hover:text-fg group-hover/step:opacity-100 disabled:opacity-35"
                    >
                      <PencilLine size={12.5} aria-hidden />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
