import React, { useState } from "react";
import { Eye, EyeOff, KeyRound, Loader2, Lock, ShieldCheck } from "lucide-react";

interface LoginPageProps {
  mode: "setup" | "login";
  busy: boolean;
  error: string | null;
  onSubmit: (password: string) => void;
}

export function LoginPage({ mode, busy, error, onSubmit }: LoginPageProps) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const isSetup = mode === "setup";
  const displayError = localError ?? error;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (isSetup) {
      if (password.length < 8) {
        setLocalError("访问密码至少 8 位");
        return;
      }
      if (password !== confirm) {
        setLocalError("两次输入的密码不一致");
        return;
      }
    } else if (!password) {
      setLocalError("请输入访问密码");
      return;
    }
    onSubmit(password);
  };

  return (
    <div className="auth-screen">
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10, marginBottom: 20 }}>
        <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="#0d0d0d" strokeWidth="1.7" strokeLinecap="round">
          <path d="M12 3v18" />
          <path d="M4.2 7.5l15.6 9" />
          <path d="M4.2 16.5l15.6-9" />
        </svg>
        <div style={{ textAlign: "center" }}>
          <div style={{ fontSize: 17, fontWeight: 600, lineHeight: 1.3 }}>MyAgent 桌面端</div>
          <div style={{ fontSize: 12, color: "var(--text-tertiary)", marginTop: 2 }}>本机 Agent 执行引擎 · 跨端远程审批</div>
        </div>
      </div>

      <form className="auth-card" onSubmit={handleSubmit}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
          {isSetup ? <ShieldCheck size={16} color="#1a7f37" /> : <Lock size={16} color="#5d5d5d" />}
          <span style={{ fontSize: 14, fontWeight: 600 }}>{isSetup ? "首次使用 · 设置访问密码" : "欢迎回来 · 登录"}</span>
        </div>
        <p style={{ margin: "0 0 14px", fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.6 }}>
          {isSetup
            ? "为本机 Agent 引擎设置访问密码。设置后，所有设备（Web / 手机 / CLI）连接本机都必须登录。"
            : "输入访问密码解锁本机 Agent 引擎，登录后 30 天内免密进入。"}
        </p>

        <div style={{ marginBottom: 12 }}>
          <label className="auth-label" htmlFor="myagent-password">
            {isSetup ? "访问密码（至少 8 位）" : "访问密码"}
          </label>
          <div style={{ position: "relative" }}>
            <input
              id="myagent-password"
              type={showPassword ? "text" : "password"}
              className="auth-input"
              value={password}
              autoFocus
              autoComplete={isSetup ? "new-password" : "current-password"}
              placeholder={isSetup ? "设置一个仅本机使用的密码" : "请输入访问密码"}
              onChange={(e) => {
                setPassword(e.target.value);
                setLocalError(null);
              }}
              disabled={busy}
            />
            <button
              type="button"
              tabIndex={-1}
              onClick={() => setShowPassword((v) => !v)}
              style={{
                position: "absolute",
                right: 8,
                top: "50%",
                transform: "translateY(-50%)",
                background: "none",
                border: "none",
                padding: 2,
                cursor: "pointer",
                color: "var(--text-tertiary)",
                display: "flex"
              }}
              aria-label={showPassword ? "隐藏密码" : "显示密码"}
            >
              {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </div>
        </div>

        {isSetup && (
          <div style={{ marginBottom: 12 }}>
            <label className="auth-label" htmlFor="myagent-confirm">
              确认密码
            </label>
            <input
              id="myagent-confirm"
              type={showPassword ? "text" : "password"}
              className="auth-input"
              style={{ paddingRight: 12 }}
              value={confirm}
              autoComplete="new-password"
              placeholder="再次输入密码"
              onChange={(e) => {
                setConfirm(e.target.value);
                setLocalError(null);
              }}
              disabled={busy}
            />
          </div>
        )}

        {displayError && <div className="auth-error">{displayError}</div>}

        <button type="submit" className="auth-submit" disabled={busy}>
          {busy ? <Loader2 size={15} className="spin" /> : <KeyRound size={15} />}
          <span>{busy ? "处理中..." : isSetup ? "设置密码并进入" : "登录"}</span>
        </button>
      </form>

      <div style={{ marginTop: 16, display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text-tertiary)" }}>
        <span className="status-dot" style={{ background: "#1a7f37" }} />
        <span>本机引擎已连接 · 密码 scrypt 加盐存储，永不离开本机</span>
      </div>
    </div>
  );
}