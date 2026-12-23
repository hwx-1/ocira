"use client";

import { useEffect, useState } from "react";
import { ArrowLeft, Check, Github, Globe, Loader2, Mail, Smartphone } from "lucide-react";
import { formatCloudPhone, normalizeCloudPhone, type CloudSession } from "@myagent/protocol-sdk";
import { cloudApi, startOAuth } from "@/lib/cloud-api";
import { rpcErrorMessage } from "@/lib/workspace-tabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type AuthChannel = "email" | "phone";
type AuthView = "input" | "code";
type OAuthProvider = { id: "github" | "google"; configured: boolean };

const OAUTH_BUTTONS = [
  { id: "google" as const, label: "使用 Google 账号继续", icon: Globe },
  { id: "github" as const, label: "使用 GitHub 账号继续", icon: Github }
];

const COUNTRY_CODES = [
  { code: "+86", label: "+86" },
  { code: "+852", label: "+852" },
  { code: "+853", label: "+853" },
  { code: "+886", label: "+886" },
  { code: "+1", label: "+1" },
  { code: "+44", label: "+44" },
  { code: "+81", label: "+81" },
  { code: "+65", label: "+65" },
  { code: "+61", label: "+61" },
  { code: "+49", label: "+49" }
];

function extractDigits(raw: string): string {
  return raw
    .replace(/[０-９]/g, (digit) => String(digit.charCodeAt(0) - 0xff10))
    .replace(/\D/g, "")
    .slice(0, 6);
}

interface AuthPanelProps {
  onSuccess: (session: CloudSession) => void | Promise<void>;
  title?: string;
  subtitle?: string;
  /** 桌面端浏览器授权流 ID；存在时 OAuth 也会回传给桌面端 */
  desktopFlowId?: string;
}

