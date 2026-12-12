"use client";

import { useCallback, useEffect, useState } from "react";
import { Coins, Gift, Loader2, Receipt, RefreshCw, Sparkles, Ticket, UserRound, Zap } from "lucide-react";
import type { BillingLedgerRow, BillingOverview, BillingPlan, BillingUsageRow } from "@myagent/protocol-sdk";
import { cloudApi, ensureAccessToken } from "@/lib/cloud-api";
import { CLOUD_SESSION_EVENT, loadCloudSession } from "@/lib/cloud-session";
import { rpcErrorMessage } from "@/lib/workspace-tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

interface BillingPanelProps {
  onGoAccount: () => void;
}

const LEDGER_KIND_LABEL: Record<string, string> = {
  grant: "周期发放",
  redeem: "兑换入账",
  usage: "用量扣减",
  adjust: "人工调整"
};

function fmt(n: number): string {
  return n.toLocaleString("zh-CN");
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function fmtPrice(cents: number): string {
  return cents === 0 ? "免费" : `¥${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
}

/**
 * 账单与订阅（商业化）：套餐 / 算力点余额 / 用量与账本 / 兑换码开通。
 * 在线支付渠道预留，当前以兑换码运营；BYOK 自带 Key 永久免费不计费。
 */
export function BillingPanel({ onGoAccount }: BillingPanelProps) {
  const [loggedIn, setLoggedIn] = useState(() => Boolean(loadCloudSession()));
  const [overview, setOverview] = useState<BillingOverview | null>(null);
  const [plans, setPlans] = useState<BillingPlan[]>([]);
  const [usage, setUsage] = useState<BillingUsageRow[]>([]);
  const [ledger, setLedger] = useState<BillingLedgerRow[]>([]);
  const [tableView, setTableView] = useState<"usage" | "ledger">("usage");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [code, setCode] = useState("");
  const [redeeming, setRedeeming] = useState(false);
  const [redeemNotice, setRedeemNotice] = useState<string | null>(null);
  const [redeemError, setRedeemError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!loadCloudSession()) {
      setLoggedIn(false);
      setOverview(null);
      return;
    }
    setLoggedIn(true);
    setLoading(true);
    setError(null);
    try {
      const token = await ensureAccessToken();
      const [ov, us, lg] = await Promise.all([
        cloudApi.billingOverview(token),
        cloudApi.billingUsage(token, 50),
        cloudApi.billingLedger(token, 30)
      ]);
      setOverview(ov);
      setUsage(us.usage);
      setLedger(lg.ledger);
    } catch (err) {
      setError(rpcErrorMessage(err, "账单加载失败，请重试"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    void cloudApi.billingPlans().then(({ plans }) => setPlans(plans)).catch(() => {});
    const onSession = () => void refresh();
    window.addEventListener(CLOUD_SESSION_EVENT, onSession);
    return () => window.removeEventListener(CLOUD_SESSION_EVENT, onSession);
  }, [refresh]);

  const handleRedeem = async () => {
    const trimmed = code.trim();
    if (!trimmed || redeeming) return;
    setRedeeming(true);
    setRedeemError(null);
    setRedeemNotice(null);
    try {
      const token = await ensureAccessToken();
      const result = await cloudApi.billingRedeem(token, trimmed);
      setCode("");
      setRedeemNotice(
        result.kind === "plan"
          ? `套餐开通成功，已发放 ${fmt(result.credits)} 算力点，当前余额 ${fmt(result.balance)}`
          : `充值成功：+${fmt(result.credits)} 算力点，当前余额 ${fmt(result.balance)}`
      );
      await refresh();
    } catch (err) {
      setRedeemError(rpcErrorMessage(err, "兑换失败，请检查兑换码"));
    } finally {
      setRedeeming(false);
    }
  };

  if (!loggedIn) {
    return (
      <div className="max-w-3xl mx-auto px-4 py-10">
        <Card>
          <CardContent className="py-10 text-center space-y-4">
            <div className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-muted">
              <UserRound className="h-6 w-6 text-muted-foreground" />
            </div>
            <div>
              <h2 className="text-lg font-semibold">登录云端账号后查看账单与订阅</h2>
              <p className="mt-1 text-caption text-muted-foreground">
                算力点余额、套餐与用量明细都跟随你的云端账号；本地自用模式（BYOK）无需登录、永久免费。
              </p>
            </div>
            <Button onClick={onGoAccount} className="gap-1.5">
              <UserRound className="h-4 w-4" />
              去登录 / 注册
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const nextGrantAt = overview ? overview.periodStartedAt + overview.plan.periodDays * 24 * 3600_000 : null;

  return (
    <div className="max-w-7xl mx-auto px-4 py-6 space-y-4">
      {/* 顶部概览 */}
      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Sparkles className="h-4 w-4" />
              当前套餐
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex items-center gap-2">
              <span className="text-2xl font-semibold">{overview?.plan.name ?? "..."}</span>
              {overview && overview.plan.id !== "free" && <Badge variant="success">生效中</Badge>}
            </div>
            <p className="mt-1 text-caption text-muted-foreground">
              {overview?.planExpiresAt
                ? `有效期至 ${new Date(overview.planExpiresAt).toLocaleDateString("zh-CN")}`
                : "免费档长期有效"}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Coins className="h-4 w-4" />
              算力点余额
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-semibold tabular-nums">{overview ? fmt(overview.balance) : "..."}</div>
            <p className="mt-1 text-caption text-muted-foreground">
              {nextGrantAt ? `下次周期发放 ${fmt(overview!.plan.periodCredits)} 点 · ${new Date(nextGrantAt).toLocaleDateString("zh-CN")}` : "每周期自动发放"}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Zap className="h-4 w-4" />
              近 30 天用量
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-semibold tabular-nums">{overview ? fmt(overview.usage30d.credits) : "..."} 点</div>
            <p className="mt-1 text-caption text-muted-foreground">
              {overview
                ? `${fmt(overview.usage30d.requests)} 次请求 · 输入 ${fmt(overview.usage30d.inputTokens)} / 输出 ${fmt(overview.usage30d.outputTokens)} tokens`
                : "统计中"}
            </p>
          </CardContent>
        </Card>
      </div>

      {error && (
        <div className="rounded-lg border border-[color:var(--danger-border)] bg-[color:var(--danger-bg)] px-3 py-2 text-caption text-[color:var(--danger-fg)] flex items-center justify-between">
          <span>{error}</span>
          <Button size="sm" variant="ghost" onClick={() => void refresh()} className="h-7 gap-1 text-caption">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            重试
          </Button>
        </div>
      )}

      {/* 兑换码 */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Ticket className="h-4 w-4" />
            兑换码开通 / 充值
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          <div className="flex gap-2">
            <Input
              value={code}
              onChange={(e) => {
                setCode(e.target.value);
                setRedeemError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleRedeem();
              }}
              placeholder="输入兑换码，例如 MYA-XXXX-XXXX-XXXX"
              aria-label="兑换码"
              className="max-w-sm font-mono"
              disabled={redeeming}
            />
            <Button onClick={() => void handleRedeem()} disabled={!code.trim() || redeeming} className="gap-1.5">
              {redeeming ? <Loader2 className="h-4 w-4 animate-spin" /> : <Gift className="h-4 w-4" />}
              {redeeming ? "兑换中..." : "立即兑换"}
            </Button>
          </div>
          {redeemNotice && (
            <div className="rounded-lg border border-[color:var(--success-border)] bg-[color:var(--success-bg)] px-3 py-2 text-caption text-[color:var(--success-fg)]">{redeemNotice}</div>
          )}
          {redeemError && (
            <div className="rounded-lg border border-[color:var(--danger-border)] bg-[color:var(--danger-bg)] px-3 py-2 text-caption text-[color:var(--danger-fg)]">{redeemError}</div>
          )}
          <p className="text-caption text-muted-foreground">
            兑换码可开通订阅套餐或直接充值算力点；在线支付渠道即将上线。BYOK（模型池自带 Key）不走云端计量，永久免费。
          </p>
        </CardContent>
      </Card>

      {/* 套餐目录 */}
      <div className="grid gap-4 md:grid-cols-3">
        {plans.map((plan) => {
          const current = overview?.plan.id === plan.id;
          return (
            <Card key={plan.id} className={plan.highlight ? "border-primary/40 ring-1 ring-primary/20" : ""}>
              <CardHeader className="pb-2">
                <CardTitle className="flex items-center justify-between text-sm">
                  <span>{plan.name}</span>
                  {current ? <Badge variant="success">当前套餐</Badge> : plan.highlight ? <Badge>推荐</Badge> : null}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <div>
                  <span className="text-2xl font-semibold">{fmtPrice(plan.priceCents)}</span>
                  {plan.priceCents > 0 && <span className="text-caption text-muted-foreground"> / {plan.periodDays} 天</span>}
                </div>
                <ul className="space-y-1.5 text-caption text-foreground-secondary">
                  {plan.features.map((f) => (
                    <li key={f} className="flex items-start gap-1.5">
                      <span className="mt-1 h-1 w-1 rounded-full bg-primary shrink-0" />
                      <span>{f}</span>
                    </li>
                  ))}
                </ul>
                <p className="text-[11px] text-muted-foreground">每周期发放 {fmt(plan.periodCredits)} 算力点 · 兑换码开通</p>
              </CardContent>
            </Card>
          );
        })}
      </div>

      {/* 模型费率 */}
      {overview && overview.pricing.length > 0 && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Receipt className="h-4 w-4" />
              官方云模型费率（算力点 / 1K tokens）
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto">
              <table className="w-full text-caption">
                <thead>
                  <tr className="border-b border-border text-left text-muted-foreground">
                    <th className="py-2 pr-4 font-medium">模型</th>
                    <th className="py-2 pr-4 font-medium">输入</th>
                    <th className="py-2 pr-4 font-medium">输出</th>
                    <th className="py-2 font-medium">档位</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.pricing.map((p) => (
                    <tr key={p.modelId} className="border-b border-border/60 last:border-0">
                      <td className="py-2 pr-4">
                        <span className="font-medium">{p.displayName}</span>
                        <span className="ml-2 font-mono text-[11px] text-muted-foreground">{p.modelId}</span>
                      </td>
                      <td className="py-2 pr-4 tabular-nums">{p.inputPer1k}</td>
                      <td className="py-2 pr-4 tabular-nums">{p.outputPer1k}</td>
                      <td className="py-2">{p.free ? <Badge variant="success">免费</Badge> : <Badge variant="secondary">计量</Badge>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}

      {/* 用量 / 账本明细 */}
      <Card>
        <CardHeader className="pb-2 flex flex-row items-center justify-between">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Receipt className="h-4 w-4" />
            明细
          </CardTitle>
          <div className="flex items-center gap-1 rounded-full bg-muted p-1">
            {(["usage", "ledger"] as const).map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => setTableView(v)}
                className={`rounded-full px-3 py-1 text-caption font-medium ${
                  tableView === v ? "bg-background shadow-sm text-foreground" : "text-muted-foreground"
                }`}
              >
                {v === "usage" ? "用量记录" : "算力点账本"}
              </button>
            ))}
          </div>
        </CardHeader>
        <CardContent>
          {tableView === "usage" ? (
            usage.length === 0 ? (
              <p className="py-6 text-center text-caption text-muted-foreground">暂无云网关用量记录（BYOK 本地模型不计费、不在此展示）</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-caption">
                  <thead>
                    <tr className="border-b border-border text-left text-muted-foreground">
                      <th className="py-2 pr-4 font-medium">时间</th>
                      <th className="py-2 pr-4 font-medium">模型</th>
                      <th className="py-2 pr-4 font-medium">输入 / 输出 tokens</th>
                      <th className="py-2 pr-4 font-medium">扣点</th>
                      <th className="py-2 font-medium">状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {usage.map((u) => (
                      <tr key={u.id} className="border-b border-border/60 last:border-0">
                        <td className="py-2 pr-4 whitespace-nowrap">{fmtTime(u.createdAt)}</td>
                        <td className="py-2 pr-4 font-mono text-[11px]">{u.modelId}</td>
                        <td className="py-2 pr-4 tabular-nums">{fmt(u.inputTokens)} / {fmt(u.outputTokens)}</td>
                        <td className="py-2 pr-4 tabular-nums">{u.credits > 0 ? `-${fmt(u.credits)}` : "0"}</td>
                        <td className="py-2">
                          {u.status === "ok" ? (
                            <Badge variant="success">成功</Badge>
                          ) : u.status === "aborted" ? (
                            <Badge variant="secondary">已中止</Badge>
                          ) : (
                            <Badge variant="warning">上游异常</Badge>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : ledger.length === 0 ? (
            <p className="py-6 text-center text-caption text-muted-foreground">暂无账本记录</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-caption">
                <thead>
                  <tr className="border-b border-border text-left text-muted-foreground">
                    <th className="py-2 pr-4 font-medium">时间</th>
                    <th className="py-2 pr-4 font-medium">类型</th>
                    <th className="py-2 pr-4 font-medium">变动</th>
                    <th className="py-2 pr-4 font-medium">变动后余额</th>
                    <th className="py-2 font-medium">备注</th>
                  </tr>
                </thead>
                <tbody>
                  {ledger.map((l) => (
                    <tr key={l.id} className="border-b border-border/60 last:border-0">
                      <td className="py-2 pr-4 whitespace-nowrap">{fmtTime(l.createdAt)}</td>
                      <td className="py-2 pr-4">{LEDGER_KIND_LABEL[l.kind] ?? l.kind}</td>
                      <td className={`py-2 pr-4 tabular-nums font-medium ${l.amount >= 0 ? "text-[color:var(--success-fg)]" : "text-[color:var(--danger-fg)]"}`}>
                        {l.amount >= 0 ? "+" : ""}{fmt(l.amount)}
                      </td>
                      <td className="py-2 pr-4 tabular-nums">{fmt(l.balanceAfter)}</td>
                      <td className="py-2 text-muted-foreground">{l.note ?? "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}