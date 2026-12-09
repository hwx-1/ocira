import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "服务条款 — Ocira",
  description: "Ocira 服务条款：账号、可接受使用、服务可用性与责任限制。"
};

const EFFECTIVE_DATE = "2026年12月8日";
const CONTACT = "hxinsu0117@gmail.com";

export default function TermsPage() {
  return (
    <main className="mx-auto max-w-3xl px-6 py-12 text-[15px] leading-7 text-[color:var(--foreground)]">
      <h1 className="text-2xl font-semibold">服务条款</h1>
      <p className="mt-2 text-sm text-[color:var(--muted-foreground)]">生效日期：{EFFECTIVE_DATE}</p>

      <p className="mt-6">
        欢迎使用 Ocira（以下简称“本服务”，站点 app.hwxzi.top 与中继服务 relay.hwxzi.top）。
        注册或使用本服务即表示你同意以下条款。
      </p>

      <h2 className="mt-8 text-lg font-semibold">1. 账号</h2>
      <ul className="mt-2 list-disc space-y-1 pl-6">
        <li>你须使用真实有效的邮箱注册，或通过 GitHub / Google 账号授权登录，并妥善保管凭证。</li>
        <li>账号仅限本人使用；因你主动泄露凭证造成的损失由你自行承担。</li>
        <li>发现异常登录时可退出登录使会话失效；登录凭证为邮箱验证码或第三方授权，无需保管密码。</li>
      </ul>

      <h2 className="mt-8 text-lg font-semibold">2. 可接受使用</h2>
      <ul className="mt-2 list-disc space-y-1 pl-6">
        <li>不得利用本服务从事违反法律法规、侵害他人权益的活动。</li>
        <li>不得对本服务进行恶意攻击、逆向滥用、超频请求或干扰其他用户。</li>
        <li>你对经由本服务下发到自有设备的指令及其执行结果负责。</li>
      </ul>

      <h2 className="mt-8 text-lg font-semibold">3. 服务可用性</h2>
      <p className="mt-2">
        本服务按“现状”提供。我们会尽力保障可用性，但不对无中断、无错误作出承诺；
        因维护、升级或不可抗力导致的服务暂停，我们将尽可能提前告知。
      </p>

      <h2 className="mt-8 text-lg font-semibold">4. 责任限制</h2>
      <p className="mt-2">
        在法律允许的最大范围内，本服务不对因使用或无法使用本服务造成的间接、附带或后果性损失承担责任。
        桌面端执行引擎在你的本地设备上运行，其操作风险由你自行评估与控制。
      </p>

      <h2 className="mt-8 text-lg font-semibold">5. 条款变更与终止</h2>
      <p className="mt-2">
        我们可能适时修订本条款并在本页面公布；重大变更将以显著方式提示。你若不同意修订后的条款，
        可停止使用并联系我们删除账号。严重违反本条款的账号可能被暂停或终止。
      </p>

      <h2 className="mt-8 text-lg font-semibold">6. 计费与算力点</h2>
      <ul className="mt-2 list-disc space-y-1 pl-6">
        <li>本服务以“算力点”为统一计量单位：订阅套餐按周期发放算力点，云网关按模型费率（每 1K token 折算算力点）实时扣减。</li>
        <li>套餐目录与价格以官网及登录后“账单与订阅”页公示为准；在线支付渠道开通前，付费套餐通过兑换码开通。</li>
        <li>你自带模型密钥（BYOK）时，推理请求不经云网关，不消耗算力点。</li>
        <li>算力点不可提现、不可转让；因本服务原因造成的误扣可联系我们核实后补发。</li>
      </ul>

      <h2 className="mt-8 text-lg font-semibold">7. 联系方式</h2>
      <p className="mt-2">
        任何疑问请联系：<a className="underline" href={`mailto:${CONTACT}`}>{CONTACT}</a>。
      </p>

      <p className="mt-10 text-sm text-[color:var(--muted-foreground)]">
        <a className="underline" href="/">返回 Ocira 首页</a>
      </p>
    </main>
  );
}