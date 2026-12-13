import { useEffect, useState } from "react";
import { daemonRpc } from "./daemon-rpc";

export interface AttachmentPreview {
  id: string;
  name: string;
  mimeType?: string;
  size?: number;
  dataUrl: string;
}

const cache = new Map<string, AttachmentPreview>();
const pending = new Set<string>();
const listeners = new Set<() => void>();

function notify() {
  for (const fn of listeners) fn();
}

/** 发送消息前把本地已有 dataURL 写入缓存，避免发送后缩略图闪烁或短暂消失 */
export function seedAttachmentPreviews(items: Array<{ id: string; name: string; dataURL?: string; dataUrl?: string }>) {
  let changed = false;
  for (const item of items) {
    const url = item.dataUrl || item.dataURL;
    if (!item.id || !url) continue;
    cache.set(item.id, { id: item.id, name: item.name || item.id, dataUrl: url });
    changed = true;
  }
  if (changed) notify();
}

/** 批量读取并缓存图片附件预览（用于已发送用户消息缩略图与右侧「来源」卡片） */
export function useAttachmentPreviews(ids: string[]): Record<string, AttachmentPreview> {
  const key = [...new Set(ids.filter(Boolean))].sort().join(",");
  const [, setTick] = useState(0);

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
    let cancelled = false;
    daemonRpc
      .request<AttachmentPreview[]>("attachment.get", { ids: missing })
      .then((list) => {
        if (Array.isArray(list)) {
          for (const item of list) {
            if (item?.id && item?.dataUrl) {
              cache.set(item.id, item);
            }
          }
        }
      })
      .catch(() => undefined)
      .finally(() => {
        for (const id of missing) pending.delete(id);
        if (!cancelled) notify();
      });

    return () => {
      cancelled = true;
    };
  }, [key]);

  const result: Record<string, AttachmentPreview> = {};
  if (!key) return result;
  for (const id of key.split(",")) {
    const hit = cache.get(id);
    if (hit) result[id] = hit;
  }
  return result;
}
