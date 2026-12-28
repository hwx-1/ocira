import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Check, Globe, KeyRound, Loader2, Mail, Smartphone, X } from "lucide-react";
import { CLOUD_ERRORS, type CloudSession } from "@myagent/protocol-sdk";
import {
  CloudHttpError,
  fetchOAuthProviders,
  loginWithEmailCode,
  loginWithPhoneCode,
  sendEmailLoginCode,
  sendPhoneLoginCode,
  type OAuthProviderInfo
} from "../lib/cloud-client";
import { DEVICE_NAME } from "../lib/auth-storage";
import {
  COUNTRY_CODES,
  createOtpTicket,
  extractOtpDigits,
  formatOtpTarget,
  normalizeLoginEmail,
  normalizeLoginPhone,
  remainingCooldownSeconds,
  type AuthChannel,
  type OtpTicket
} from "../lib/login-flow";
import type { BrowserLoginState } from "../lib/browser-login";
import { loadPrefs } from "../lib/prefs";

import { OciraMark } from "./OciraMark";

const teamArt = Object.values(import.meta.glob<string>("../assets/welcome/b*.png", { eager: true, import: "default" }));

interface LoginPageProps {
  busy: boolean;
  error: string | null;
  browserWaiting: BrowserLoginState | null;
  browserError: string | null;
  onBrowserLogin: (provider: string) => void;
  onCancelBrowser: () => void;
  onCodeLoginSuccess: (session: CloudSession, base: string) => void | Promise<void>;
}

const PROVIDER_LABEL: Record<string, string> = { github: "GitHub", google: "Google" };

function GoogleMark() {
  return (
    <svg width={15} height={15} viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
      <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.55-.2-2.27H12v4.3h6.44a5.5 5.5 0 0 1-2.39 3.61v3h3.87c2.26-2.08 3.57-5.15 3.57-8.64Z" />
      <path fill="#34A853" d="M12 24c3.24 0 5.96-1.07 7.95-2.91l-3.87-3a7.17 7.17 0 0 1-10.68-3.76H1.4v3.09A12 12 0 0 0 12 24Z" />
      <path fill="#FBBC05" d="M5.4 14.33A7.2 7.2 0 0 1 5.02 12c0-.81.14-1.6.38-2.33V6.58H1.4a12 12 0 0 0 0 10.84l4-3.09Z" />
      <path fill="#EA4335" d="M12 4.75c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.4 6.58l4 3.09A7.17 7.17 0 0 1 12 4.75Z" />
    </svg>
  );
}

function GitHubMark() {
  return (
    <svg width={15} height={15} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="shrink-0">
      <path d="M12 .5A12 12 0 0 0 8.21 23.9c.6.11.82-.26.82-.58v-2.2c-3.34.73-4.04-1.42-4.04-1.42-.55-1.38-1.33-1.75-1.33-1.75-1.09-.74.08-.73.08-.73 1.2.09 1.84 1.24 1.84 1.24 1.07 1.83 2.8 1.3 3.49 1 .11-.78.42-1.3.76-1.6-2.66-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.12-.3-.54-1.52.12-3.17 0 0 1.01-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.29-1.55 3.3-1.23 3.3-1.23.66 1.65.24 2.87.12 3.17.77.84 1.24 1.91 1.24 3.22 0 4.61-2.81 5.62-5.49 5.92.43.37.82 1.1.82 2.22v3.29c0 .32.22.7.83.58A12 12 0 0 0 12 .5Z" />
    </svg>
  );
}

/**
 * Codex 式登录 / 注册页：
 * - 应用内直连：邮箱验证码 & 手机号短信验证码（免密，首次验证自动建号）
 * - 浏览器授权：Google / GitHub OAuth 及 Web 统一登录页回传
 */
