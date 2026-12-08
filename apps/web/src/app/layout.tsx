import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Ocira — 多模型协同大脑 & 云端安全执行引擎",
  description: "云端多模型聚合思考 + Claude Code 级全栈编程执行 + 移动端随时高危审批",
  icons: {
    icon: "/icon.png",
    apple: "/apple-icon.png"
  }
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
