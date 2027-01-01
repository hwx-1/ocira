import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Check, Copy, ExternalLink, FolderOpen, Terminal } from "lucide-react";
import type { ExternalOpenerInfo } from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { useI18n } from "../lib/i18n";
import { usePrefs } from "../hooks/usePrefs";

interface OpenInEditorMenuProps {
  /** 要打开的目标路径（本地项目目录、或当前任务工作树目录） */
  path?: string;
  /** 可选提示：当前打开的是工作树目录 */
  isWorktree?: boolean;
  connected: boolean;
}

let cachedOpeners: ExternalOpenerInfo[] | null = null;
let openersPromise: Promise<ExternalOpenerInfo[]> | null = null;

function fetchOpeners(): Promise<ExternalOpenerInfo[]> {
  if (cachedOpeners) return Promise.resolve(cachedOpeners);
  if (!openersPromise) {
    openersPromise = daemonRpc
      .request<{ openers?: ExternalOpenerInfo[] }>("fs.listOpeners", {})
      .then((res) => {
        cachedOpeners = Array.isArray(res?.openers) ? res.openers : [];
        return cachedOpeners;
      })
      .catch(() => {
        openersPromise = null;
        return [];
      });
  }
  return openersPromise;
}

/** Reset cache in tests. */
export function resetExternalOpenersCache() {
  cachedOpeners = null;
  openersPromise = null;
}

function OpenerIcon({ kind, size = 13 }: { kind: ExternalOpenerInfo["kind"]; size?: number }) {
  if (kind === "file-manager") return <FolderOpen size={size} className="shrink-0 text-fg-muted" aria-hidden />;
  if (kind === "terminal") return <Terminal size={size} className="shrink-0 text-fg-muted" aria-hidden />;
  return <ExternalLink size={size} className="shrink-0 text-fg-muted" aria-hidden />;
}

/**
 * 顶部工具栏「在外部编辑器中打开」快捷入口（对齐 Codex 顶部 Open in Cursor / VS Code）：
 * - 左侧主按钮一键用首选编辑器（如 Cursor / VS Code）打开当前项目或工作树；
 * - 右侧下拉可切换任意已探测到的本机编辑器、访达/资源管理器或终端，并记住最近使用的编辑器。
 */
export function OpenInEditorMenu({ path, isWorktree = false, connected }: OpenInEditorMenuProps) {
  const { lang } = useI18n();
  const en = lang === "en";
  const { prefs, update: updatePrefs } = usePrefs();
  const [openers, setOpeners] = useState<ExternalOpenerInfo[]>(() => cachedOpeners ?? []);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!connected) return;
    let alive = true;
    void fetchOpeners().then((list) => {
      if (alive) setOpeners(list);
    });
    return () => {
      alive = false;
    };
  }, [connected]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: Event) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const preferred = useMemo(() => {
    const saved = prefs.defaultFileOpener.trim();
    if (saved) {
      const hit = openers.find(
        (item) => item.app.toLowerCase() === saved.toLowerCase() || item.name.toLowerCase() === saved.toLowerCase()
      );
      if (hit) return hit;
      return { id: "custom", name: saved, app: saved, kind: "editor" as const };
    }
    return (
      openers.find((item) => item.kind === "editor") ??
      openers[0] ?? {
        id: "system",
        name: en ? "Open" : "外部打开",
        app: "",
        kind: "file-manager" as const
      }
    );
  }, [openers, prefs.defaultFileOpener, en]);

  const target = (path ?? "").trim();
  if (!target) return null;

  const launch = async (opener: ExternalOpenerInfo) => {
    if (!connected || busy) return;
    setBusy(true);
    setError(null);
    try {
      await daemonRpc.request("fs.openExternal", { path: target, app: opener.app || undefined });
      if (opener.kind === "editor" && opener.app && opener.app !== prefs.defaultFileOpener) {
        updatePrefs({ defaultFileOpener: opener.app });
      }
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setOpen(true);
    } finally {
      setBusy(false);
    }
  };

  const copyPath = () => {
    void navigator.clipboard?.writeText(target).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    });
  };

  const mainTitle = en
    ? `Open ${isWorktree ? "worktree" : "project"} in ${preferred.name}\n${target}`
    : `在 ${preferred.name} 中打开${isWorktree ? "任务工作树" : "项目目录"}\n${target}`;

  return (
    <div ref={rootRef} className="relative flex shrink-0 items-center" data-open-in-editor>
      <div className="inline-flex h-7 items-center rounded-lg border border-line/80 bg-surface text-xs">
        <button
          type="button"
          disabled={!connected || busy}
          title={mainTitle}
          onClick={() => void launch(preferred)}
          className="inline-flex h-full items-center gap-1.5 rounded-l-lg px-2 text-[11.5px] font-medium text-fg hover:bg-hover disabled:opacity-45"
        >
          <OpenerIcon kind={preferred.kind} size={12} />
          <span className="max-w-[100px] truncate">{preferred.name}</span>
        </button>
        <button
          type="button"
          disabled={!connected}
          aria-label={en ? "Choose external editor" : "选择外部打开方式"}
          aria-expanded={open}
          title={en ? "Open in another app" : "选择其他编辑器或终端"}
          onClick={() => {
            setError(null);
            setOpen((v) => !v);
          }}
          className="inline-flex h-full items-center justify-center rounded-r-lg border-l border-line/70 px-1.5 text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-45"
        >
          <ChevronDown size={11} aria-hidden />
        </button>
      </div>

      {open && (
        <div
          role="menu"
          aria-label={en ? "Open in external app" : "外部打开方式"}
          className="oc-popover absolute top-full right-0 z-[80] mt-1.5 w-56 p-1.5"
        >
          <div className="px-2 pt-0.5 pb-1 text-[10.5px] text-fg-faint">
            {isWorktree
              ? en
                ? "Open task worktree in"
                : "打开当前任务工作树"
              : en
                ? "Open project folder in"
                : "打开当前项目目录"}
          </div>
          {openers.map((item) => {
            const active = item.app && item.app === preferred.app;
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                disabled={busy}
                onClick={() => void launch(item)}
                className="oc-button flex w-full items-center justify-start gap-2 px-2 py-1.5 text-left text-xs"
              >
                <OpenerIcon kind={item.kind} size={13} />
                <span className="min-w-0 flex-1 truncate">{item.name}</span>
                {active && <Check size={12} className="shrink-0 text-accent" aria-hidden />}
              </button>
            );
          })}
          {openers.length === 0 && (
            <button
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => void launch(preferred)}
              className="oc-button flex w-full items-center justify-start gap-2 px-2 py-1.5 text-left text-xs"
            >
              <FolderOpen size={13} className="shrink-0 text-fg-muted" aria-hidden />
              <span className="flex-1">{en ? "System default" : "系统默认打开"}</span>
            </button>
          )}
          <div className="mt-1 border-t border-line pt-1">
            <button
              type="button"
              role="menuitem"
              onClick={copyPath}
              className="oc-button flex w-full items-center justify-start gap-2 px-2 py-1.5 text-left text-xs text-fg-muted"
            >
              {copied ? <Check size={12} className="shrink-0 text-green" /> : <Copy size={12} className="shrink-0" />}
              <span className="flex-1">{copied ? (en ? "Copied path" : "已复制路径") : en ? "Copy folder path" : "复制目录路径"}</span>
            </button>
          </div>
          {error && (
            <div className="mt-1 rounded-md bg-red-bg px-2 py-1 text-[11px] leading-snug text-red">
              {error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
