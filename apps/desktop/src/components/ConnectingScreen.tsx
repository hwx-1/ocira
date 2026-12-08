import React from "react";
import { Loader2, RefreshCw, WifiOff } from "lucide-react";

interface ConnectingScreenProps {
  offline: boolean;
  onRetry: () => void;
}

/** 云端引擎连接中 / 长时间未就绪的过渡页（Codex 浅色风格） */
export function ConnectingScreen({ offline, onRetry }: ConnectingScreenProps) {
  return (
    <div className="auth-screen" style={{ gap: 14 }}>
      <svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="#0d0d0d" strokeWidth="1.7" strokeLinecap="round">
        <path d="M12 3v18" />
        <path d="M4.2 7.5l15.6 9" />
        <path d="M4.2 16.5l15.6-9" />
      </svg>

      {offline ? (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--red)", fontSize: 14, fontWeight: 600 }}>
            <WifiOff size={16} />
            <span>云端引擎连接失败</span>
          </div>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.7, maxWidth: 320 }}>
            无法连接云端中继（relay.hwxzi.top）。请检查网络后重试；若持续失败，请确认云端服务运行正常。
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
            <span>正在连接云端 Agent 引擎...</span>
          </div>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-tertiary)" }}>经云端中继建立加密长连接，通常只需几秒钟</p>
        </>
      )}
    </div>
  );
}