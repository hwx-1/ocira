import React, { useState } from "react";
import { Eye, EyeOff, KeyRound, Loader2, Lock } from "lucide-react";

interface LocalUnlockPageProps {
  busy: boolean;
  error: string | null;
  onSubmit: (password: string) => void;
}

/** 本机引擎已设置访问密码时的解锁页（密码仅本机校验，scrypt 加盐存储） */
export function LocalUnlockPage({ busy, error, onSubmit }: LocalUnlockPageProps) {
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const displayError = localError ?? error;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (!password) {
      setLocalError("请输入访问密码");
      return;
    }
    onSubmit(password);
  };

  return (
    <div className="auth-screen">
      <div className="auth-card">
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
          <Lock size={16} color="#5d5d5d" />
          <span style={{ fontSize: 14, fontWeight: 600 }}>解锁本机引擎</span>
        </div>
        <p style={{ margin: "0 0 14px", fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.6 }}>
          本机 Agent 引擎已设置访问密码，输入后解锁并继续登录云端账号。
        </p>

        <form onSubmit={handleSubmit}>
          <div style={{ marginBottom: 12 }}>
            <label className="auth-label" htmlFor="myagent-password">
              访问密码
            </label>
            <div style={{ position: "relative" }}>
              <input
                id="myagent-password"
                type={showPassword ? "text" : "password"}
                className="auth-input"
                value={password}
                autoFocus
                autoComplete="current-password"
                placeholder="请输入访问密码"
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
            <span>{busy ? "处理中..." : "解锁并继续"}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
