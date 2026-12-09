import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "工作台 — Ocira",
  description: "Ocira Web 工作台：与多模型聚合池对话。读写本地文件与执行终端命令请使用桌面端。",
  // 工作台需登录且内容因账号而异，不进搜索引擎索引
  robots: { index: false, follow: false }
};

export default function WorkspaceLayout({ children }: { children: React.ReactNode }) {
  return children;
}