export function LoginPage({
  busy,
  error,
  browserWaiting,
  browserError,
  onBrowserLogin,
  onCancelBrowser,
  onCodeLoginSuccess
}: LoginPageProps) {
  const [providers, setProviders] = useState<OAuthProviderInfo[] | null>(null);
  const [channel, setChannel] = useState<AuthChannel>("email");
  const [step, setStep] = useState<"input" | "code">("input");
  const [email, setEmail] = useState("");
  const [countryCode, setCountryCode] = useState("+86");
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [ticket, setTicket] = useState<OtpTicket | null>(null);
  const [submitting, setSubmitting] = useState<"send" | "verify" | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const codeInputRef = useRef<HTMLInputElement | null>(null);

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

  const currentTarget =
    channel === "email" ? normalizeLoginEmail(email) : normalizeLoginPhone(phone, countryCode);
  const activeChannel = step === "code" && ticket ? ticket.channel : channel;
  const activeTarget = step === "code" && ticket ? ticket.target : currentTarget;
  const cooldown = remainingCooldownSeconds(ticket, activeChannel, activeTarget, now);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [cooldown, ticket]);

  useEffect(() => {
    if (step === "code") {
      codeInputRef.current?.focus();
    }
  }, [step]);

  const isBusy = busy || submitting !== null;
  const displayError = localError ?? error ?? browserError;
  const beginBrowserLogin = (provider: string) => {
    setLocalError(null);
    setNotice(null);
    onBrowserLogin(provider);
  };
  const configured = (providers ?? []).filter((p) => p.configured);
  const canResume = Boolean(
    step === "input" && ticket && currentTarget && ticket.channel === channel && ticket.target === currentTarget && cooldown > 0
  );

  const switchChannel = (next: AuthChannel) => {
    if (isBusy || next === channel) return;
    setChannel(next);
    setLocalError(null);
    setNotice(null);
  };

  const handleSendCode = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (isBusy) return;
    const targetChannel = step === "code" && ticket ? ticket.channel : channel;
    const target =
      step === "code" && ticket
        ? ticket.target
        : targetChannel === "email"
          ? normalizeLoginEmail(email)
          : normalizeLoginPhone(phone, countryCode);

    if (!target) {
      setLocalError(targetChannel === "email" ? "请输入有效的邮箱地址" : "请输入有效的手机号");
      return;
    }

    if (step === "input" && remainingCooldownSeconds(ticket, targetChannel, target) > 0) {
      setLocalError(null);
      setStep("code");
      return;
    }

    setSubmitting("send");
    setLocalError(null);
    setNotice(null);
    try {
      const base = loadPrefs().cloudRelayUrl;
      try {
        if (targetChannel === "email") {
          await sendEmailLoginCode(base, target);
        } else {
          await sendPhoneLoginCode(base, target);
        }
        setNotice(
          targetChannel === "email"
            ? "验证码已发送，请查收邮件（开发模式请查看服务端控制台）"
            : "短信验证码已发送，请注意查收（开发模式请查看服务端控制台）"
        );
      } catch (err) {
        if (err instanceof CloudHttpError && err.code === CLOUD_ERRORS.RATE_LIMITED) {
          setNotice("请使用刚刚收到的验证码，或稍后重新发送");
        } else {
          throw err;
        }
      }
      if (targetChannel === "email") setEmail(target);
      setTicket(createOtpTicket(targetChannel, target));
      setNow(Date.now());
      setCode("");
      setStep("code");
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "验证码发送失败，请稍后重试");
    } finally {
      setSubmitting(null);
    }
  };

  const handleVerifyCode = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (isBusy || !ticket) return;
    if (code.length !== 6) {
      setLocalError("请输入 6 位数字验证码");
      return;
    }
    setSubmitting("verify");
    setLocalError(null);
    try {
      const base = loadPrefs().cloudRelayUrl;
      const session =
        ticket.channel === "email"
          ? await loginWithEmailCode(base, ticket.target, code, DEVICE_NAME)
          : await loginWithPhoneCode(base, ticket.target, code, DEVICE_NAME);
      await onCodeLoginSuccess(session, base);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "验证失败，请检查验证码后重试");
    } finally {
      setSubmitting(null);
    }
  };

  return (
    <div
      className="oc-login h-full bg-surface"
      data-tauri-drag-region
    >
      <div className="oc-welcome" aria-hidden data-tauri-drag-region>
        <OciraMark animated />
        <p>和你的智能体团队一起工作。</p>
        <div>{teamArt.map(src => <img key={src} alt="" src={src} draggable={false} />)}</div>
        <small>OCIRA　 /　 DESKTOP</small>
      </div>
      <div className="oc-login-scroll" data-tauri-drag-region>
      <div className="oc-login-form flex flex-col gap-5">
        <div className="flex flex-col items-center">
          <OciraMark animated />
          <h1 className="m-0 mt-3 text-[21px] font-semibold tracking-[-0.02em] text-fg">
            {step === "code" ? "输入验证码" : <>登录<span className="oc-login-name"> Ocira</span></>}
          </h1>
          <p className="m-0 mt-1 text-center text-xs leading-[1.5] text-fg-faint">
            {step === "code" && ticket
              ? `验证码已发送至 ${formatOtpTarget(ticket.channel, ticket.target)}，10 分钟内有效`
              : "首次验证将自动创建账号，一个账号通 Web · 桌面端 · 手机端"}
          </p>
        </div>

        {browserWaiting ? (
          <div className="flex w-full items-center gap-2.5 rounded-xl bg-subtle px-3.5 py-3 text-left text-fg-muted">
            <Loader2 size={18} className="shrink-0 animate-spin" />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <strong className="text-[12.5px] text-fg" role="status">
                {browserWaiting === "starting" ? "正在打开浏览器…" : browserWaiting === "retrying" ? "正在重新连接登录服务…" : "等待浏览器授权…"}
              </strong>
              <span className="text-[11px] leading-[1.5] text-fg-faint">
                {browserWaiting === "retrying" ? "请检查网络或系统代理，连接恢复后会自动继续" : "请在系统浏览器中完成登录，授权后这里会自动更新"}
              </span>
            </div>
            <button
              type="button"
              className="oc-button oc-button--subtle shrink-0 px-3 py-1.5 text-[12.5px]"
              onClick={onCancelBrowser}
            >
              <X size={13} />
              取消
            </button>
          </div>
        ) : step === "code" && ticket ? (
          <form className="flex w-full flex-col gap-3" onSubmit={(e) => void handleVerifyCode(e)}>
            <div className="oc-field flex h-11 items-center gap-2 px-3">
              <KeyRound size={15} className="shrink-0 text-fg-faint" />
              <input
                ref={codeInputRef}
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="输入 6 位验证码"
                aria-label="6 位验证码"
                maxLength={12}
                value={code}
                disabled={isBusy}
                onChange={(e) => {
                  setLocalError(null);
                  setCode(extractOtpDigits(e.target.value));
                }}
                className="oc-field-inner w-full text-center font-mono text-[17px] tracking-[0.28em] tabular-nums text-fg placeholder:font-sans placeholder:text-xs placeholder:tracking-normal placeholder:text-fg-faint"
              />
            </div>

            <button
              type="submit"
              className="oc-button oc-button--primary h-10 w-full rounded-xl text-[13.5px] font-medium"
              disabled={isBusy || code.length !== 6}
            >
              {submitting === "verify" ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />}
              <span>验证并登录</span>
            </button>

            <div className="flex items-center justify-between px-0.5 text-xs text-fg-muted">
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded px-1.5 py-1 hover:bg-hover hover:text-fg disabled:opacity-50"
                disabled={isBusy}
                onClick={() => {
                  setStep("input");
                  setCode("");
                  setLocalError(null);
                  setNotice(null);
                }}
              >
                <ArrowLeft size={13} />
                <span>{ticket.channel === "email" ? "更换邮箱" : "更换手机号"}</span>
              </button>
              <button
                type="button"
                className="rounded px-1.5 py-1 hover:bg-hover hover:text-fg disabled:opacity-50"
                disabled={isBusy || cooldown > 0}
                onClick={() => void handleSendCode()}
              >
                {submitting === "send" ? "发送中…" : cooldown > 0 ? `${cooldown} 秒后重发` : "重新发送"}
              </button>
            </div>
          </form>
        ) : (
          <div className="flex w-full flex-col gap-3">
            {/* Codex 式极简切换：邮箱 / 手机号 */}
            <div
              role="tablist"
              aria-label="登录方式"
              className="grid w-full grid-cols-2 rounded-xl bg-subtle p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={channel === "email"}
                disabled={isBusy}
                onClick={() => switchChannel("email")}
                className={`flex h-8 items-center justify-center gap-1.5 rounded-lg text-[12.5px] font-medium transition-colors ${
                  channel === "email"
                    ? "bg-surface text-fg shadow-xs"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                <Mail size={13.5} />
                <span>邮箱验证码</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={channel === "phone"}
                disabled={isBusy}
                onClick={() => switchChannel("phone")}
                className={`flex h-8 items-center justify-center gap-1.5 rounded-lg text-[12.5px] font-medium transition-colors ${
                  channel === "phone"
                    ? "bg-surface text-fg shadow-xs"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                <Smartphone size={13.5} />
                <span>手机号</span>
              </button>
            </div>

            <form className="flex w-full flex-col gap-2.5" onSubmit={(e) => void handleSendCode(e)}>
              <span className="text-xs text-fg-muted">{channel === "email" ? "邮箱地址" : "手机号"}</span>
              {channel === "email" ? (
                <div className="oc-field flex h-10 items-center gap-2 px-3">
                  <Mail size={14.5} className="shrink-0 text-fg-faint" />
                  <input
                    type="email"
                    autoFocus
                    autoComplete="email"
                    placeholder="you@example.com"
                    aria-label="邮箱地址"
                    value={email}
                    disabled={isBusy}
                    onChange={(e) => {
                      setLocalError(null);
                      setEmail(e.target.value);
                    }}
                    className="oc-field-inner w-full text-[13px] text-fg placeholder:text-fg-faint"
                  />
                </div>
              ) : (
                <div className="flex w-full gap-2">
                  <select
                    aria-label="国家或地区区号"
                    value={countryCode}
                    disabled={isBusy}
                    onChange={(e) => {
                      setLocalError(null);
                      setCountryCode(e.target.value);
                    }}
                    className="oc-field h-10 w-[88px] shrink-0 text-[12.5px] font-medium"
                  >
                    {COUNTRY_CODES.map((item) => (
                      <option key={item.code} value={item.code}>
                        {item.shortLabel}
                      </option>
                    ))}
                  </select>
                  <div className="oc-field flex h-10 flex-1 items-center gap-2 px-3">
                    <Smartphone size={14.5} className="shrink-0 text-fg-faint" />
                    <input
                      type="tel"
                      autoFocus
                      autoComplete="tel-national"
                      placeholder={countryCode === "+86" ? "请输入 11 位手机号" : "请输入手机号"}
                      aria-label="手机号"
                      value={phone}
                      disabled={isBusy}
                      onChange={(e) => {
                        setLocalError(null);
                        setPhone(e.target.value);
                      }}
                      className="oc-field-inner w-full text-[13px] tabular-nums text-fg placeholder:text-fg-faint"
                    />
                  </div>
                </div>
              )}

              <button
                type="submit"
                className="oc-button oc-button--primary h-10 w-full rounded-xl text-[13.5px] font-medium"
                disabled={isBusy || (channel === "email" ? !email.trim() : !phone.trim())}
              >
                {submitting === "send" && <Loader2 size={15} className="animate-spin" />}
                <span>{canResume ? "输入已收到的验证码" : "继续"}</span>
              </button>
            </form>

            <div className="flex items-center gap-3 py-0.5">
              <span className="h-px flex-1 bg-line" />
              <span className="text-[11px] text-fg-faint">或</span>
              <span className="h-px flex-1 bg-line" />
            </div>

            <div className="flex w-full flex-col gap-2">
              {configured.map((p) => (
                <button
                  type="button"
                  key={p.id}
                  className="oc-button oc-button--subtle h-10 w-full rounded-xl px-3.5 text-[13px]"
                  disabled={isBusy}
                  onClick={() => beginBrowserLogin(p.id)}
                >
                  {p.id === "google" ? <GoogleMark /> : p.id === "github" ? <GitHubMark /> : <Globe size={15} />}
                  <span>使用 {PROVIDER_LABEL[p.id] ?? p.id} 继续</span>
                </button>
              ))}
              <button
                type="button"
                className="oc-button oc-button--subtle h-10 w-full rounded-xl px-3.5 text-[13px]"
                disabled={isBusy}
                onClick={() => beginBrowserLogin("web")}
              >
                <Globe size={14.5} className="text-fg-muted" />
                <span>在浏览器中登录（Web 统一页）</span>
              </button>
            </div>
          </div>
        )}

        {displayError && (
          <div className="w-full rounded-xl bg-red-bg px-3 py-2 text-left text-xs leading-[1.5] text-red" role="alert">
            {displayError}
          </div>
        )}
        {notice && !displayError && (
          <div className="w-full rounded-xl bg-subtle px-3 py-2 text-left text-xs leading-[1.5] text-fg-muted" role="status">
            {notice}
          </div>
        )}

        <div className="mt-1 flex items-center justify-center gap-1.5 text-center text-[11px] text-fg-faint">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-green" />
          <span>支持邮箱 / 手机号免密注册登录；本机文件读写仅桌面端可用</span>
        </div>
      </div>
      </div>
    </div>
  );
}
