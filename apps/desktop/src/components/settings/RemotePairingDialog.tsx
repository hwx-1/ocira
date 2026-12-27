import React, { useId, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { CheckCircle2, Copy, Eye, EyeOff, Lock, QrCode, RefreshCw, Smartphone, X } from "lucide-react";
import { renderSVG } from "uqr";
import type { RemotePairingView, RemotePairResult } from "@myagent/protocol-sdk";
import { useDialogFocus } from "../../lib/dialog-focus";
import { useI18n } from "../../lib/i18n";

export interface RemotePairingDialogProps {
  open: boolean;
  pair: RemotePairResult | null;
  pairedDevice: RemotePairingView | null;
  expired: boolean;
  now: number;
  busy: boolean;
  accountLabel: string;
  relayUrl: string;
  onRegenerate: () => void;
  onClose: () => void;
}

function formatCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand when clipboard permissions are restricted.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

/** 手机与桌面端设备配对弹窗：扫码、实时检测配对成功、复制完整链接与账号/中继核对。 */
export function RemotePairingDialog({
  open,
  pair,
  pairedDevice,
  expired,
  now,
  busy,
  accountLabel,
  relayUrl,
  onRegenerate,
  onClose
}: RemotePairingDialogProps) {
  const { lang, t } = useI18n();
  const en = lang === "en";
  const titleId = useId();
  const [copyState, setCopyState] = useState<{ pairingId: string; status: "ok" | "err" } | null>(null);
  const [showLink, setShowLink] = useState(false);

  const dialogRef = useDialogFocus({
    enabled: open,
    onClose,
    initialFocus: "[data-safe-cancel]"
  });

  const qr = useMemo(
    () => (open && pair && !expired && !pairedDevice ? renderSVG(pair.url, { pixelSize: 5, border: 2 }) : ""),
    [open, pair, expired, pairedDevice]
  );

  if (!open || !pair) return null;

  const isCopied = copyState?.pairingId === pair.pairingId && copyState.status === "ok";
  const copyFailed = copyState?.pairingId === pair.pairingId && copyState.status === "err";
  const protocolVersion = pair.offerVersion ?? (pair.url.includes("#pk=") ? 2 : 1);

  const handleCopyLink = async () => {
    if (pairedDevice || pair.expiresAt <= Date.now()) return;
    const ok = await copyTextWithFallback(pair.url);
    setCopyState({ pairingId: pair.pairingId, status: ok ? "ok" : "err" });
  };

  const content = (
    <div
      className="oc-dialog-backdrop fixed inset-0 z-[220] flex items-center justify-center p-4"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-remote-pairing-dialog
        className="oc-dialog-surface flex max-h-[92vh] w-[520px] max-w-full select-text flex-col overflow-y-auto"
      >
        <div className="flex items-start justify-between gap-3 px-6 pt-5 pb-1">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${
                pairedDevice ? "bg-green-bg text-green" : "bg-active text-blue"
              }`}
            >
              {pairedDevice ? <CheckCircle2 size={18} aria-hidden /> : <QrCode size={17} aria-hidden />}
            </span>
            <div className="min-w-0">
              <h2 id={titleId} className="m-0 text-[16px] font-semibold tracking-[-0.01em] text-fg">
                {pairedDevice
                  ? (en ? "Device paired" : "设备配对成功")
                  : (en ? "Pair mobile device" : "配对手机或远程设备")}
              </h2>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-fg-muted">
                <span>E2EE v{protocolVersion}</span>
                {!pairedDevice && !expired && (
                  <>
                    <span>·</span>
                    <span className="tabular-nums">
                      {en ? `Expires in ${formatCountdown(pair.expiresAt - now)}` : `剩余 ${formatCountdown(pair.expiresAt - now)}`}
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="-mr-1.5 -mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
            title={t("common.close")}
            aria-label={t("common.close")}
            onClick={onClose}
          >
            <X size={17} aria-hidden />
          </button>
        </div>

        <div className="px-6 pt-4 pb-5">
          {pairedDevice ? (
            <div className="rounded-xl bg-subtle p-4">
              <div className="flex items-center gap-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-green-bg text-green">
                  <Smartphone size={18} aria-hidden />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold text-fg">
                    {pairedDevice.clientName || (en ? "Paired device" : "已配对设备")}
                  </div>
                  <div className="mt-0.5 text-xs text-fg-muted">
                    {pairedDevice.online
                      ? (en ? "Connected and ready" : "已建立端到端加密连接")
                      : (en ? "Paired, establishing encrypted link…" : "已完成配对，正在建立加密连接…")}
                  </div>
                </div>
                <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  pairedDevice.online ? "bg-green-bg text-green" : "bg-active text-fg-muted"
                }`}>
                  {pairedDevice.online ? t("connection.remoteOnline") : (en ? "Connecting" : "连接中")}
                </span>
              </div>
            </div>
          ) : expired ? (
            <div className="rounded-xl bg-amber-bg px-4 py-4 text-xs leading-relaxed text-amber">
              <p className="m-0 font-medium">{t("connection.remoteExpired")}</p>
              <p className="m-0 mt-1 opacity-90">
                {en
                  ? "Pairing codes expire after 5 minutes for security. Generate a fresh code to continue."
                  : "出于安全考虑，配对码 5 分钟后自动失效。请重新生成后用手机扫码。"}
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
                <div
                  className="shrink-0 rounded-xl border border-line bg-white p-3 shadow-sm [&_svg]:block [&_svg]:h-[192px] [&_svg]:w-[192px]"
                  dangerouslySetInnerHTML={{ __html: qr }}
                />
                <div className="min-w-0 flex-1 space-y-2.5 text-xs leading-relaxed text-fg-muted">
                  <ol className="m-0 space-y-2 pl-4 text-fg">
                    <li>{en ? "Sign in with the same Ocira cloud account on your phone." : "在手机端（iOS / Android / 鸿蒙）登录同一个 Ocira 云账号。"}</li>
                    <li>{en ? "Open Pair Desktop on your phone and scan this QR code." : "打开手机端「配对桌面端」，扫描左侧二维码。"}</li>
                    <li>{en ? "Or copy the full pairing link and paste it into \"Use pairing link\"." : "若不便扫码，可复制完整配对链接，粘贴到手机端「使用配对链接」。"}</li>
                  </ol>
                  <div className="rounded-lg bg-subtle px-3 py-2 text-[11.5px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-fg-faint">{t("connection.remoteCode")}</span>
                      <span className="font-code text-sm font-semibold tracking-[0.18em] text-fg">{pair.code}</span>
                    </div>
                    <div className="mt-1 truncate text-[11px] text-fg-faint" title={accountLabel}>
                      {en ? "Account: " : "当前账号："}{accountLabel}
                    </div>
                    <div className="truncate text-[11px] text-fg-faint" title={relayUrl}>
                      {en ? "Server: " : "中继地址："}{relayUrl}
                    </div>
                  </div>
                </div>
              </div>

              <div className="rounded-lg bg-subtle p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-fg">{t("connection.remoteLink")}</span>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="oc-button oc-button--subtle px-2.5 py-1 text-xs"
                      onClick={() => setShowLink((v) => !v)}
                    >
                      {showLink ? <EyeOff size={13} aria-hidden /> : <Eye size={13} aria-hidden />}
                      {showLink ? (en ? "Hide link" : "隐藏链接") : (en ? "Show link" : "查看链接")}
                    </button>
                    <button
                      type="button"
                      className="oc-button oc-button--primary px-3 py-1 text-xs"
                      onClick={() => void handleCopyLink()}
                    >
                      <Copy size={13} aria-hidden />
                      {isCopied ? t("common.copied") : (en ? "Copy link" : "复制配对链接")}
                    </button>
                  </div>
                </div>
                {showLink && (
                  <input
                    type="text"
                    readOnly
                    value={pair.url}
                    aria-label={t("connection.remoteLink")}
                    onFocus={(event) => event.currentTarget.select()}
                    className="oc-field mt-2 w-full px-2.5 py-1.5 font-code text-[11px]"
                  />
                )}
                {copyFailed && (
                  <p role="alert" className="m-0 mt-2 text-[11.5px] text-red">
                    {en
                      ? "Clipboard access failed. Click \"Show link\" to copy manually or scan the QR code."
                      : "无法直接写入剪贴板，请点击「查看链接」手动复制，或直接使用手机扫码。"}
                  </p>
                )}
                <p className="m-0 mt-2 flex items-start gap-1.5 text-[11px] leading-relaxed text-fg-muted">
                  <Lock size={12} className="mt-0.5 shrink-0" aria-hidden />
                  <span>
                    {en
                      ? "The encryption key lives only in the QR code and # fragment of the full link. Share only with your own device."
                      : "端到端加密密钥只存在于二维码和完整链接的 # 片段中，请仅用于本人设备，切勿分享给他人。"}
                  </span>
                </p>
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 px-6 pb-4">
          {!pairedDevice && (
            <button
              type="button"
              disabled={busy}
              className={`oc-button px-3.5 py-1.5 text-[12.5px] disabled:opacity-50 ${
                expired ? "oc-button--primary" : "oc-button--subtle"
              }`}
              onClick={onRegenerate}
            >
              <RefreshCw size={13} className={busy ? "motion-safe:animate-spin" : undefined} aria-hidden />
              {en ? "Generate new code" : "重新生成配对码"}
            </button>
          )}
          <button
            type="button"
            data-safe-cancel
            className={`oc-button px-3.5 py-1.5 text-[12.5px] ${
              pairedDevice ? "oc-button--primary" : "oc-button--subtle"
            }`}
            onClick={onClose}
          >
            {pairedDevice ? (en ? "Done" : "完成") : t("common.close")}
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
