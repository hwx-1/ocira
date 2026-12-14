import React, { useCallback, useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { ArrowUpCircle, Loader2, RefreshCw, X } from "lucide-react";
import { loadPrefs } from "../lib/prefs";

/** Tauri 壳内才走真实更新器；mock.html 预览走演示后端；纯 web 部署隐藏 */
const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const isMockPreview = typeof window !== "undefined" && window.location.pathname.includes("mock.html");

type Phase = "idle" | "checking" | "available" | "downloading" | "ready" | "error";

interface UpdateLike {
  version: string;
  body?: string;
  downloadAndInstall: (onEvent: (ev: { event: string; data?: { contentLength?: number; chunkLength?: number } }) => void) => Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 更新源在部分网络下不可达（GitHub Releases），把底层报错转成可读文案 */
function updateErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/sending request|dns|timed? ?out|connect|network/i.test(raw)) {
    return "无法连接更新服务器，请检查网络或代理后重试";
  }
  return raw;
}

/** mock 预览演示后端：模拟检查到新版本与下载进度 */
const mockUpdate: UpdateLike = {
  version: "0.3.0",
  body: "演示更新包：群聊协作 + 应用内更新链路",
  async downloadAndInstall(onEvent) {
    onEvent({ event: "Started", data: { contentLength: 24_000_000 } });
    for (let i = 0; i < 10; i++) {
      await sleep(140);
      onEvent({ event: "Progress", data: { chunkLength: 2_400_000 } });
    }
    onEvent({ event: "Finished" });
  }
};

/**
 * 应用内更新横幅：启动时静默检查 GitHub Releases 的 latest.json；
 * 发现新版本 → 下载（带进度）→ 安装 → 一键重启完成更新。
 */
export function UpdateBanner() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [update, setUpdate] = useState<UpdateLike | null>(null);
  const [current, setCurrent] = useState("");
  const [percent, setPercent] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);

  const doCheck = useCallback(async (manual = false) => {
    if (!isTauri && !isMockPreview) return;
    setPhase("checking");
    setError(null);
    setDismissed(false);
    try {
      if (isMockPreview) {
        if (!manual) {
          setPhase("idle");
          return;
        }
        setCurrent("0.2.30");
        setUpdate(mockUpdate);
        setPhase("available");
        return;
      }
      setCurrent(await getVersion());
      const found: Update | null = await check();
      if (found) {
        setUpdate(found as unknown as UpdateLike);
        setPhase("available");
      } else {
        setUpdate(null);
        setPhase("idle");
      }
    } catch (err) {
      // 启动自动检查失败多半是断网/更新源不可达：静默跳过，不打扰使用；
      // 只有用户手动点「检查应用更新」时才把原因显示出来。
      if (!manual) {
        setPhase("idle");
        return;
      }
      setError(updateErrorMessage(err));
      setPhase("error");
    }
  }, []);

  useEffect(() => {
    // 个性化设置可关闭启动自动检查；手动「检查应用更新」不受影响
    if (loadPrefs().autoCheckUpdate) void doCheck();
    const manual = () => void doCheck(true);
    window.addEventListener("myagent:check-update", manual);
    return () => window.removeEventListener("myagent:check-update", manual);
  }, [doCheck]);

  const install = async () => {
    if (!update) return;
    setPhase("downloading");
    setPercent(0);
    let total = 0;
    let done = 0;
    try {
      await update.downloadAndInstall((ev) => {
        if (ev.event === "Started") total = ev.data?.contentLength ?? 0;
        else if (ev.event === "Progress") {
          done += ev.data?.chunkLength ?? 0;
          if (total > 0) setPercent(Math.min(99, Math.round((done / total) * 100)));
        } else if (ev.event === "Finished") setPercent(100);
      });
      setPhase("ready");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase("error");
    }
  };

  const restart = async () => {
    if (isMockPreview) {
      window.location.reload();
      return;
    }
    await relaunch();
  };

  if ((!isTauri && !isMockPreview) || dismissed || phase === "idle" || phase === "checking") return null;

  return (
    <div
      role="status"
      className="flex shrink-0 items-center justify-center gap-2 bg-subtle px-3 py-1.5 text-[12.5px]"
      // macOS 悬浮标题栏下横幅贴在窗口最顶端：自己铺满标题栏那条并让文字避开红绿灯
      data-titlebar-inset="banner"
      data-tauri-drag-region
    >
      {phase === "available" && update && (
        <>
          <ArrowUpCircle size={15} className="shrink-0 text-amber" />
          <span className="min-w-0 truncate text-fg-muted">
            发现新版本 <b className="text-fg">v{update.version}</b>
            {current && <span className="text-[11.5px] text-fg-faint">（当前 v{current}）</span>}
            {update.body ? ` · ${update.body.slice(0, 60)}` : ""}
          </span>
          <button
            type="button"
            className="flex shrink-0 items-center gap-1 rounded-full bg-accent px-3 py-1 text-xs font-medium text-accent-contrast hover:opacity-90"
            onClick={() => void install()}
          >
            下载并更新
          </button>
          <button
            type="button"
            className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg"
            title="稍后提醒"
            onClick={() => setDismissed(true)}
          >
            <X size={12} />
          </button>
        </>
      )}
      {phase === "downloading" && (
        <>
          <Loader2 size={14} className="shrink-0 animate-spin text-fg-muted" />
          <span className="min-w-0 truncate text-fg-muted">正在下载并安装 v{update?.version}…</span>
          <span className="h-1.5 w-[140px] shrink-0 overflow-hidden rounded-full bg-active">
            <span className="block h-full rounded-full bg-accent" style={{ width: `${percent}%` }} />
          </span>
          <span className="shrink-0 text-[11.5px] text-fg-faint">{percent}%</span>
        </>
      )}
      {phase === "ready" && (
        <>
          <ArrowUpCircle size={15} className="shrink-0 text-green" />
          <span className="min-w-0 truncate text-fg-muted">v{update?.version} 已安装，重启后生效</span>
          <button
            type="button"
            className="flex shrink-0 items-center gap-1 rounded-full bg-accent px-3 py-1 text-xs font-medium text-accent-contrast hover:opacity-90"
            onClick={() => void restart()}
          >
            <RefreshCw size={12} />
            立即重启
          </button>
        </>
      )}
      {phase === "error" && (
        <>
          <X size={14} className="shrink-0 text-red" />
          <span className="min-w-0 truncate text-fg-muted">检查更新失败：{error}</span>
          <button
            type="button"
            className="flex shrink-0 items-center gap-1 rounded-full bg-surface px-3 py-1 text-xs text-fg-muted hover:bg-hover"
            onClick={() => void doCheck(true)}
          >
            重试
          </button>
          <button
            type="button"
            className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg"
            onClick={() => setDismissed(true)}
          >
            <X size={12} />
          </button>
        </>
      )}
    </div>
  );
}