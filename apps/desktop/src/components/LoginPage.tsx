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
    <div className="flex h-full flex-col items-center justify-center bg-surface px-4 py-6 text-center">
      <div className="flex w-[380px] max-w-[calc(100vw-48px)] flex-col items-center gap-2 rounded-[20px] border border-line bg-surface px-8 pt-9 pb-6.5 shadow-[0_12px_40px_rgba(0,0,0,0.08)]">
        <img src="/icon.png" alt="Ocira" width={56} height={56} className="rounded-[14px]" />
        <h1 className="m-0 mt-2.5 text-[20px] font-semibold text-fg">登录 Ocira</h1>
        <p className="m-0 mb-3.5 text-center text-xs text-fg-faint">一个账号通 Web · 桌面端 · 手机端</p>

        {browserWaiting ? (
          <div className="flex w-full items-center gap-2.5 rounded-xl border border-line bg-subtle px-3.5 py-3 text-left text-fg-muted">
            <Loader2 size={18} className="shrink-0 animate-spin" />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <strong className="text-[12.5px] text-fg">等待浏览器授权…</strong>
              <span className="text-[11px] leading-[1.5] text-fg-faint">已在系统浏览器打开授权页，完成登录后会自动回到这里</span>
            </div>
            <button
              type="button"
              className="flex shrink-0 items-center gap-1.5 rounded-full border border-line-strong bg-surface px-3 py-1.5 text-[12.5px] font-medium text-fg hover:bg-hover"
              onClick={onCancelBrowser}
            >
              <X size={13} />
              取消
            </button>
          </div>
        ) : (
          configured.length > 0 && (
            <div className="flex w-full flex-col gap-2">
              {configured.map((p) => (
                <button
                  type="button"
                  key={p.id}
                  className="flex w-full items-center justify-center gap-2 rounded-full bg-accent px-3.5 py-2.5 text-[13px] font-semibold text-accent-contrast hover:opacity-90 disabled:opacity-60"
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
          <p className="m-0 text-center text-xs text-fg-muted">云端尚未配置 OAuth 应用，请前往 Web 工作台使用邮箱验证码登录。</p>
        )}

        {displayError && (
          <div className="w-full rounded-lg border border-red/30 bg-red-bg px-2.5 py-2 text-left text-xs leading-[1.5] text-red">
            {displayError}
          </div>
        )}

        <div className="mt-3.5 flex items-center gap-1.5 text-center text-[11px] text-fg-faint">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-green" />
          <span>也可在 Web 工作台（app.hwxzi.top）用邮箱验证码登录，账号全端通用；本机文件读写仅桌面端可用</span>
        </div>
      </div>
    </div>
  );
}
