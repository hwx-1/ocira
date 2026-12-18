import type { Metadata } from "next";
import Link from "next/link";
import { Apple, Download, ExternalLink, Monitor, RefreshCw, ShieldCheck, Terminal } from "lucide-react";
import { webConfig } from "@/lib/app-config";
import { RELEASES_PAGE, fetchLatestRelease } from "@/lib/releases";
import { SiteHeader } from "@/components/SiteHeader";
import { SiteFooter } from "@/components/SiteFooter";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export const metadata: Metadata = {
  title: "下载桌面端 — Ocira",
  description: "下载 Ocira 桌面端：macOS 按芯片提供 Apple Silicon 与 Intel 安装包，Windows 提供安装向导，安装后支持应用内自动更新。"
};

const PLATFORMS = [
  {
    key: "mac",
    icon: Apple,
    name: "macOS",
    detail: "按芯片下载 · Apple Silicon（M 系列）与 Intel 分别提供安装包，体积更小",
    requirement: "macOS 12 及以上",
    downloads: [
      { label: "Apple Silicon (.dmg)", href: webConfig.downloads.macAppleSilicon },
      { label: "Intel (.dmg)", href: webConfig.downloads.macIntel }
    ]
  },
  {
    key: "windows",
    icon: Monitor,
    name: "Windows",
    detail: "x64 安装向导（NSIS）· 支持应用内自动更新",
    requirement: "Windows 10 及以上",
    downloads: [{ label: "下载 .exe", href: webConfig.downloads.winX64 }]
  }
];

const NOTES = [
  { icon: RefreshCw, text: "下载入口始终指向最新 Release，安装后由应用内自动更新，无需重新下载。" },
  { icon: ShieldCheck, text: "桌面端在本机运行执行引擎：读写本地文件、执行终端命令都在你自己的机器上完成。" },
  { icon: Terminal, text: "登录同一账号即可在桌面端、网页与手机端使用；Web 工作台只提供 AI 对话。" }
];

export default async function DownloadPage() {
  const release = await fetchLatestRelease();
  const published = release?.publishedAt ? new Date(release.publishedAt).toISOString().slice(0, 10) : null;

  return (
    <div className="min-h-screen bg-background text-foreground">
      <SiteHeader />

      <main className="mx-auto max-w-4xl px-4 py-16">
        <div className="space-y-3">
          <p className="text-caption font-medium text-muted-foreground">桌面端</p>
          <h1 className="text-display-sm font-semibold tracking-tight">下载 Ocira 桌面端</h1>
          <p className="max-w-2xl text-lead text-muted-foreground">
            桌面端在本机运行执行引擎：登录账号即可使用官方模型供给，随时发起任务、读写本地项目、查看时间线并处理高危审批。
          </p>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {release ? (
              <>
                <Badge variant="success">最新版 {release.tag}</Badge>
                {published && <span className="text-caption text-muted-foreground">发布于 {published}</span>}
              </>
            ) : (
              <span className="text-caption text-muted-foreground">版本信息暂时无法获取，下载按钮仍指向最新 Release。</span>
            )}
          </div>
        </div>

        <div className="mt-10 grid gap-4 md:grid-cols-2">
          {PLATFORMS.map(({ key, icon: Icon, name, detail, requirement, downloads }) => (
            <Card key={key} className="flex flex-col">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-title-sm">
                  <Icon className="h-4 w-4" />
                  {name}
                </CardTitle>
                <CardDescription>{detail}</CardDescription>
              </CardHeader>
              <CardContent className="flex flex-1 flex-col gap-4">
                <p className="text-caption text-muted-foreground">系统要求：{requirement}</p>
                <div className="mt-auto flex flex-col gap-2">
                  {downloads.map(({ label, href }) => (
                    <Button key={href} asChild className="w-full justify-center gap-2">
                      <a href={href}>
                        <Download className="h-4 w-4" />
                        {label}
                      </a>
                    </Button>
                  ))}
                </div>
              </CardContent>
            </Card>
          ))}
        </div>

        <ul className="mt-10 space-y-3">
          {NOTES.map(({ icon: Icon, text }) => (
            <li key={text} className="flex items-start gap-2.5 text-body text-foreground-secondary">
              <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
              <span>{text}</span>
            </li>
          ))}
        </ul>

        <div className="mt-10 flex flex-wrap items-center gap-3">
          <Button variant="outline" asChild className="gap-2">
            <a href={release?.url ?? RELEASES_PAGE} target="_blank" rel="noreferrer">
              查看发行说明与历史版本
              <ExternalLink className="h-4 w-4" />
            </a>
          </Button>
          <Button variant="ghost" asChild>
            <Link href="/app">先在 Web 工作台体验</Link>
          </Button>
        </div>
      </main>

      <SiteFooter />
    </div>
  );
}
