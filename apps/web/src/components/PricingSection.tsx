import Link from "next/link";
import { CheckCircle2 } from "lucide-react";
import { BillingPlanSchema, type BillingPlan } from "@myagent/protocol-sdk";
import { webConfig } from "@/lib/app-config";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

/** 套餐目录由云服务下发（唯一真源）；云服务不可达时回退为「以登录后账单页为准」，不展示可能过期的硬编码价格 */
async function fetchPlans(): Promise<BillingPlan[] | null> {
  try {
    const res = await fetch(`${webConfig.cloudApiUrl}/v1/billing/plans`, {
      next: { revalidate: 300 },
      signal: AbortSignal.timeout(3000)
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { plans?: unknown };
    const parsed = BillingPlanSchema.array().safeParse(body.plans);
    return parsed.success && parsed.data.length > 0 ? parsed.data : null;
  } catch {
    return null;
  }
}

function priceLabel(plan: BillingPlan): string {
  if (plan.priceCents <= 0) return "免费";
  const yuan = plan.priceCents / 100;
  return `¥${Number.isInteger(yuan) ? yuan : yuan.toFixed(2)}`;
}

function formatCredits(n: number): string {
  if (n >= 100_000_000) return `${n / 100_000_000} 亿`;
  if (n >= 10_000) return `${n / 10_000} 万`;
  return String(n);
}

export async function PricingSection() {
  const plans = await fetchPlans();

  return (
    <section className="mx-auto max-w-6xl px-4 py-16">
      <div className="max-w-2xl space-y-3">
        <p className="text-caption font-medium text-muted-foreground">版本与定价</p>
        <h2 className="text-display-sm font-semibold tracking-tight">官方模型按算力点计费</h2>
        <p className="text-lead text-muted-foreground">
          官方模型供给由云网关提供，登录账号即可在网页、桌面端与手机端使用。订阅套餐按周期发放算力点，桌面端自带模型 Key（BYOK）永久免费。
        </p>
      </div>

      {plans ? (
        <div className="mt-12 grid gap-4 lg:grid-cols-3">
          {plans.map((plan) => (
            <Card
              key={plan.id}
              className={`flex flex-col transition-[box-shadow,border-color] duration-150 hover:border-border-strong hover:shadow-popover ${
                plan.highlight ? "border-border-strong shadow-popover" : ""
              }`}
            >
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-title-sm">
                  {plan.name}
                  {plan.highlight && <Badge variant="success">推荐</Badge>}
                </CardTitle>
                <CardDescription>
                  <span className="text-display-sm font-semibold text-foreground">{priceLabel(plan)}</span>
                  <span className="ml-1 text-caption text-muted-foreground">/ {plan.periodDays} 天</span>
                  <span className="mt-1 block text-caption text-muted-foreground">
                    每 {plan.periodDays} 天发放 {formatCredits(plan.periodCredits)} 算力点
                  </span>
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-1 flex-col gap-4 text-body text-foreground-secondary">
                <ul className="space-y-2">
                  {plan.features.map((f) => (
                    <li key={f} className="flex items-start gap-2">
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                      <span>{f}</span>
                    </li>
                  ))}
                </ul>
                <Button asChild variant={plan.highlight ? "default" : "secondary"} className="mt-auto w-full">
                  <Link href={plan.priceCents > 0 ? "/app#billing" : "/login"}>
                    {plan.priceCents > 0 ? "用兑换码开通" : "免费注册"}
                  </Link>
                </Button>
              </CardContent>
            </Card>
          ))}
        </div>
      ) : (
        <div className="mt-12 max-w-xl space-y-4 rounded-lg border border-border bg-surface p-6">
          <p className="text-body text-foreground-secondary">
            套餐目录暂时无法获取，最新价格与算力点规则以登录后的「账单与订阅」页为准。
          </p>
          <Button asChild>
            <Link href="/app#billing">查看账单与订阅</Link>
          </Button>
        </div>
      )}

      <p className="mt-6 text-caption text-muted-foreground">
        在线支付渠道开通前，付费套餐通过兑换码开通；模型费率按每 1K token 折算算力点，登录后可在账单页查看实时费率。
      </p>
    </section>
  );
}
