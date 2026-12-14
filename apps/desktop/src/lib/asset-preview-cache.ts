/**
 * 「AI 生成素材」图片预览的会话级缓存。
 *
 * 素材所在的同一条回复可能在多处同时渲染（消息流、群聊讨论分栏、并行协作分栏、任务板、
 * 节点详情抽屉、任务线程），此前每张卡片各自持有一份 state 并各自发起 `fs.read`，
 * 同一张图会被反复读取多次。这里把读取结果提升到会话级（渲染进程内共享）：
 *
 * - 同一个文件（绝对路径 + 清单里的体积）只发起一次 `fs.read`，并发调用共享同一个 in-flight Promise
 * - 读取结果（dataUrl / 错误）跨组件挂载保留，分栏折叠再展开、切换视图都不会重新拉取
 * - 有内存上限：条目数 48 条、dataUrl 总量约 24MB，超出按 LRU 淘汰；正在被组件使用的条目不会被淘汰
 * - 失败结果同样缓存，避免反复重试同一个打不开的文件；用户点「重试 / 预览」时用 force 重新读取
 *
 * 注意：缓存键带上了清单里记录的体积（`absPath#bytes`），素材被同名重新生成且体积变化时会自动重新读取。
 */

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { daemonRpc } from "./daemon-rpc";
import type { FsReadResult } from "./workspace-types";

export interface AssetPreviewEntry {
  /** 读取成功时的 data URL */
  dataUrl?: string;
  /** 读取失败的原因（daemon 拒绝、文件过大等） */
  error?: string;
  /** 是否正在读取中 */
  loading: boolean;
}

interface CacheEntry extends AssetPreviewEntry {
  /** dataUrl 的字符数，用于估算内存占用 */
  chars: number;
  /** 最近一次被使用的时间戳，LRU 淘汰用 */
  touched: number;
}

/** 最多缓存的素材条目数 */
export const ASSET_PREVIEW_MAX_ENTRIES = 48;
/** 缓存的 dataUrl 字符总量上限（约 24MB 字符串，对应十几 MB 图片） */
export const ASSET_PREVIEW_MAX_CHARS = 24 * 1024 * 1024;

const entries = new Map<string, CacheEntry>();
/** 正在被组件挂载使用的条目：这些条目不允许被 LRU 淘汰，否则可见图片会突然消失 */
const pins = new Map<string, number>();
/** 正在进行的读取，用于并发去重 */
const inflight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 缓存键：绝对路径 + 清单里的体积（体积变化说明文件被重写过） */
export function assetPreviewKey(absPath: string, bytes?: number): string {
  const clean = String(absPath ?? "").trim();
  if (!clean) return "";
  return bytes === undefined ? clean : `${clean}#${bytes}`;
}

function totalChars(): number {
  let sum = 0;
  for (const entry of entries.values()) sum += entry.chars;
  return sum;
}

/** 超出上限时按「最久未使用」淘汰未被组件占用的条目 */
function evict(): void {
  if (entries.size <= ASSET_PREVIEW_MAX_ENTRIES && totalChars() <= ASSET_PREVIEW_MAX_CHARS) return;
  const candidates = [...entries.entries()]
    .filter(([key]) => (pins.get(key) ?? 0) === 0)
    .sort((a, b) => a[1].touched - b[1].touched);
  for (const [key] of candidates) {
    if (entries.size <= ASSET_PREVIEW_MAX_ENTRIES && totalChars() <= ASSET_PREVIEW_MAX_CHARS) break;
    entries.delete(key);
  }
}

function commit(key: string, entry: CacheEntry): void {
  entries.set(key, entry);
  evict();
  notify();
}

/** 已缓存的素材预览（没有则返回 undefined） */
export function peekAssetPreview(absPath: string, bytes?: number): AssetPreviewEntry | undefined {
  return entries.get(assetPreviewKey(absPath, bytes));
}

