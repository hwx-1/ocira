import React, { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useDialogFocus } from "../../../lib/dialog-focus";
import { pluginCenterText as t } from "./plugin-center-i18n";
import type { PluginConfirmation, PluginDecision } from "./plugin-actions";

interface Review {
  message: string;
  managed: boolean;
  resolve: (value: PluginDecision) => void;
}

/** The desktop host overrides window.confirm with a Promise. Own this decision
 * inside the active view so closing the view can only cancel the request. */
export function usePluginConfirmation() {
  const pending = useRef<Review | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const title = useId();
  const body = useId();
  const ask = useCallback<PluginConfirmation>((message, managed = false) => {
    if (pending.current) return false;
    return new Promise<PluginDecision>(resolve => {
      pending.current = { message, managed, resolve };
      setReview(pending.current);
    });
  }, []);
  useLayoutEffect(() => () => {
    pending.current?.resolve(false);
    pending.current = null;
  }, []);
  function decide(value: PluginDecision) {
    if (!review || review !== pending.current) return;
    pending.current = null;
    setReview(null);
    review.resolve(value);
  }
  const ref = useDialogFocus({ enabled: !!review, initialFocus: "[data-cancel]", onClose: () => decide(false) });
  const confirmation = review && createPortal(
    <div className="oc-dialog-backdrop fixed inset-0 z-[220] flex items-center justify-center p-4"
      onClick={event => { event.stopPropagation(); if (event.target === event.currentTarget) decide(false); }}>
      <div ref={ref} role="alertdialog" aria-modal="true" aria-labelledby={title} aria-describedby={body}
        className="oc-dialog-surface w-[500px] max-w-full p-5">
        <h2 id={title} className="text-base font-semibold text-fg">{t("plugins.review.title")}</h2>
        <div id={body} className="my-4 max-h-[55vh] select-text overflow-auto whitespace-pre-wrap break-all text-sm text-fg-muted">
          {review.message}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" data-cancel className="oc-button" onClick={() => decide(false)}>{t("plugins.review.cancel")}</button>
          {review.managed && <button type="button" className="oc-button" onClick={() => decide("keep")}>{t("plugins.review.keep")}</button>}
          <button type="button" className="oc-button oc-button--primary" onClick={() => decide(true)}>
            {t(review.managed ? "plugins.review.delete" : "plugins.review.confirm")}
          </button>
        </div>
      </div>
    </div>, document.body);
  return { ask, confirmation };
}
