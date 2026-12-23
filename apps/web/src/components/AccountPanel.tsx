"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  Activity,
  CheckCircle2,
  ChevronRight,
  Coins,
  Download,
  Loader2,
  LogOut,
  RefreshCw,
  Settings,
  Sparkles,
  UserRound,
  Wallet,
  XCircle
} from "lucide-react";
import { formatCloudPhone, type BillingOverview, type CloudUserProfile } from "@myagent/protocol-sdk";
import { cloudApi, ensureAccessToken } from "@/lib/cloud-api";
import { clearCloudSession, loadCloudSession, notifyCloudSessionChanged } from "@/lib/cloud-session";
import { rpcErrorMessage } from "@/lib/workspace-tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

interface AccountPanelProps {
  signedIn: boolean;
  nickname?: string;
  onLogin: () => void;
  onGoBilling: () => void;
  onGoSettings: () => void;
}

function fmt(n: number): string {
  return n.toLocaleString("zh-CN");
}

function errorMessage(err: unknown): string {
  if (err instanceof TypeError) return "网络连接失败，请检查网络后重试。";
  return rpcErrorMessage(err, "账户用量暂时无法加载，请稍后重试。");
}

function avatarText(user: CloudUserProfile | null, nickname?: string): string {
  const name = nickname?.trim() || user?.displayName || user?.email || user?.phone;
  return name ? Array.from(name)[0]?.toUpperCase() || "U" : "U";
}

function StatCard({
  label,
  icon: Icon,
  value,
  detail,
  loading
}: {
  label: string;
  icon: typeof Coins;
  value: string;
  detail: string;
  loading: boolean;
}) {
  return (
    <Card>
      <CardContent className="p-4">
        <div className="flex items-center gap-1.5 text-caption text-muted-foreground">
          <Icon className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{label}</span>
        </div>
        <div className="mt-2 min-h-7 text-xl font-semibold tabular-nums tracking-tight text-foreground">
          {loading ? <Loader2 className="mt-1 h-4 w-4 animate-spin" aria-label={`正在加载${label}`} /> : value}
        </div>
        <p className="mt-1 truncate text-caption text-muted-foreground" title={detail}>
          {detail}
        </p>
      </CardContent>
    </Card>
  );
}