/** 当前缓存的条目数（测试 / 排查用） */
export function assetPreviewCacheSize(): number {
  return entries.size;
}

/**
 * 清空素材预览缓存（会话切走 / 需要强制刷新时调用）。
 * 正在被组件显示的条目（有挂载中的卡片）会保留，避免可见图片突然变成占位图。
 */
export function clearAssetPreviewCache(): void {
  let removed = false;
  for (const key of [...entries.keys()]) {
    if ((pins.get(key) ?? 0) > 0) continue;
    entries.delete(key);
    removed = true;
  }
  if (removed) notify();
}

/**
 * 读取一张素材图片的预览，命中缓存时不再发起 RPC。
 * `force=true` 时忽略已有结果重新读取（用户主动重试）。
 */
export function requestAssetPreview(
  absPath: string,
  options: { bytes?: number; force?: boolean } = {}
): Promise<void> {
  const path = String(absPath ?? "").trim();
  const key = assetPreviewKey(path, options.bytes);
  if (!key) return Promise.resolve();

  const existing = entries.get(key);
  if (existing?.loading) return inflight.get(key) ?? Promise.resolve();
  if (!options.force && existing && (existing.dataUrl || existing.error)) {
    // 命中缓存：只刷新 LRU 时间戳，不发通知（快照内容没变，避免无意义重渲染）
    entries.set(key, { ...existing, touched: Date.now() });
    return Promise.resolve();
  }

  const task = new Promise<void>((resolve) => {
    commit(key, { loading: true, chars: 0, touched: Date.now() });
    daemonRpc
      .request<FsReadResult>("fs.read", { path, encoding: "base64" })
      .then((result) => {
        if (result?.dataUrl) {
          commit(key, {
            dataUrl: result.dataUrl,
            loading: false,
            chars: result.dataUrl.length,
            touched: Date.now()
          });
        } else {
          commit(key, {
            error: "这个文件无法预览，点击打开",
            loading: false,
            chars: 0,
            touched: Date.now()
          });
        }
      })
      .catch((err: unknown) => {
        commit(key, {
          error: err instanceof Error ? err.message : String(err),
          loading: false,
          chars: 0,
          touched: Date.now()
        });
      })
      .finally(() => {
        inflight.delete(key);
        resolve();
      });
  });
  inflight.set(key, task);
  return task;
}

export interface AssetPreviewHandle {
  dataUrl?: string;
  error?: string;
  loading: boolean;
  /** 命中缓存则直接返回，缺失则读取（并发的同类读取自动合并） */
  load: () => Promise<void>;
  /** 忽略缓存重新读取（用户主动重试） */
  reload: () => Promise<void>;
}

/** 组件侧使用：订阅会话级缓存里的某张素材（`absPath` 为空时不读取） */
export function useAssetPreview(absPath: string, bytes?: number): AssetPreviewHandle {
  const path = String(absPath ?? "").trim();
  const key = assetPreviewKey(path, bytes);

  const getSnapshot = useCallback(() => (key ? entries.get(key) : undefined), [key]);
  const entry = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // 挂载期间占位（不被 LRU 淘汰），并刷新使用时间
  useEffect(() => {
    if (!key) return;
    pins.set(key, (pins.get(key) ?? 0) + 1);
    const current = entries.get(key);
    if (current) entries.set(key, { ...current, touched: Date.now() });
    return () => {
      const left = (pins.get(key) ?? 1) - 1;
      if (left <= 0) pins.delete(key);
      else pins.set(key, left);
      evict();
    };
  }, [key]);

  const load = useCallback(() => requestAssetPreview(path, { bytes }), [path, bytes]);
  const reload = useCallback(() => requestAssetPreview(path, { bytes, force: true }), [path, bytes]);

  return {
    dataUrl: entry?.dataUrl,
    error: entry?.error,
    loading: entry?.loading ?? false,
    load,
    reload
  };
}