/** Codex 式登录 / 注册面板：支持邮箱验证码、手机号短信验证码与 Google / GitHub OAuth（免密，首次验证自动建号）。 */
export function AuthPanel({
  onSuccess,
  title = "登录或注册 Ocira",
  subtitle = "首次验证自动创建账号，一个账号通三端",
  desktopFlowId
}: AuthPanelProps) {
  const [channel, setChannel] = useState<AuthChannel>("email");
  const [view, setView] = useState<AuthView>("input");
  const [email, setEmail] = useState("");
  const [countryCode, setCountryCode] = useState("+86");
  const [phone, setPhone] = useState("");
  const [activeTarget, setActiveTarget] = useState("");
  const [code, setCode] = useState("");
  const [cooldown, setCooldown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [providers, setProviders] = useState<OAuthProvider[] | null>(null);

  useEffect(() => {
    cloudApi
      .oauthProviders()
      .then((res) => setProviders(res.providers ?? []))
      .catch(() => setProviders([]));
  }, []);

  // 验证码重发倒计时（服务端 60s 限频，前端同步倒计时避免误触）
  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((s) => s - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      setError(rpcErrorMessage(err, "操作失败，请重试"));
    } finally {
      setBusy(false);
    }
  };

  const configuredProviders = (providers ?? []).filter((p) => p.configured);

  const resolveInputTarget = (): string | null => {
    if (channel === "email") {
      const normalized = email.trim().toLowerCase();
      return normalized.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) ? normalized : null;
    }
    return normalizeCloudPhone(phone, countryCode);
  };

  const handleSendCode = (e?: React.FormEvent) => {
    e?.preventDefault();
    const target = resolveInputTarget();
    if (!target) {
      setError(channel === "email" ? "请输入有效的邮箱地址" : "请输入有效的手机号");
      return;
    }
    void run(async () => {
      if (channel === "email") {
        await cloudApi.sendEmailCode(target);
        setEmail(target);
      } else {
        await cloudApi.sendPhoneCode(target);
      }
      setActiveTarget(target);
      setView("code");
      setCode("");
      setCooldown(60);
      setNotice(
        channel === "email"
          ? "验证码已发送：生产环境请查收邮件；开发模式查看 cloud-relay 控制台输出"
          : "短信验证码已发送：生产环境请查收短信；开发模式查看 cloud-relay 控制台输出"
      );
    });
  };

  const handleResend = () =>
    run(async () => {
      if (channel === "email") {
        await cloudApi.sendEmailCode(activeTarget);
      } else {
        await cloudApi.sendPhoneCode(activeTarget);
      }
      setCooldown(60);
      setNotice("验证码已重新发送");
    });

  const handleCodeLogin = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (code.length !== 6) {
      setError("请输入 6 位验证码");
      return;
    }
    void run(async () => {
      const session =
        channel === "email"
          ? await cloudApi.loginWithEmailCode(activeTarget, code, "Web 工作台")
          : await cloudApi.loginWithPhoneCode(activeTarget, code, "Web 工作台");
      await onSuccess(session);
    });
  };

  const displayTarget = channel === "phone" ? formatCloudPhone(activeTarget) : activeTarget;

  return (
    <div className="space-y-5">
      <div className="flex flex-col items-center text-center">
        <img src="/icon.png" alt="Ocira" className="h-14 w-14 rounded-2xl" />
        <h1 className="mt-4 text-title-sm font-semibold">{view === "code" ? "输入验证码" : title}</h1>
        <p className="mt-1.5 text-caption text-muted-foreground">
          {view === "code" ? `验证码已发送至 ${displayTarget}，10 分钟内有效` : subtitle}
        </p>
      </div>

      {view === "input" && (
        <div className="space-y-3">
          <div role="tablist" aria-label="登录方式" className="grid grid-cols-2 rounded-lg bg-secondary p-1">
            <button
              type="button"
              role="tab"
              aria-selected={channel === "email"}
              disabled={busy}
              onClick={() => {
                setChannel("email");
                setError(null);
                setNotice(null);
              }}
              className={`flex h-8 items-center justify-center gap-1.5 rounded-md text-caption font-medium transition-colors ${
                channel === "email"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Mail className="h-3.5 w-3.5" />
              邮箱验证码
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={channel === "phone"}
              disabled={busy}
              onClick={() => {
                setChannel("phone");
                setError(null);
                setNotice(null);
              }}
              className={`flex h-8 items-center justify-center gap-1.5 rounded-md text-caption font-medium transition-colors ${
                channel === "phone"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Smartphone className="h-3.5 w-3.5" />
              手机号
            </button>
          </div>

          <form onSubmit={handleSendCode} className="space-y-2.5">
            {channel === "email" ? (
              <Input
                type="email"
                placeholder="you@example.com"
                value={email}
                onChange={(e) => {
                  setError(null);
                  setEmail(e.target.value);
                }}
                aria-label="邮箱"
                disabled={busy}
              />
            ) : (
              <div className="flex gap-2">
                <select
                  aria-label="国家或地区区号"
                  value={countryCode}
                  disabled={busy}
                  onChange={(e) => {
                    setError(null);
                    setCountryCode(e.target.value);
                  }}
                  className="h-10 w-20 shrink-0 rounded-md border border-input bg-background px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {COUNTRY_CODES.map((item) => (
                    <option key={item.code} value={item.code}>
                      {item.label}
                    </option>
                  ))}
                </select>
                <Input
                  type="tel"
                  placeholder={countryCode === "+86" ? "请输入 11 位手机号" : "请输入手机号"}
                  value={phone}
                  onChange={(e) => {
                    setError(null);
                    setPhone(e.target.value);
                  }}
                  aria-label="手机号"
                  disabled={busy}
                />
              </div>
            )}
            <Button
              type="submit"
              disabled={busy || (channel === "email" ? !email.trim() : !phone.trim())}
              className="w-full gap-2"
            >
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : channel === "email" ? (
                <Mail className="h-4 w-4" />
              ) : (
                <Smartphone className="h-4 w-4" />
              )}
              发送验证码
            </Button>
          </form>

          {configuredProviders.length > 0 && (
            <>
              <div className="flex items-center gap-3 pt-1">
                <span className="h-px flex-1 bg-border" />
                <span className="text-caption text-muted-foreground">或</span>
                <span className="h-px flex-1 bg-border" />
              </div>
              <div className="space-y-2">
                {OAUTH_BUTTONS.filter(({ id }) => configuredProviders.some((p) => p.id === id)).map(
                  ({ id, label, icon: Icon }) => (
                    <Button
                      key={id}
                      type="button"
                      variant="outline"
                      onClick={() => startOAuth(id, desktopFlowId)}
                      disabled={busy}
                      className="w-full gap-2"
                    >
                      <Icon className="h-4 w-4" />
                      {label}
                    </Button>
                  )
                )}
              </div>
            </>
          )}
        </div>
      )}

      {view === "code" && (
        <form onSubmit={handleCodeLogin} className="space-y-3">
          <Input
            placeholder="6 位验证码"
            value={code}
            maxLength={12}
            inputMode="numeric"
            autoComplete="one-time-code"
            onChange={(e) => {
              setError(null);
              setCode(extractDigits(e.target.value));
            }}
            aria-label={channel === "phone" ? "短信验证码" : "邮箱验证码"}
            className="text-center font-mono text-base tracking-[0.25em] tabular-nums"
            disabled={busy}
          />
          <Button type="submit" disabled={busy || code.length !== 6} className="w-full gap-2">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
            登录 / 注册
          </Button>
          <div className="flex items-center justify-between">
            <button
              type="button"
              className="inline-flex items-center gap-1 text-caption text-muted-foreground hover:text-foreground"
              onClick={() => {
                setView("input");
                setCode("");
                setError(null);
                setNotice(null);
              }}
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              {channel === "phone" ? "更换手机号" : "更换邮箱"}
            </button>
            <button
              type="button"
              className="text-caption text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:no-underline disabled:opacity-60"
              onClick={handleResend}
              disabled={busy || cooldown > 0}
            >
              {cooldown > 0 ? `重新发送（${cooldown}s）` : "重新发送"}
            </button>
          </div>
        </form>
      )}

      {error && <p className="text-caption text-red-600" role="alert">{error}</p>}
      {notice && !error && <p className="text-caption text-emerald-700" role="status">{notice}</p>}
    </div>
  );
}