/** 个人主页：云端身份 + 套餐/余额/30 天用量 + 真实功能入口。 */
export function AccountPanel({ signedIn, nickname = "", onLogin, onGoBilling, onGoSettings }: AccountPanelProps) {
  const [user, setUser] = useState<CloudUserProfile | null>(null);
  const [overview, setOverview] = useState<BillingOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const requestSeq = useRef(0);

  const refreshAccount = useCallback(async () => {
    if (!loadCloudSession()) return;
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(null);
    try {
      // 只续期一次，随后并行读取资料与账单，避免旋转 refreshToken 被并发使用。
      const token = await ensureAccessToken();
      const [profileResult, overviewResult] = await Promise.allSettled([
        cloudApi.me(token),
        cloudApi.billingOverview(token)
      ]);
      if (seq !== requestSeq.current) return;
      if (profileResult.status === "fulfilled") setUser(profileResult.value);
      if (overviewResult.status === "fulfilled") {
        setOverview(overviewResult.value);
      } else {
        setError(errorMessage(overviewResult.reason));
      }
    } catch (err) {
      if (seq === requestSeq.current) setError(errorMessage(err));
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!signedIn) {
      requestSeq.current += 1;
      setUser(null);
      setOverview(null);
      setError(null);
      setLoading(false);
      return;
    }

    setUser(loadCloudSession()?.user ?? null);
    void refreshAccount();

    return () => {
      requestSeq.current += 1;
    };
  }, [signedIn, refreshAccount]);

  const handleLogout = async () => {
    if (logoutBusy) return;
    setLogoutBusy(true);
    try {
      const session = loadCloudSession();
      if (session) await cloudApi.logout(session.refreshToken).catch(() => undefined);
    } finally {
      clearCloudSession();
      setUser(null);
      setOverview(null);
      notifyCloudSessionChanged();
      setLogoutBusy(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6 sm:px-6 sm:py-8">
      <header className="mb-5">
        <h1 className="text-xl font-semibold tracking-tight">个人主页</h1>
        <p className="mt-1 text-caption text-muted-foreground">账号、额度与常用设置</p>
      </header>

      {!signedIn ? (
        <Card>
          <CardContent className="flex flex-col items-start gap-5 p-5 sm:flex-row sm:items-center sm:p-6">
            <div className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-secondary text-foreground-secondary">
              <UserRound className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="text-base font-medium">登录后查看账号与用量</h2>
              <p className="mt-1 text-caption leading-5 text-muted-foreground">
                套餐、算力点余额和近 30 天请求会跟随云端账号。登录后即可继续对话。
              </p>
            </div>
            <Button onClick={onLogin} className="w-full shrink-0 sm:w-auto">
              登录 / 注册
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-4">
          <Card>
            <CardContent className="p-5 sm:p-6">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
                <div
                  className="grid h-14 w-14 shrink-0 select-none place-items-center rounded-full border border-border bg-secondary text-xl font-medium text-foreground"
                  aria-hidden="true"
                >
                  {avatarText(user, nickname)}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="max-w-full break-words text-lg font-semibold tracking-tight">
                      {user?.displayName || "云端用户"}
                    </h2>
                    {user &&
                      (user.emailVerified ? (
                        <Badge variant="success" className="gap-1">
                          <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                          邮箱已验证
                        </Badge>
                      ) : user.phoneVerified ? (
                        <Badge variant="success" className="gap-1">
                          <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                          手机已验证
                        </Badge>
                      ) : (
                        <Badge variant="warning" className="gap-1">
                          <XCircle className="h-3 w-3" aria-hidden="true" />
                          未验证
                        </Badge>
                      ))}
                  </div>
                  <p className="mt-1 break-all text-body text-muted-foreground">
                    {user?.email || (user?.phone ? formatCloudPhone(user.phone) : "正在读取账户信息…")}
                  </p>
                  <p className="mt-2 text-caption leading-5 text-muted-foreground">
                    {nickname ? `本机昵称：${nickname}。` : "本机昵称未设置。"}
                    昵称仅用于当前浏览器，不会同步到云端或其他设备。
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void handleLogout()}
                  disabled={logoutBusy}
                  className="w-full shrink-0 gap-1.5 sm:w-auto"
                >
                  {logoutBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {logoutBusy ? "退出中…" : "退出登录"}
                </Button>
              </div>
            </CardContent>
          </Card>

          {error && (
            <div
              role="alert"
              className="flex flex-col gap-2 rounded-xl border border-[color:var(--danger-border)] bg-[color:var(--danger-bg)] px-3.5 py-3 text-caption text-[color:var(--danger-fg)] sm:flex-row sm:items-center sm:justify-between"
            >
              <span className="min-w-0 break-words">{error}</span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void refreshAccount()}
                disabled={loading}
                className="h-7 shrink-0 gap-1 self-start px-2 text-current hover:bg-muted hover:text-current sm:self-auto"
              >
                {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                重试
              </Button>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 min-[480px]:grid-cols-3">
            <StatCard
              label="当前套餐"
              icon={Sparkles}
              loading={loading && !overview}
              value={overview?.plan.name ?? "暂不可用"}
              detail={
                overview
                  ? overview.planExpiresAt
                    ? `有效期至 ${new Date(overview.planExpiresAt).toLocaleDateString("zh-CN")}`
                    : "免费档长期有效"
                  : "套餐信息加载后显示"
              }
            />
            <StatCard
              label="算力点余额"
              icon={Coins}
              loading={loading && !overview}
              value={overview ? fmt(overview.balance) : "—"}
              detail="可用于官方云模型请求"
            />
            <StatCard
              label="近 30 天"
              icon={Activity}
              loading={loading && !overview}
              value={overview ? `${fmt(overview.usage30d.requests)} 次请求` : "—"}
              detail={
                overview
                  ? `消耗 ${fmt(overview.usage30d.credits)} 点 · ${fmt(
                      overview.usage30d.inputTokens + overview.usage30d.outputTokens
                    )} tokens`
                  : "请求数、算力点与 tokens 消耗"
              }
            />
          </div>

          <section aria-labelledby="account-shortcuts">
            <h3 id="account-shortcuts" className="mb-2 px-1 text-caption font-medium text-muted-foreground">
              快捷入口
            </h3>
            <Card className="divide-y divide-border overflow-hidden">
              <button
                type="button"
                onClick={onGoBilling}
                className="group flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <Wallet className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block text-body font-medium">账单与订阅</span>
                  <span className="mt-0.5 block text-caption text-muted-foreground">套餐、兑换码、用量与账本明细</span>
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>

              <button
                type="button"
                onClick={onGoSettings}
                className="group flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <Settings className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block text-body font-medium">个人设置</span>
                  <span className="mt-0.5 block text-caption text-muted-foreground">外观、发送快捷键与本机昵称</span>
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>

              <Link
                href="/download"
                className="group flex w-full items-center gap-3 px-4 py-3.5 transition-colors hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <Download className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block text-body font-medium">桌面端与本地记忆</span>
                  <span className="mt-0.5 block text-caption leading-5 text-muted-foreground">
                    下载桌面端，管理本机记忆、项目与本地文件
                  </span>
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              </Link>
            </Card>
          </section>

          <p className="px-1 text-caption leading-5 text-muted-foreground">
            同一云端账号可在网页、桌面端与手机端登录使用，套餐、余额和云端用量互通。读写本地文件、执行终端命令及本机记忆管理仅桌面端提供。
          </p>
        </div>
      )}
    </div>
  );
}
