import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "隐私政策 — Ocira",
  description: "Ocira 隐私政策：我们收集哪些数据、如何使用与保护你的信息。"
};

const EFFECTIVE_DATE = "2026年12月8日";
const CONTACT = "hxinsu0117@gmail.com";

export default function PrivacyPage() {
  return (
    <main className="mx-auto max-w-3xl px-6 py-12 text-[15px] leading-7 text-[color:var(--foreground)]">
      <h1 className="text-2xl font-semibold">隐私政策</h1>
      <p className="mt-2 text-sm text-[color:var(--muted-foreground)]">生效日期：{EFFECTIVE_DATE}</p>

      <p className="mt-6">
        Ocira（以下简称“本服务”，站点 app.hwxzi.top 与云服务 relay.hwxzi.top）尊重并保护你的个人隐私。
        本政策说明我们收集哪些信息、如何使用与存储这些信息，以及你享有的权利。
      </p>

      <h2 className="mt-8 text-lg font-semibold">1. 我们收集的信息</h2>
      <ul className="mt-2 list-disc space-y-1 pl-6">
        <li>账号信息：注册邮箱与昵称。登录采用邮箱验证码或 GitHub / Google 授权，我们不设置也不保存账号密码。</li>
        <li>第三方登录信息：当你选择 GitHub 或 Google 登录时，我们仅获取其提供的基础资料（用户标识、邮箱、昵称/头像），用于创建或关联你的账号。我们不会获取你在第三方平台的密码。</li>
        <li>会话信息：登录时标注的客户端名称（如“Web 工作台”“桌面端”），用于你识别各端会话并可随时吊销。</li>
        <li>用量信息：经云网关发起的对话所消耗的模型与 token 数量，用于按账号计费与展示账单。</li>
      </ul>

      <h2 className="mt-8 text-lg font-semibold">2. 信息的使用</h2>
      <ul className="mt-2 list-disc space-y-1 pl-6">
        <li>提供注册、登录、会话管理与账号安全（登录验证邮件）。</li>
        <li>在你的 Web、桌面端与手机端之间提供同一账号的对话与用量（云网关）。内容按账号隔离，我们不会将其用于其他目的。</li>
      </ul>

      <h2 className="mt-8 text-lg font-semibold">3. 信息的存储与保护</h2>
      <ul className="mt-2 list-disc space-y-1 pl-6">
        <li>数据存储于服务端数据库；会话令牌与验证码仅以不可逆摘要形式保存。</li>
        <li>全部对外通信通过 HTTPS 加密传输。</li>
        <li>会话令牌短时效并支持吊销；检测到刷新令牌重放时会吊销全部会话。</li>
      </ul>

      <h2 className="mt-8 text-lg font-semibold">4. 信息的共享</h2>
      <p className="mt-2">
        我们不出售、不出租你的个人信息。仅在以下情形共享必要信息：为你发送邮件所使用的邮件服务商；
        为完成对话而请求的模型服务商；法律法规要求的情形。
      </p>

      <h2 className="mt-8 text-lg font-semibold">5. 你的权利</h2>
      <p className="mt-2">
        你可以随时退出登录、吊销会话；如需删除账号及关联数据，请通过下方邮箱联系我们，
        我们将在合理期限内处理。
      </p>

      <h2 className="mt-8 text-lg font-semibold">6. 政策更新与联系方式</h2>
      <p className="mt-2">
        本政策如有更新将在本页面公布。任何疑问请联系：
        <a className="underline" href={`mailto:${CONTACT}`}>{CONTACT}</a>。
      </p>

      <p className="mt-10 text-sm text-[color:var(--muted-foreground)]">
        <a className="underline" href="/">返回 Ocira 首页</a>
      </p>
    </main>
  );
}