import { useEffect, useRef, useState } from "react";
import { isImageAttachment, type AttachmentDisplay } from "./document-attachments";
import { daemonRpc } from "./daemon-rpc";

export interface AttachmentPreview extends AttachmentDisplay {
  dataUrl?: string;
}

/** 无附件预览时的共享空对象常量，避免每次渲染产出新引用打断下游 React.memo */
export const EMPTY_ATTACHMENT_PREVIEWS: Record<string, AttachmentPreview> = Object.freeze({});

const cache = new Map<string, AttachmentPreview>();
const pending = new Set<string>();
const listeners = new Set<() => void>();

function notify() {
  for (const fn of listeners) fn();
}

function samePreviewRecord(a: Record<string, AttachmentPreview>, b: Record<string, AttachmentPreview>): boolean {
  if (a === b) return true;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((id) => a[id] === b[id]);
}

/** 从本地缓存构建预览映射；键值引用与上一份完全一致时直接复用上一份引用 */
export function readAttachmentPreviews(
  key: string,
  prev: Record<string, AttachmentPreview> = EMPTY_ATTACHMENT_PREVIEWS
): Record<string, AttachmentPreview> {
  if (!key) return EMPTY_ATTACHMENT_PREVIEWS;
  let result: Record<string, AttachmentPreview> | null = null;
  for (const id of key.split(",")) {
    const hit = cache.get(id);
    if (hit) {
      if (!result) result = {};
      result[id] = hit;
    }
  }
  const next = result ?? EMPTY_ATTACHMENT_PREVIEWS;
  return samePreviewRecord(prev, next) ? prev : next;
}

/** 发送消息前把本地已有 dataURL 写入缓存，避免发送后缩略图闪烁或短暂消失 */
export function seedAttachmentPreviews(items: Array<AttachmentPreview & { dataURL?: string }>) {
  let changed = false;
  for (const { dataURL, ...item } of items) {
    const url = item.dataUrl || dataURL;
    if (!item.id || (!url && !item.mimeType)) continue;
    cache.set(item.id, { ...item, name: item.name || item.id, dataUrl: url });
    changed = true;
  }
  if (changed) notify();
}

/** 批量读取并缓存图片附件预览（用于已发送用户消息缩略图与右侧「来源」卡片） */
export function useAttachmentPreviews(ids: string[]): Record<string, AttachmentPreview> {
  const key = [...new Set(ids.filter(Boolean))].sort().join(",");
  const [, setTick] = useState(0);
  const prevRef = useRef<Record<string, AttachmentPreview>>(EMPTY_ATTACHMENT_PREVIEWS);

  useEffect(() => {
    const onUpdate = () => setTick((t) => t + 1);
    listeners.add(onUpdate);
    return () => {
      listeners.delete(onUpdate);
    };
  }, []);

  useEffect(() => {
    if (!key) return;
    const unique = key.split(",");
    const missing = unique.filter((id) => !cache.has(id) && !pending.has(id));
    if (missing.length === 0) return;

    for (const id of missing) pending.add(id);
    void (async () => {
      try {
        // 老引擎可能忽略 metadataOnly 并返回内容，此时也不缓存文档字节。
        for (let from = 0; from < missing.length; from += 20) {
          const list = await daemonRpc.request<AttachmentPreview[]>("attachment.get", { ids: missing.slice(from, from + 20), metadataOnly: true });
          if (!Array.isArray(list)) continue;
          for (const { dataUrl, ...item } of list) {
            if (!item.id) continue;
            const image = isImageAttachment({ ...item, dataURL: dataUrl });
            if (!image || dataUrl) cache.set(item.id, { ...item, dataUrl: image ? dataUrl : undefined });
            else {
              const imageData = await daemonRpc.request<AttachmentPreview[]>("attachment.get", { ids: [item.id] }).catch(() => []);
              cache.set(item.id, { ...item, dataUrl: imageData?.[0]?.dataUrl });
            }
            notify();
          }
        }
      } catch {
        // 历史中的本地附件可能已被清理。
      } finally {
        for (const id of missing) pending.delete(id);
      }
    })();
  }, [key]);

  const next = readAttachmentPreviews(key, prevRef.current);
  prevRef.current = next;
  return next;
}
