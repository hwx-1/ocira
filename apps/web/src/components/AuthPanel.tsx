"use client";

import { useEffect, useState } from "react";
import { Check, Github, Globe, Loader2, Mail } from "lucide-react";
import type { CloudSession } from "@myagent/protocol-sdk";
import { cloudApi, startOAuth } from "@/lib/cloud-api";
import { rpcErrorMessage } from "@/lib/workspace-tabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type AuthView = "email" | "code";
type OAuthProvider = { id: "github" | "google"; configured: boolean };

const OAUTH_BUTTONS = [
  { id: "google" as const, label: "使用 Google 账号继续", icon: Globe },
  { id: "github" as const, label: "使用 GitHub 账号继续", icon: Github }
];

interface AuthPanelProps {
  onSuccess: (session: CloudSession) => void;
  title?: string;
  subtitle?: string;
}

/** 登录面板：OAuth 为主入口，邮箱验证码免密登录作为备选（未注册邮箱自动建号）。登录页与工作台内弹窗共用。 */
export function AuthPanel({ onSuccess, title = "登录 Ocira", subtitle = "云端 Agent 执行引擎 · 与桌面端同一账号" }: AuthPanelProps) {
  const [view, setView] = useState<AuthView>("email");
  const [email, setEmail] = useState("");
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

  const isConfigured = (id: "github" | "google") => (providers ?? []).some((p) => p.id === id && p.configured);
  const anyConfigured = providers !== null && (providers ?? []).some((p) => p.configured);

  const handleSendCode = () =>
    run(async () => {
      await cloudApi.sendEmailCode(email);
      setView("code");
      setCode("");
      setCooldown(60);
      setNotice("验证码已发送：生产环境请查收邮件；开发模式查看 cloud-relay 控制台输出");
    });

  const handleResend = () =>
    run(async () => {
      await cloudApi.sendEmailCode(email);
      setCooldown(60);
      setNotice("验证码已重新发送");
    });

  const handleCodeLogin = () =>
    run(async () => {
      onSuccess(await cloudApi.loginWithEmailCode(email, code, "Web 工作台"));
    });

  return (
    <div className="space-y-5">
      <div className="flex flex-col items-center text-center">
        <img src="/icon.png" alt="Ocira" className="h-14 w-14 rounded-2xl" />
        <h1 className="mt-4 text-title-sm font-semibold">{title}</h1>
        <p className="mt-1.5 text-caption text-muted-foreground">{subtitle}</p>
      </div>

      {view === "email" && (
        <div className="space-y-2">
          {OAUTH_BUTTONS.map(({ id, label, icon: Icon }) => (
            <Button
              key={id}
              onClick={() => startOAuth(id)}
              disabled={busy || !isConfigured(id)}
              title={isConfigured(id) ? undefined : "云端尚未配置该 OAuth 应用"}
              className="w-full gap-2"
            >
              <Icon className="h-4 w-4" />
              {label}
            </Button>
          ))}
          {providers !== null && !anyConfigured && (
            <p className="text-center text-caption text-muted-foreground">
              云端尚未配置 Google / GitHub OAuth 应用，暂只能用邮箱验证码登录。
            </p>
          )}
          <div className="flex items-center gap-3 pt-1">
            <span className="h-px flex-1 bg-border" />
            <span className="text-caption text-muted-foreground">或使用邮箱验证码</span>
            <span className="h-px flex-1 bg-border" />
          </div>
          <Input type="email" placeholder="邮箱" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="邮箱" />
          <p className="text-caption text-muted-foreground">
            验证码将发送至该邮箱，验证通过即登录；未注册的邮箱会自动创建账号，无需设置密码。
          </p>
          <Button onClick={handleSendCode} disabled={busy || !email} className="w-full gap-2">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mail className="h-4 w-4" />}
            发送验证码
          </Button>
        </div>
      )}

      {view === "code" && (
        <div className="space-y-3">
          <p className="text-caption text-muted-foreground">
            验证码已发送至 <span className="font-medium text-foreground">{email}</span>，10 分钟内有效。
          </p>
          <Input
            placeholder="6 位验证码"
            value={code}
            maxLength={6}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
            aria-label="邮箱验证码"
          />
          <Button onClick={handleCodeLogin} disabled={busy || code.length !== 6} className="w-full gap-2">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
            登录 / 注册
          </Button>
          <div className="flex gap-3">
            <button
              type="button"
              className="text-caption text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:no-underline disabled:opacity-60"
              onClick={handleResend}
              disabled={busy || cooldown > 0}
            >
              {cooldown > 0 ? `重新发送（${cooldown}s）` : "重新发送"}
            </button>
            <button
              type="button"
              className="text-caption text-muted-foreground underline underline-offset-2 hover:text-foreground"
              onClick={() => {
                setView("email");
                setCode("");
                setError(null);
                setNotice(null);
              }}
            >
              返回修改邮箱
            </button>
          </div>
        </div>
      )}

      {error && <p className="text-caption text-red-600">{error}</p>}
      {notice && <p className="text-caption text-emerald-700">{notice}</p>}
    </div>
  );
}
