import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Check, Copy, ExternalLink, FileText, FileType2, ImageOff, Images, Loader2, X
} from "lucide-react";
import { daemonRpc } from "../../lib/daemon-rpc";
import { loadPrefs } from "../../lib/prefs";
import { joinPath, type FsReadResult } from "../../lib/workspace-types";
import {
  AUTO_PREVIEW_MAX_BYTES,
  assetKindLabel,
  type GeneratedAssetView
} from "../../lib/generated-assets";

/**
 * 对话 / 群聊里「AI 生成素材」的可见化卡片：
 * - 图片类自动拉取缩略预览（≤3MB），点开看大图；超限或加载失败时退化为「打开」按钮
 * - 所有素材都能「打开」（按设置页「文件默认打开方式」调用系统程序）与「复制路径」
 * 素材是 daemon 真实写进项目的文件，卡片只是它的可视化入口，不做任何二次缓存。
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

interface GeneratedAssetCardsProps {
  assets: GeneratedAssetView[];
  /** 素材所属项目根目录（缺省时只能复制路径，不能打开/预览） */
  projectPath?: string;
}

export function GeneratedAssetCards({ assets, projectPath }: GeneratedAssetCardsProps) {
  const [lightbox, setLightbox] = useState<{ name: string; dataUrl: string; path: string } | null>(null);
  if (assets.length === 0) return null;
  const root = String(projectPath ?? "").trim();

  return (
    <div className="flex w-full flex-col gap-2">
      <div className="flex items-center gap-1.5 text-[11.5px] text-fg-muted">
        <Images size={12} className="shrink-0" />
        <span>{root ? `已生成素材 · 已写入项目（${assets.length}）` : `已生成素材（${assets.length}）`}</span>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-[repeat(auto-fill,minmax(210px,1fr))]">
        {assets.map((asset) => (
          <AssetCard
            key={asset.path}
            asset={asset}
            absPath={root ? joinPath(root, asset.path) : ""}
            onPreview={(payload) => setLightbox(payload)}
          />
        ))}
      </div>
      {lightbox && <AssetLightbox {...lightbox} onClose={() => setLightbox(null)} />}
    </div>
  );
}

function AssetCard({
  asset,
  absPath,
  onPreview
}: {
  asset: GeneratedAssetView;
  absPath: string;
  onPreview: (payload: { name: string; dataUrl: string; path: string }) => void;
}) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [copied, setCopied] = useState(false);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const isImage = asset.kind === "image";
  const tooBigForAuto = asset.bytes !== undefined && asset.bytes > AUTO_PREVIEW_MAX_BYTES;

  const loadPreview = useCallback(async () => {
    if (!absPath || !isImage) return;
    setLoading(true);
    setError(null);
    try {
      const result = await daemonRpc.request<FsReadResult>("fs.read", { path: absPath, encoding: "base64" });
      if (!aliveRef.current) return;
      if (result?.dataUrl) setDataUrl(result.dataUrl);
      else setError("这个文件无法预览，点击打开");
    } catch (err) {
      if (!aliveRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, [absPath, isImage]);

  // 图片素材自动加载缩略图：小图直接可见，大图等用户点「预览」
  useEffect(() => {
    if (!isImage || !absPath || tooBigForAuto) return;
    void loadPreview();
  }, [isImage, absPath, tooBigForAuto, loadPreview]);

  const openExternal = useCallback(async () => {
    if (!absPath) return;
    setOpening(true);
    setError(null);
    try {
      await daemonRpc.request("fs.openExternal", { path: absPath, app: loadPrefs().defaultFileOpener });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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

  return (
    <div className="group/asset flex min-w-0 flex-col overflow-hidden rounded-xl border border-line/70 bg-subtle/50">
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
              onClick={() => void loadPreview()}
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
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-[120] flex flex-col items-center justify-center gap-3 bg-black/70 p-6"
      role="dialog"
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
