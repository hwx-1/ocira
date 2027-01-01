import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Check, Copy, ExternalLink, Eye, FileText, FileType2, ImageOff, Images, Loader2, X
} from "lucide-react";
import { useDialogFocus } from "../../lib/dialog-focus";
import { daemonRpc } from "../../lib/daemon-rpc";
import { useAssetPreview } from "../../lib/asset-preview-cache";
import { loadPrefs } from "../../lib/prefs";
import { detectFilePreviewKind } from "../../lib/preview-types";
import { joinPath, type FsReadResult } from "../../lib/workspace-types";
import { usePreviewStore } from "../../store/preview";
import {
  AUTO_PREVIEW_MAX_BYTES,
  assetKindLabel,
  type GeneratedAssetView
} from "../../lib/generated-assets";

/**
 * 对话 / 群聊里「AI 生成素材」的可见化卡片：
 * - 图片类自动拉取缩略预览（≤3MB），点开看大图；超限或加载失败时退化为「打开」按钮
 * - 所有素材都能「打开」（按设置页「文件默认打开方式」调用系统程序）与「复制路径」
 * - `variant="compact"`：分栏 / 窄容器里一行一个素材（小缩略图 + 文件名 + 打开），信息不丢
 * 素材是 daemon 真实写进项目的文件，卡片只是它的可视化入口；
 * 预览读取结果走会话级缓存（`lib/asset-preview-cache`），同一张图在多处渲染只读一次。
 */

const AUTO_PREVIEW_HINT = `超过 ${Math.round(AUTO_PREVIEW_MAX_BYTES / 1024 / 1024)}MB，点击预览`;

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function KindIcon({ kind, size = 15 }: { kind: GeneratedAssetView["kind"]; size?: number }) {
  if (kind === "image") return <Images size={size} className="shrink-0 text-fg-muted" />;
  if (kind === "font") return <FileType2 size={size} className="shrink-0 text-fg-muted" />;
  return <FileText size={size} className="shrink-0 text-fg-muted" />;
}

function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text).catch(() => undefined);
  return Promise.resolve();
}

