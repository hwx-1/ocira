import React, { useEffect, useState } from "react";
import { AlertCircle, ChevronLeft, ChevronRight, Image as ImageIcon, Loader2, RotateCw, X } from "lucide-react";
import {
  GROUP_IMAGE_MAX_COUNT,
  type GroupImageQueueItem
} from "../../lib/group-image-queue";
import { attachmentSize } from "../../lib/document-attachments";

export interface GroupAttachmentQueueProps {
  items: readonly GroupImageQueueItem[];
  notice?: string | null;
  disabled?: boolean;
  onRemove: (localId: string) => void;
  onRetry: (localId: string) => void;
  onDismissNotice?: () => void;
}

/** 群聊输入框统一图片附件队列：缩略图预览、顺序序号、逐张删除、上传进度、失败重试与限制提示。 */
export function GroupAttachmentQueue({
  items,
  notice,
  disabled = false,
  onRemove,
  onRetry,
  onDismissNotice
}: GroupAttachmentQueueProps) {
  const [previewId, setPreviewId] = useState<string | null>(null);

  const previewable = items.filter((item) => Boolean(item.previewUrl));
  const previewIndex = previewId ? previewable.findIndex((item) => item.localId === previewId) : -1;
  const previewItem = previewIndex >= 0 ? previewable[previewIndex] : null;

  useEffect(() => {
    if (previewId && !previewItem) setPreviewId(null);
  }, [previewId, previewItem]);

  useEffect(() => {
    if (!previewItem) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setPreviewId(null);
      } else if (event.key === "ArrowRight" && previewable.length > 1) {
        event.preventDefault();
        const next = previewable[(previewIndex + 1) % previewable.length];
        if (next) setPreviewId(next.localId);
      } else if (event.key === "ArrowLeft" && previewable.length > 1) {
        event.preventDefault();
        const prev = previewable[(previewIndex - 1 + previewable.length) % previewable.length];
        if (prev) setPreviewId(prev.localId);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewItem, previewIndex, previewable]);

  if (items.length === 0 && !notice) return null;

  const uploadingCount = items.filter((item) => item.status === "reading" || item.status === "uploading").length;
  const failedCount = items.filter((item) => item.status === "error").length;

  return (
    <div className="gc-attach-queue mb-2 space-y-1.5" data-group-attachment-queue>
      {items.length > 0 && (
        <>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-muted" aria-live="polite">
            <span className="tabular-nums font-medium text-fg">
              已选 {items.length}/{GROUP_IMAGE_MAX_COUNT} 张图片
            </span>
            {uploadingCount > 0 && (
              <span className="inline-flex items-center gap-1 text-accent">
                <Loader2 size={11} className="animate-spin" aria-hidden />
                正在上传 {uploadingCount} 张…
              </span>
            )}
            {failedCount > 0 && (
              <span className="inline-flex items-center gap-1 text-red">
                <AlertCircle size={11} aria-hidden />
                {failedCount} 张上传失败，可重试或移除
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-start gap-2" role="list" aria-label="待发送图片附件队列">
            {items.map((item, idx) => {
              const isBusy = item.status === "reading" || item.status === "uploading";
              const isError = item.status === "error";
              const sizeText = attachmentSize(item.size);
              const titleText = isError
                ? `${item.name}（上传失败：${item.error ?? "请重试"}）`
                : isBusy
                  ? `${item.name}（正在上传 ${item.progress}%）`
                  : `${item.name}${sizeText ? ` · ${sizeText}` : ""}（点击查看大图）`;

              return (
                <div
                  key={item.localId}
                  role="listitem"
                  data-attachment-status={item.status}
                  className={`gc-attach-card relative flex h-[64px] w-[64px] shrink-0 flex-col overflow-hidden rounded-xl border bg-hover ${
                    isError ? "border-red/70 ring-1 ring-red/30" : "border-line/80"
                  }`}
                  title={titleText}
                >
                  {item.previewUrl ? (
                    <button
                      type="button"
                      className="h-full w-full cursor-zoom-in focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
                      aria-label={`预览第 ${idx + 1} 张图片 ${item.name}`}
                      onClick={() => setPreviewId(item.localId)}
                    >
                      <img
                        src={item.previewUrl}
                        alt={item.name}
                        className={`h-full w-full object-cover ${isBusy || isError ? "opacity-60" : ""}`}
                      />
                    </button>
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-fg-faint">
                      <ImageIcon size={20} aria-hidden />
                    </div>
                  )}

                  {/* 顺序角标：直观反映发送与识别顺序 */}
                  <span
                    className="pointer-events-none absolute bottom-1 left-1 rounded bg-black/65 px-1 py-px text-[9.5px] font-medium leading-tight text-white tabular-nums"
                    aria-hidden
                  >
                    {idx + 1}
                  </span>

                  {/* 上传中进度覆盖层 */}
                  {isBusy && (
                    <div
                      className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/45 px-1.5 text-white"
                      role="progressbar"
                      aria-label={`正在上传 ${item.name}`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={item.progress}
                    >
                      <Loader2 size={15} className="animate-spin" aria-hidden />
                      <span className="text-[10px] font-medium tabular-nums">{item.progress}%</span>
                      <div className="h-1 w-full overflow-hidden rounded-full bg-white/30">
                        <div
                          className="h-full rounded-full bg-white transition-[width] duration-150"
                          style={{ width: `${Math.max(8, Math.min(100, item.progress))}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {/* 上传失败与一键重试覆盖层 */}
                  {isError && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/60 p-1 text-white">
                      <button
                        type="button"
                        disabled={disabled}
                        className="inline-flex items-center gap-0.5 rounded-md bg-red px-1.5 py-0.5 text-[10px] font-medium text-white hover:opacity-90 disabled:opacity-50"
                        title={item.error ? `重试上传：${item.error}` : "重试上传"}
                        aria-label={`重试上传 ${item.name}`}
                        onClick={() => onRetry(item.localId)}
                      >
                        <RotateCw size={10} aria-hidden />
                        重试
                      </button>
                    </div>
                  )}

                  {/* 逐张移除按钮 */}
                  <button
                    type="button"
                    disabled={disabled}
                    className="absolute top-1 right-1 flex h-[18px] w-[18px] items-center justify-center rounded-full bg-black/65 text-white hover:bg-black/85 disabled:opacity-50"
                    title={`移除图片 ${item.name}`}
                    aria-label={`移除图片 ${item.name}`}
                    onClick={() => onRemove(item.localId)}
                  >
                    <X size={11} aria-hidden />
                  </button>
                </div>
              );
            })}
          </div>
        </>
      )}

      {notice && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl bg-red-bg px-2.5 py-1.5 text-[11.5px] leading-[1.5] text-red"
        >
          <AlertCircle size={13} className="mt-0.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 break-words">{notice}</span>
          {onDismissNotice && (
            <button
              type="button"
              className="shrink-0 rounded p-0.5 text-red/80 hover:bg-black/5 hover:text-red"
              aria-label="关闭图片提示"
              onClick={onDismissNotice}
            >
              <X size={12} aria-hidden />
            </button>
          )}
        </div>
      )}

      {previewItem && previewItem.previewUrl && (
        <div
          className="fixed inset-0 z-[90] flex items-center justify-center bg-black/70 p-4 sm:p-6"
          role="dialog"
          aria-modal="true"
          aria-label={`预览图片 ${previewItem.name}`}
          onClick={() => setPreviewId(null)}
        >
          <div
            className="relative flex max-h-full max-w-full flex-col items-center gap-2"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex w-full items-center justify-between gap-3 text-xs text-white/90">
              <span className="truncate font-medium">
                {previewIndex + 1}/{previewable.length} · {previewItem.name}
              </span>
              <button
                type="button"
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25"
                aria-label="关闭图片预览"
                onClick={() => setPreviewId(null)}
              >
                <X size={15} aria-hidden />
              </button>
            </div>
            <div className="relative flex items-center justify-center">
              {previewable.length > 1 && (
                <button
                  type="button"
                  className="mr-2 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25"
                  aria-label="上一张图片"
                  onClick={() => {
                    const prev = previewable[(previewIndex - 1 + previewable.length) % previewable.length];
                    if (prev) setPreviewId(prev.localId);
                  }}
                >
                  <ChevronLeft size={18} aria-hidden />
                </button>
              )}
              <img
                src={previewItem.previewUrl}
                alt={previewItem.name}
                className="max-h-[80vh] max-w-[82vw] rounded-xl object-contain shadow-2xl"
              />
              {previewable.length > 1 && (
                <button
                  type="button"
                  className="ml-2 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25"
                  aria-label="下一张图片"
                  onClick={() => {
                    const next = previewable[(previewIndex + 1) % previewable.length];
                    if (next) setPreviewId(next.localId);
                  }}
                >
                  <ChevronRight size={18} aria-hidden />
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
