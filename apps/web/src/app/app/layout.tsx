import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "工作台 — Ocira",
  description: "Ocira Web 工作台：派发工程任务、查看执行时间线、远程审批高危操作、浏览云端文件与群聊协作。",
  // 工作台需登录且内容因账号而异，不进搜索引擎索引
  robots: { index: false, follow: false }
};

export default function WorkspaceLayout({ children }: { children: React.ReactNode }) {
  return children;
}
