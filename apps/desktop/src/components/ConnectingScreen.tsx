import React from "react";
import { Loader2, RefreshCw, WifiOff } from "lucide-react";

interface ConnectingScreenProps {
  offline: boolean;
  onRetry: () => void;
}

/** 本机引擎连接中 / 长时间未就绪的过渡页（Codex 浅色风格） */
export function ConnectingScreen({ offline, onRetry }: ConnectingScreenProps) {
  return (
    <div className="auth-screen" style={{ gap: 14 }}>
      <img src="/icon.png" alt="Ocira" width={48} height={48} style={{ borderRadius: 11 }} />

      {offline ? (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--red)", fontSize: 14, fontWeight: 600 }}>
            <WifiOff size={16} />
            <span>本机 Agent 引擎未就绪</span>
          </div>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.7, maxWidth: 320 }}>
            本机守护进程可能仍在启动或已退出。请确认应用托盘图标常驻后重试连接（ws://127.0.0.1:9527）。
          </p>
          <button type="button" className="btn btn-primary" onClick={onRetry}>
            <RefreshCw size={14} />
            <span>重试连接</span>
          </button>
        </>
      ) : (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text-primary)", fontSize: 14 }}>
            <Loader2 size={16} className="spin" color="#5d5d5d" />
            <span>正在连接本机 Agent 引擎...</span>
          </div>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-tertiary)" }}>本机守护进程启动中，通常只需几秒钟</p>
        </>
      )}
    </div>
  );
}
