import React, { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from "react";
import { SettingsConfirmDialog, type SettingsConfirmDialogProps } from "./settings/SettingsConfirmDialog";

type Question = Pick<SettingsConfirmDialogProps, "title" | "description" | "confirmLabel" | "tone" | "cancelLabel">;
type Ask = (question: Question, signal: AbortSignal) => Promise<boolean>;
const Confirmation = createContext<Ask>(async () => false);

/** One modal per workspace. Competing requests never inherit the first answer. */
export function ConfirmationHost({ enabled, children }: { enabled: boolean; children: React.ReactNode }) {
  const [question, setQuestion] = useState<Question>();
  const pending = useRef<((yes: boolean) => void) | null>(null);
  const ask = useCallback<Ask>((next, signal) => {
    if (signal.aborted || !enabled || pending.current) return Promise.resolve(false);
    return new Promise<boolean>(resolve => {
      const cancel = () => finish(false);
      const finish = (yes: boolean) => {
        if (pending.current !== finish) return;
        signal.removeEventListener("abort", cancel);
        pending.current = null;
        setQuestion(undefined);
        resolve(yes && !signal.aborted);
      };
      pending.current = finish;
      signal.addEventListener("abort", cancel, { once: true });
      setQuestion(next);
    });
  }, [enabled]);
  useLayoutEffect(() => () => pending.current?.(false), [enabled]);
  return <Confirmation.Provider value={ask}>
    {children}
    {enabled && question && <SettingsConfirmDialog open {...question}
      onCancel={() => pending.current?.(false)} onConfirm={() => pending.current?.(true)} />}
  </Confirmation.Provider>;
}

/** Dismiss if the initiating editor, conversation or account changes during review. */
export function useConfirmAction(scope?: string | number | null) {
  const ask = useContext(Confirmation);
  const controller = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const current = new AbortController();
    controller.current = current;
    return () => { current.abort(); controller.current = null; };
  }, [scope]);
  return useCallback((question: Question) => {
    const request = controller.current;
    return request ? ask(question, request.signal) : Promise.resolve(false);
  }, [ask]);
}