/** 收起态速览 / 头部的小标签：提示这条回复带了 N 个素材（展开分栏即可看到卡片） */
export function GeneratedAssetChip({ count, className = "" }: { count: number; className?: string }) {
  if (count <= 0) return null;
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full bg-accent/10 px-1.5 py-px text-[10px] font-medium whitespace-nowrap text-accent ${className}`}
    >
      <Images size={9} />
      {count} 个素材
    </span>
  );
}

interface GeneratedAssetCardsProps {
  assets: GeneratedAssetView[];
  /** 素材所属项目根目录（缺省时只能复制路径，不能打开/预览） */
  projectPath?: string;
  /** grid：消息流里的卡片网格；compact：分栏 / 抽屉 / 任务板里的紧凑行 */
  variant?: "grid" | "compact";
}

export function GeneratedAssetCards({ assets, projectPath, variant = "grid" }: GeneratedAssetCardsProps) {
  const [lightbox, setLightbox] = useState<{ name: string; dataUrl: string; path: string } | null>(null);
  if (assets.length === 0) return null;
  const root = String(projectPath ?? "").trim();
  const compact = variant === "compact";

  return (
    <div className="flex w-full flex-col gap-2">
      <div className="flex items-center gap-1.5 text-[11.5px] text-fg-muted">
        <Images size={12} className="shrink-0" />
        <span>{root ? `已生成素材 · 已写入项目（${assets.length}）` : `已生成素材（${assets.length}）`}</span>
      </div>
      {compact ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          {assets.map((asset) => (
            <AssetCard
              key={asset.path}
              asset={asset}
              absPath={root ? joinPath(root, asset.path) : ""}
              variant="row"
              onPreview={(payload) => setLightbox(payload)}
            />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-[repeat(auto-fill,minmax(210px,1fr))]">
          {assets.map((asset) => (
            <AssetCard
              key={asset.path}
              asset={asset}
              absPath={root ? joinPath(root, asset.path) : ""}
              variant="card"
              onPreview={(payload) => setLightbox(payload)}
            />
          ))}
        </div>
      )}
      {lightbox && <AssetLightbox {...lightbox} onClose={() => setLightbox(null)} />}
    </div>
  );
}

type PreviewPayload = { name: string; dataUrl: string; path: string };

function AssetCard({
  asset,
  absPath,
  variant,
  onPreview
}: {
  asset: GeneratedAssetView;
  absPath: string;
  variant: "card" | "row";
  onPreview: (payload: PreviewPayload) => void;
}) {
  const [opening, setOpening] = useState(false);
  const [copied, setCopied] = useState(false);
  /** 打开（系统程序）失败的原因；预览读取失败由会话级缓存提供 */
  const [openError, setOpenError] = useState<string | null>(null);
  /** 用户点了缩略图但图还没加载完：加载完成后直接弹大图 */
  const [wantPreview, setWantPreview] = useState(false);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const isImage = asset.kind === "image";
  const docPreviewKind = detectFilePreviewKind(asset.path);
  const canInlineDocPreview = Boolean(docPreviewKind && absPath && !isImage);
  const [previewingDoc, setPreviewingDoc] = useState(false);
  const tooBigForAuto = asset.bytes !== undefined && asset.bytes > AUTO_PREVIEW_MAX_BYTES;

  // 预览读取走会话级缓存：同一张图在消息流 / 分栏 / 任务板多处渲染只发一次 fs.read
  const {
    dataUrl,
    error: previewError,
    loading,
    load: loadPreview,
    reload: reloadPreview
  } = useAssetPreview(isImage ? absPath : "", asset.bytes);
  const error = previewError ?? openError;
  /** 已有失败结果时，点击按「重试」处理（force 忽略缓存） */
  const loadOrRetry = useCallback(() => {
    void (previewError ? reloadPreview() : loadPreview());
  }, [previewError, reloadPreview, loadPreview]);

  // 图片素材自动加载缩略图：小图直接可见，大图等用户点「预览」
  useEffect(() => {
    if (!isImage || !absPath || tooBigForAuto) return;
    void loadPreview();
  }, [isImage, absPath, tooBigForAuto, loadPreview]);

  // 用户点了「先加载再预览」的缩略图：图到了就弹大图
  useEffect(() => {
    if (!wantPreview || !dataUrl) return;
    setWantPreview(false);
    onPreview({ name: asset.name, dataUrl, path: asset.path });
  }, [wantPreview, dataUrl, asset.name, asset.path, onPreview]);

  const requestPreview = useCallback(() => {
    if (!isImage) return;
    if (dataUrl) {
      onPreview({ name: asset.name, dataUrl, path: asset.path });
      return;
    }
    if (!absPath) return;
    setWantPreview(true);
    loadOrRetry();
  }, [isImage, dataUrl, absPath, loadOrRetry, onPreview, asset.name, asset.path]);

  const openDocPreview = useCallback(async () => {
    if (!absPath || !docPreviewKind || previewingDoc) return;
    setPreviewingDoc(true);
    setOpenError(null);
    try {
      const res = await daemonRpc.request<FsReadResult>("fs.read", { path: absPath });
      if (res.binary) throw new Error("该文件为二进制内容，请使用外部程序打开");
      usePreviewStore.getState().openPreview({
        title: asset.name,
        kind: docPreviewKind,
        content: res.content,
        source: "file",
        filePath: absPath,
        size: res.size,
        initialMode: "preview"
      });
    } catch (err) {
      if (aliveRef.current) setOpenError(err instanceof Error ? err.message : String(err));
    } finally {
      if (aliveRef.current) setPreviewingDoc(false);
    }
  }, [absPath, docPreviewKind, previewingDoc, asset.name]);

  const openExternal = useCallback(async () => {
    if (!absPath) return;
    setOpening(true);
    setOpenError(null);
    try {
      await daemonRpc.request("fs.openExternal", { path: absPath, app: loadPrefs().defaultFileOpener });
    } catch (err) {
      setOpenError(err instanceof Error ? err.message : String(err));
    } finally {
      if (aliveRef.current) setOpening(false);
    }
  }, [absPath]);

  const copyPath = () => {
    void copyText(asset.path).then(() => {
      if (!aliveRef.current) return;
      setCopied(true);
      window.setTimeout(() => aliveRef.current && setCopied(false), 1400);
    });
  };

  if (variant === "row") {
    return (
      <div className="group/asset flex min-w-0 items-center gap-2 rounded-lg bg-subtle px-2 py-1.5">
        {isImage ? (
          <button
            type="button"
            className="flex h-9 w-9 shrink-0 cursor-zoom-in items-center justify-center overflow-hidden rounded-md bg-surface/70"
            title={dataUrl ? "点击查看大图" : absPath ? (tooBigForAuto ? AUTO_PREVIEW_HINT : "加载预览") : "未绑定项目目录，无法预览"}
            onClick={requestPreview}
          >
            {dataUrl ? (
              <img src={dataUrl} alt={asset.name} className="h-full w-full object-cover" />
            ) : loading ? (
              <Loader2 size={12} className="animate-spin text-fg-faint" />
            ) : (
              <ImageOff size={13} className="text-fg-faint" />
            )}
          </button>
        ) : (
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-surface/70">
            <KindIcon kind={asset.kind} size={14} />
          </span>
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-fg" title={asset.path}>
              {asset.name}
            </span>
            <span className="shrink-0 text-[10px] text-fg-faint">{assetKindLabel(asset.kind)}</span>
          </div>
          <div className="flex min-w-0 items-center gap-1.5 text-[10.5px] text-fg-faint">
            <span className="min-w-0 flex-1 truncate font-code" title={asset.path}>{asset.path}</span>
            {asset.bytes !== undefined && <span className="shrink-0">{formatBytes(asset.bytes)}</span>}
          </div>
        </div>
        {canInlineDocPreview && (
          <button
            type="button"
            disabled={previewingDoc}
            title="在内置预览画布中直接浏览"
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-surface/80 px-1.5 text-[11px] font-medium text-fg transition-colors hover:bg-hover disabled:opacity-40"
            onClick={() => void openDocPreview()}
          >
            {previewingDoc ? <Loader2 size={11} className="animate-spin" /> : <Eye size={11} />}
            <span>预览</span>
          </button>
        )}
        <button
          type="button"
          disabled={!absPath || opening}
          title={absPath ? "用系统默认程序打开" : "未绑定项目目录，无法打开"}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-40"
          onClick={() => void openExternal()}
        >
          {opening ? <Loader2 size={11} className="animate-spin" /> : <ExternalLink size={11} />}
          <span>打开</span>
        </button>
        <button
          type="button"
          title="复制项目内相对路径"
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-fg-faint transition-colors hover:bg-hover hover:text-fg"
          onClick={copyPath}
        >
          {copied ? <Check size={11} className="text-green" /> : <Copy size={11} />}
        </button>
        {error && <div className="min-w-0 shrink break-words text-[10.5px] text-red">{error}</div>}
      </div>
    );
  }

  return (
    <div className="group/asset flex min-w-0 flex-col overflow-hidden rounded-xl bg-subtle">
      {isImage && (
        <div className="relative flex h-[132px] items-center justify-center bg-surface/60">
          {dataUrl ? (
            <button
              type="button"
              className="flex h-full w-full cursor-zoom-in items-center justify-center p-2"
              title="点击查看大图"
              onClick={() => onPreview({ name: asset.name, dataUrl, path: asset.path })}
            >
              <img src={dataUrl} alt={asset.name} className="max-h-full max-w-full rounded-md object-contain" />
            </button>
          ) : loading ? (
            <Loader2 size={16} className="animate-spin text-fg-faint" />
          ) : (
            <button
              type="button"
              className="flex h-full w-full flex-col items-center justify-center gap-1 text-[11.5px] text-fg-faint hover:bg-hover hover:text-fg"
              title={absPath ? (tooBigForAuto ? AUTO_PREVIEW_HINT : "加载预览") : "未绑定项目目录，无法预览"}
              onClick={loadOrRetry}
            >
              <ImageOff size={16} />
              <span>{absPath ? (tooBigForAuto ? "点击预览大图" : "点击加载预览") : "无法预览"}</span>
            </button>
          )}
        </div>
      )}
      <div className="flex min-w-0 flex-col gap-1.5 px-2.5 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <KindIcon kind={asset.kind} />
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-fg" title={asset.path}>
            {asset.name}
          </span>
          <span className="shrink-0 rounded-full bg-active px-1.5 py-px text-[10px] text-fg-muted">
            {assetKindLabel(asset.kind)}
          </span>
        </div>
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-fg-faint">
          <span className="min-w-0 flex-1 truncate font-code" title={asset.path}>{asset.path}</span>
          {asset.bytes !== undefined && <span className="shrink-0">{formatBytes(asset.bytes)}</span>}
        </div>
        <div className="flex items-center gap-1">
          {canInlineDocPreview && (
            <button
              type="button"
              disabled={previewingDoc}
              title="在内置预览画布中直接浏览"
              className="inline-flex h-6 items-center gap-1 rounded-md bg-surface/80 px-1.5 text-[11.5px] font-medium text-fg transition-colors hover:bg-hover disabled:opacity-40"
              onClick={() => void openDocPreview()}
            >
              {previewingDoc ? <Loader2 size={11} className="animate-spin" /> : <Eye size={11} />}
              <span>预览</span>
            </button>
          )}
          <button
            type="button"
            disabled={!absPath || opening}
            title={absPath ? "用系统默认程序打开" : "未绑定项目目录，无法打开"}
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-40"
            onClick={() => void openExternal()}
          >
            {opening ? <Loader2 size={11} className="animate-spin" /> : <ExternalLink size={11} />}
            <span>打开</span>
          </button>
          <button
            type="button"
            title="复制项目内相对路径"
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] text-fg-faint transition-colors hover:bg-hover hover:text-fg"
            onClick={copyPath}
          >
            {copied ? <Check size={11} className="text-green" /> : <Copy size={11} />}
            <span>{copied ? "已复制" : "路径"}</span>
          </button>
        </div>
        {error && <div className="break-words text-[11px] text-red">{error}</div>}
      </div>
    </div>
  );
}

function AssetLightbox({
  name,
  path,
  dataUrl,
  onClose
}: {
  name: string;
  path: string;
  dataUrl: string;
  onClose: () => void;
}) {
  const panelRef = useDialogFocus({ onClose, initialFocus: "button" });

  return (
    <div
      className="fixed inset-0 z-[120] flex flex-col items-center justify-center gap-3 bg-black/70 p-6"
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-label={name}
      onClick={onClose}
    >
      <div className="flex items-center gap-2 text-[12px] text-white/80">
        <span className="max-w-[60vw] truncate font-medium">{name}</span>
        <span className="font-code text-white/50">{path}</span>
        <button
          type="button"
          className="ml-2 rounded-md p-1 text-white/70 hover:bg-white/10 hover:text-white"
          title="关闭"
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
        >
          <X size={16} />
        </button>
      </div>
      <img
        src={dataUrl}
        alt={name}
        className="max-h-[80vh] max-w-[90vw] rounded-xl bg-white/5 object-contain shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      />
    </div>
  );
}
