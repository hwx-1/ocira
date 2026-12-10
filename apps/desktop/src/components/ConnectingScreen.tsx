import React from "react";
import { Loader2, RefreshCw, WifiOff } from "lucide-react";

interface ConnectingScreenProps {
  offline: boolean;
  onRetry: () => void;
}

/** 本机引擎连接中 / 长时间未就绪的过渡页（Codex 浅色风格） */
export function ConnectingScreen({ offline, onRetry }: ConnectingScreenProps) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3.5 bg-surface px-4 py-6 text-center">
      <img src="/icon.png" alt="Ocira" width={48} height={48} className="rounded-[11px]" />

      {offline ? (
        <>
          <div className="flex items-center gap-2 text-sm font-semibold text-red">
            <WifiOff size={16} />
            <span>本机 Agent 引擎未就绪</span>
          </div>
          <p className="m-0 max-w-[320px] text-xs leading-[1.7] text-fg-muted">
            本机引擎进程可能已退出。点「重试连接」会重新拉起引擎；若仍失败，请完全退出应用（含托盘图标）后重新打开。
          </p>
          <button
            type="button"
            className="flex items-center gap-1.5 rounded-full bg-accent px-3.5 py-1.5 text-[12.5px] font-medium text-accent-contrast hover:opacity-90"
            onClick={onRetry}
          >
            <RefreshCw size={14} />
            <span>重试连接</span>
          </button>
        </>
      ) : (
        <>
          <div className="flex items-center gap-2 text-sm text-fg">
            <Loader2 size={16} className="animate-spin text-fg-muted" />
            <span>正在连接本机 Agent 引擎...</span>
          </div>
          <p className="m-0 text-xs text-fg-faint">本机守护进程启动中，通常只需几秒钟</p>
        </>
      )}
    </div>
  );
}
