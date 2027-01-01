import React from "react";
import { ArrowUpCircle, CheckCircle2, Loader2, RefreshCw, X } from "lucide-react";
import { t, useI18n } from "../lib/i18n";
import { formatBytes, formatDuration } from "../lib/update-progress";
import { useDesktopUpdate } from "../lib/desktop-update";

export { checkUpdateActivity, requestDesktopRelaunch } from "../lib/desktop-update";

/**
 * 更新提示卡片（非阻塞，固定在主区左下角，不遮挡输入区）：
 * 自动更新编排在 lib/desktop-update 中（启动检查 + 服务端推送 + 手动检查 → 自动下载安装 → 就绪 →
 * 对话空闲时应用 → 更新后提醒），本组件只负责把状态渲染成卡片与提供手动入口。
 */
export function UpdateBanner() {
  // 语言切换时重渲染（卡片文案走 i18n）
  useI18n();
  const update = useDesktopUpdate();
  const {
    status, progress, version, currentVersion, error, warning, pendingApply,
    manual, dismissed, updatedTo, transfer, supported, checkNow, applyPending, dismiss, relaunching
  } = update;

  if (!supported || dismissed) return null;
  // 启动静默检查不闪卡片；「已是最新」只在手动检查时出现
  if (status === "checking" && !manual) return null;
  const showUpdated = status === "idle" && !!updatedTo;
  if (status === "idle" && !showUpdated) return null;
  const phase = showUpdated ? "updated" : status;
  const restarting = relaunching;

  const primaryBtn =
    "flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-accent px-3 text-[12.5px] font-medium text-accent-contrast hover:opacity-90";
  const ghostBtn =
    "flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-subtle px-3 text-[12.5px] text-fg-muted hover:bg-hover hover:text-fg";

  return (
    <div
      role="status"
      aria-live="polite"
      className="thread-enter fixed bottom-3 left-[calc(var(--sidebar-w)_+_12px)] z-[120] w-[336px] max-w-[calc(100vw_-_var(--sidebar-w)_-_24px)] oc-popover p-3 text-fg"
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-px shrink-0" aria-hidden="true">
          {phase === "checking" && <Loader2 size={16} className="animate-spin text-fg-muted" />}
          {phase === "downloading" && <Loader2 size={16} className="animate-spin text-fg-muted" />}
          {phase === "available" && <ArrowUpCircle size={16} className="text-amber" />}
          {phase === "ready" && <CheckCircle2 size={16} className="text-green" />}
          {phase === "uptodate" && <CheckCircle2 size={16} className="text-green" />}
          {phase === "updated" && <CheckCircle2 size={16} className="text-green" />}
          {phase === "error" && <X size={16} className="text-red" />}
        </span>

        <div className="min-w-0 flex-1">
          {phase === "checking" && (
            <div className="text-[13px] font-medium">{t("update.checking")}</div>
          )}

          {phase === "available" && (
            <>
              <div className="text-[13px] font-semibold">
                {t("update.available", { version: version ?? "" })}
              </div>
              {currentVersion && (
                <div className="mt-0.5 text-[12px] text-fg-muted">{t("update.current", { version: currentVersion })}</div>
              )}
            </>
          )}

          {phase === "downloading" && (
            <>
              <div className="text-[13px] font-medium">
                {t("update.downloading", { version: version ?? "" })}
              </div>
              <div className="mt-2 flex items-center gap-2">
                <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-active">
                  <span
                    className="block h-full rounded-full bg-accent transition-[width] duration-200"
                    style={{ width: `${progress}%` }}
                  />
                </span>
                <span className="shrink-0 text-[11.5px] text-fg-faint">{progress}%</span>
              </div>
              {transfer && transfer.total > 0 && (
                <div className="mt-1.5 text-[11.5px] leading-[1.5] text-fg-faint">
                  {t("update.progress", {
                    done: formatBytes(transfer.done),
                    total: formatBytes(transfer.total),
                    speed: `${formatBytes(transfer.speed)}/s`,
                    eta: transfer.etaSeconds == null ? "—" : formatDuration(transfer.etaSeconds)
                  })}
                </div>
              )}
            </>
          )}

          {phase === "ready" && (
            <>
              <div className="text-[13px] font-semibold">{t("update.ready", { version: version ?? "" })}</div>
              <div className="mt-0.5 text-[12px] text-fg-muted">
                {pendingApply ? t("update.pendingApply", { version: version ?? "" }) : t("update.readyHint")}
              </div>
              {error && <div className="mt-1 text-[12px] leading-[1.5] break-words text-red">{error}</div>}
              {warning && <p role="alert" className="mt-1.5 text-xs leading-5">{t(warning)}</p>}
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  className={`${primaryBtn} disabled:opacity-60`}
                  disabled={restarting}
                  onClick={() => void applyPending(false)}
                >
                  {restarting ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                  {restarting ? t("update.restarting") : warning ? t("update.checkActivity") : t("update.restart")}
                </button>
                {warning && (
                  <button type="button" className={ghostBtn} onClick={() => void applyPending(true)}>
                    {t("update.restartAnyway")}
                  </button>
                )}
              </div>
            </>
          )}

          {phase === "uptodate" && (
            <>
              <div className="text-[13px] font-semibold">{t("update.uptodate")}</div>
              {currentVersion && (
                <div className="mt-0.5 text-[12px] text-fg-muted">{t("update.current", { version: currentVersion })}</div>
              )}
            </>
          )}

          {phase === "updated" && (
            <>
              <div className="text-[13px] font-semibold">{t("update.updatedToast.title", { version: updatedTo ?? "" })}</div>
              <div className="mt-0.5 text-[12px] text-fg-muted">{t("update.updatedToast.body")}</div>
            </>
          )}

          {phase === "error" && (
            <>
              <div className="text-[13px] font-semibold">{t("update.error")}</div>
              <div className="mt-0.5 text-[12px] leading-[1.55] break-words text-fg-muted">{error}</div>
              <div className="mt-2.5 flex items-center gap-1.5">
                <button type="button" className={ghostBtn} onClick={() => void checkNow(true)}>
                  {t("update.retry")}
                </button>
              </div>
            </>
          )}
        </div>

        {phase !== "downloading" && !restarting && (
          <button
            type="button"
            className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md text-fg-faint hover:bg-hover hover:text-fg"
            title={t("update.later")}
            aria-label={t("update.later")}
            onClick={() => dismiss()}
          >
            <X size={13} />
          </button>
        )}
      </div>
    </div>
  );
}
