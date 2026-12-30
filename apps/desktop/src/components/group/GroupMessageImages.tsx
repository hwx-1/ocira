import React, { useEffect, useMemo, useState } from "react";
import { AlertCircle, ChevronLeft, ChevronRight, ImageOff, Loader2, X } from "lucide-react";
import {
  normalizeGroupMessageMedia,
  type GroupImageRecognition
} from "@myagent/protocol-sdk";
import { toGroupMessageMediaSource, type GroupMessageMediaLike } from "../../lib/group-image-queue";
import { useAttachmentPreviews, type AttachmentPreview } from "../../lib/attachment-cache";

export interface GroupMessageImagesProps {
  message: GroupMessageMediaLike & { meta?: { imageRecognition?: GroupImageRecognition } | null };
  align?: "start" | "end";
  /** 可选覆盖预览映射（便于单元测试与 SSR 渲染）。 */
  previewsOverride?: Record<string, AttachmentPreview>;
}

interface ResolvedMessageImage {
  key: string;
  name: string;
  src?: string;
  loading: boolean;
  missing: boolean;
}

/** 群聊消息中的多图片展示组件：保序展示新协议 attachments 与历史内联 images，支持灯箱预览与降级占位。 */
export function GroupMessageImages({ message, align = "end", previewsOverride }: GroupMessageImagesProps) {
  const media = useMemo(() => normalizeGroupMessageMedia(toGroupMessageMediaSource(message)), [message]);
  const attachmentIds = useMemo(
    () => (previewsOverride ? [] : media.attachments.map((item) => item.id)),
    [media.attachments, previewsOverride]
  );
  const fetchedPreviews = useAttachmentPreviews(attachmentIds);
  const previews = previewsOverride ?? fetchedPreviews;

  const items = useMemo<ResolvedMessageImage[]>(() => {
    const fromAttachments = media.attachments.map((att, idx) => {
      const hit = previews[att.id];
      const src = hit?.dataUrl;
      return {
        key: `att:${att.id}:${idx}`,
        name: att.name || hit?.name || `图片 ${idx + 1}`,
        src,
        loading: !hit,
        missing: Boolean(hit && !src)
      };
    });
    const fromInline = media.images.map((src, idx) => ({
      key: `inline:${idx}`,
      name: `图片 ${fromAttachments.length + idx + 1}`,
      src,
      loading: false,
      missing: false
    }));
    return [...fromAttachments, ...fromInline];
  }, [media.attachments, media.images, previews]);

  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const previewable = useMemo(() => items.filter((item) => Boolean(item.src)), [items]);
  const previewIndex = previewKey ? previewable.findIndex((item) => item.key === previewKey) : -1;
  const previewItem = previewIndex >= 0 ? previewable[previewIndex] : null;

  useEffect(() => {
    if (previewKey && !previewItem) setPreviewKey(null);
  }, [previewKey, previewItem]);

  useEffect(() => {
    if (!previewItem) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setPreviewKey(null);
      } else if (event.key === "ArrowRight" && previewable.length > 1) {
        event.preventDefault();
        const next = previewable[(previewIndex + 1) % previewable.length];
        if (next) setPreviewKey(next.key);
      } else if (event.key === "ArrowLeft" && previewable.length > 1) {
        event.preventDefault();
        const prev = previewable[(previewIndex - 1 + previewable.length) % previewable.length];
        if (prev) setPreviewKey(prev.key);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewItem, previewIndex, previewable]);

  if (items.length === 0) return null;

  const recognition = message.meta?.imageRecognition;
  const recognitionNotice =
    recognition && (recognition.status === "failed" || recognition.status === "skipped")
      ? recognition.error?.message || (recognition.status === "skipped" ? "当前通道未启用图片识别" : "图片识别失败")
      : null;

  const single = items.length === 1;
  const alignClass = align === "end" ? "items-end" : "items-start";
  const gridAlignClass = align === "end" ? "justify-end" : "justify-start";

  return (
    <div className={`flex max-w-[85%] flex-col gap-1.5 ${alignClass}`} data-group-message-images>
      <div
        className={`flex flex-wrap gap-2 ${gridAlignClass}`}
        role="list"
        aria-label={`消息包含 ${items.length} 张图片`}
      >
        {items.map((item, idx) => (
          <div key={item.key} role="listitem" className="relative">
            {item.src ? (
              <button
                type="button"
                onClick={() => setPreviewKey(item.key)}
                title={`点击查看大图：${item.name}`}
                aria-label={`查看大图 ${item.name}`}
                className={`group/img relative block overflow-hidden rounded-xl border border-line/70 bg-subtle transition-transform hover:scale-[1.01] ${
                  single ? "max-h-[220px] max-w-[min(280px,70vw)]" : "h-[104px] w-[104px] sm:h-[116px] sm:w-[116px]"
                }`}
              >
                <img
                  src={item.src}
                  alt={item.name}
                  className={single ? "block max-h-[220px] max-w-full object-contain" : "block h-full w-full object-cover"}
                />
                {!single && (
                  <span
                    className="pointer-events-none absolute bottom-1 left-1 rounded bg-black/60 px-1 py-px text-[10px] font-medium leading-tight text-white tabular-nums"
                    aria-hidden
                  >
                    {idx + 1}
                  </span>
                )}
              </button>
            ) : (
              <div
                className={`flex flex-col items-center justify-center gap-1 rounded-xl border border-line/70 bg-subtle px-2.5 text-center text-[11px] text-fg-muted ${
                  single ? "h-[96px] w-[160px]" : "h-[104px] w-[104px]"
                }`}
                title={item.loading ? `正在加载图片：${item.name}` : `图片不可用：${item.name}`}
              >
                {item.loading ? (
                  <>
                    <Loader2 size={16} className="animate-spin text-fg-faint" aria-hidden />
                    <span className="max-w-full truncate">加载中…</span>
                  </>
                ) : (
                  <>
                    <ImageOff size={16} className="text-fg-faint" aria-hidden />
                    <span className="max-w-full truncate">{item.name}</span>
                  </>
                )}
              </div>
            )}
          </div>
        ))}
      </div>

      {recognitionNotice && (
        <div
          role="status"
          className="inline-flex max-w-full items-center gap-1 rounded-lg bg-amber-bg px-2 py-0.5 text-[11px] text-amber"
        >
          <AlertCircle size={12} className="shrink-0" aria-hidden />
          <span className="truncate">{recognitionNotice}</span>
        </div>
      )}

      {previewItem && previewItem.src && (
        <div
          className="fixed inset-0 z-[90] flex items-center justify-center bg-black/70 p-4 sm:p-6"
          role="dialog"
          aria-modal="true"
          aria-label={`预览图片 ${previewItem.name}`}
          onClick={() => setPreviewKey(null)}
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
                onClick={() => setPreviewKey(null)}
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
                    if (prev) setPreviewKey(prev.key);
                  }}
                >
                  <ChevronLeft size={18} aria-hidden />
                </button>
              )}
              <img
                src={previewItem.src}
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
                    if (next) setPreviewKey(next.key);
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
