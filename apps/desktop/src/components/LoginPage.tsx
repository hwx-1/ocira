import { useEffect, useState } from "react";
import { Globe, Loader2, X } from "lucide-react";
import { fetchOAuthProviders, type OAuthProviderInfo } from "../lib/cloud-client";
import { loadPrefs } from "../lib/prefs";

interface LoginPageProps {
  busy: boolean;
  error: string | null;
  browserWaiting: boolean;
  browserError: string | null;
  onBrowserLogin: (provider: string) => void;
  onCancelBrowser: () => void;
}

const PROVIDER_LABEL: Record<string, string> = { github: "GitHub", google: "Google" };

/** Codex 式登录页：居中卡片 + 浏览器授权（GitHub / Google）；邮箱验证码登录在 Web 工作台完成 */
export function LoginPage({ busy, error, browserWaiting, browserError, onBrowserLogin, onCancelBrowser }: LoginPageProps) {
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

  const displayError = error ?? browserError;
  const configured = (providers ?? []).filter((p) => p.configured);

  return (
    <div className="auth-screen">
      <div className="login-card">
        <img src="/icon.png" alt="Ocira" width={56} height={56} style={{ borderRadius: 14 }} />
        <h1 className="login-title">登录 Ocira</h1>
        <p className="login-sub">一个账号通 Web · 桌面端 · 手机端</p>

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
          <p className="login-note">云端尚未配置 OAuth 应用，请前往 Web 工作台使用邮箱验证码登录。</p>
        )}

        {displayError && <div className="auth-error">{displayError}</div>}

        <div className="login-foot">
          <span className="status-dot" style={{ background: "#1a7f37" }} />
          <span>也可在 Web 工作台（app.hwxzi.top）用邮箱验证码登录，账号全端通用；本机文件读写仅桌面端可用</span>
        </div>
      </div>
    </div>
  );
}