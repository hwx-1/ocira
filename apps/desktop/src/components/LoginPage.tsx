import React, { useEffect, useState } from "react";
import { Eye, EyeOff, Globe, KeyRound, Loader2, X } from "lucide-react";
import { fetchOAuthProviders, type OAuthProviderInfo } from "../lib/cloud-client";
import { loadPrefs } from "../lib/prefs";

interface LoginPageProps {
  busy: boolean;
  error: string | null;
  onSubmit: (email: string, password: string) => void;
  browserWaiting: boolean;
  browserError: string | null;
  onBrowserLogin: (provider: string) => void;
  onCancelBrowser: () => void;
}

const PROVIDER_LABEL: Record<string, string> = { github: "GitHub", google: "Google" };

/** Codex 式登录页：居中卡片 + 浏览器授权主入口 + 邮箱密码折叠备选 */
export function LoginPage({ busy, error, onSubmit, browserWaiting, browserError, onBrowserLogin, onCancelBrowser }: LoginPageProps) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [showLocal, setShowLocal] = useState(false);
  const [providers, setProviders] = useState<OAuthProviderInfo[] | null>(null);

  useEffect(() => {
    let alive = true;
    fetchOAuthProviders(loadPrefs().cloudRelayUrl)
      .then((list) => {
        if (alive) setProviders(list);
      })
      .catch(() => {
        if (alive) setProviders([]);
      });
    return () => {
      alive = false;
    };
  }, []);

  const displayError = localError ?? error ?? browserError;
  const configured = (providers ?? []).filter((p) => p.configured);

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
      <div className="login-card">
        <img src="/icon.png" alt="Ocira" width={56} height={56} style={{ borderRadius: 14 }} />
        <h1 className="login-title">登录 Ocira</h1>
        <p className="login-sub">云端 Agent 执行引擎 · 与 Web 工作台同一账号</p>

        {browserWaiting ? (
          <div className="login-waiting">
            <Loader2 size={18} className="spin" />
            <div className="login-waiting-text">
              <strong>等待浏览器授权…</strong>
              <span>已在系统浏览器打开授权页，完成登录后会自动回到这里</span>
            </div>
            <button type="button" className="btn btn-outline" onClick={onCancelBrowser}>
              <X size={13} />
              取消
            </button>
          </div>
        ) : (
          configured.length > 0 && (
            <div className="login-providers">
              {configured.map((p) => (
                <button
                  type="button"
                  key={p.id}
                  className="auth-submit login-browser-btn"
                  disabled={busy}
                  onClick={() => onBrowserLogin(p.id)}
                >
                  <Globe size={15} />
                  <span>在浏览器中继续（{PROVIDER_LABEL[p.id] ?? p.id}）</span>
                </button>
              ))}
            </div>
          )
        )}

        {providers !== null && configured.length === 0 && !browserWaiting && (
          <p className="login-note">云端尚未配置 OAuth 应用，请使用邮箱密码登录。</p>
        )}

        {displayError && <div className="auth-error">{displayError}</div>}

        {!showLocal ? (
          <button type="button" className="login-alt" onClick={() => setShowLocal(true)}>
            <KeyRound size={13} />
            使用邮箱密码登录
          </button>
        ) : (
          <form className="login-local" onSubmit={handleSubmit}>
            <div style={{ marginBottom: 10 }}>
              <label className="auth-label" htmlFor="ocira-email">
                云账户邮箱
              </label>
              <input
                id="ocira-email"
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
            <div style={{ marginBottom: 10 }}>
              <label className="auth-label" htmlFor="ocira-password">
                密码
              </label>
              <div style={{ position: "relative" }}>
                <input
                  id="ocira-password"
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
            <button type="submit" className="auth-submit" disabled={busy}>
              {busy ? <Loader2 size={15} className="spin" /> : <KeyRound size={15} />}
              <span>{busy ? "登录中..." : "登录"}</span>
            </button>
            <button type="button" className="login-alt" onClick={() => setShowLocal(false)}>
              返回浏览器授权
            </button>
          </form>
        )}

        <div className="login-foot">
          <span className="status-dot" style={{ background: "#1a7f37" }} />
          <span>没有账号？前往 Web 工作台（app.hwxzi.top）注册后再登录</span>
        </div>
      </div>
    </div>
  );
}