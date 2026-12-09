import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "登录 / 注册 — Ocira",
  description: "登录或注册 Ocira 账号：支持邮箱密码、GitHub 与 Google 授权，登录后即可进入 Web 工作台或桌面端。"
};

export default function LoginLayout({ children }: { children: React.ReactNode }) {
  return children;
}
