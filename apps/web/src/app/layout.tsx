import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "MyAgent — 多模型协同大脑 & 本地安全执行引擎",
  description: "云端多模型聚合思考 + 桌面端 Claude Code 级全栈编程执行 + 移动端随时高危审批"
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
