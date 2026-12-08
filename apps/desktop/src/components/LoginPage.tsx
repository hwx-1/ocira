import React, { useState } from "react";
import { Eye, EyeOff, KeyRound, Loader2, Lock } from "lucide-react";

interface LoginPageProps {
  busy: boolean;
  error: string | null;
  onSubmit: (email: string, password: string) => void;
}

export function LoginPage({ busy, error, onSubmit }: LoginPageProps) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const displayError = localError ?? error;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (!email.trim()) {
      setLocalError("请输入云账户邮箱");
      return;
    }
    if (!password) {
      setLocalError("请输入密码");
      return;
    }
    onSubmit(email, password);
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
          <div style={{ fontSize: 12, color: "var(--text-tertiary)", marginTop: 2 }}>云端 Agent 执行引擎 · 跨端远程审批</div>
        </div>
      </div>

      <form className="auth-card" onSubmit={handleSubmit}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
          <Lock size={16} color="#5d5d5d" />
          <span style={{ fontSize: 14, fontWeight: 600 }}>登录云端账号</span>
        </div>
        <p style={{ margin: "0 0 14px", fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.6 }}>
          使用云端账号登录（与 Web 工作台同一账号）。登录后自动连接云端引擎，30 天内免密进入。
        </p>

        <div style={{ marginBottom: 12 }}>
          <label className="auth-label" htmlFor="myagent-email">
            云账户邮箱
          </label>
          <input
            id="myagent-email"
            type="email"
            className="auth-input"
            style={{ paddingRight: 12 }}
            value={email}
            autoFocus
            autoComplete="username"
            placeholder="you@example.com"
            onChange={(e) => {
              setEmail(e.target.value);
              setLocalError(null);
            }}
            disabled={busy}
          />
        </div>

        <div style={{ marginBottom: 12 }}>
          <label className="auth-label" htmlFor="myagent-password">
            密码
          </label>
          <div style={{ position: "relative" }}>
            <input
              id="myagent-password"
              type={showPassword ? "text" : "password"}
              className="auth-input"
              value={password}
              autoComplete="current-password"
              placeholder="请输入密码"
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

        {displayError && <div className="auth-error">{displayError}</div>}

        <button type="submit" className="auth-submit" disabled={busy}>
          {busy ? <Loader2 size={15} className="spin" /> : <KeyRound size={15} />}
          <span>{busy ? "登录中..." : "登录"}</span>
        </button>
      </form>

      <div style={{ marginTop: 16, display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text-tertiary)" }}>
        <span className="status-dot" style={{ background: "#1a7f37" }} />
        <span>没有账号？前往 Web 工作台（app.hwxzi.top）注册后再登录</span>
      </div>
    </div>
  );
}