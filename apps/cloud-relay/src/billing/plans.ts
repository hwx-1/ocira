import type { BillingPlan } from "@myagent/protocol-sdk";

/**
 * 套餐目录（代码即配置，改价发版生效；订单 productId 与套餐 id 对齐）。
 * 算力点口径见 billing 契约：模型费率按每 1K token 折算算力点。
 */
export const BILLING_PLANS: BillingPlan[] = [
  {
    id: "free",
    name: "免费版",
    priceCents: 0,
    currency: "CNY",
    periodDays: 30,
    periodCredits: 100_000,
    features: ["每 30 天发放 10 万算力点", "免费模型不限量（GLM-Flash / 本地 Ollama）", "BYOK 自带 Key 永久免费", "Web / 桌面端 / 手机端同账号"]
  },
  {
    id: "pro",
    name: "专业版",
    priceCents: 4900,
    currency: "CNY",
    periodDays: 30,
    periodCredits: 2_000_000,
    features: ["每 30 天发放 200 万算力点", "旗舰模型全量开放（Claude / GPT / Kimi）", "Web / 桌面端 / 手机端同账号", "本机文件读写与任务执行（桌面端）"],
    highlight: true
  },
  {
    id: "team",
    name: "团队版",
    priceCents: 19900,
    currency: "CNY",
    periodDays: 30,
    periodCredits: 10_000_000,
    features: ["每 30 天发放 1000 万算力点", "旗舰模型全量开放（Claude / GPT / Kimi）", "团队成员共享算力池（后续开放）", "优先支持"]
  }
];

export function getPlan(planId: string): BillingPlan {
  return BILLING_PLANS.find((p) => p.id === planId) ?? BILLING_PLANS[0];
}