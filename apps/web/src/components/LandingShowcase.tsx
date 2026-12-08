"use client";

import { useState } from "react";
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Cpu,
  Download,
  GitFork,
  Laptop,
  Lock,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Zap
} from "lucide-react";
import { webConfig } from "@/lib/app-config";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

interface LandingShowcaseProps {
  onEnterWorkspace: (tab: "chat" | "remote-daemon") => void;
}

const DEMO_DIFF_TEXT = [
  "--- a/src/middleware/auth.ts",
  "+++ b/src/middleware/auth.ts",
  "- const secret = \"hardcoded-secret\";",
  "+ const secret = process.env.JWT_SECRET!;",
  "+ if (!secret) throw new Error(\"Missing JWT_SECRET\");"
].join("\n");

const DEMO_STEPS = [
  { idx: 0 as const, label: "主控拆解" },
  { idx: 1 as const, label: "并行执行" },
  { idx: 2 as const, label: "远程审批" }
];

const CAPABILITIES = [
  {
    icon: Cpu,
    title: "多模型路由与熔断",
    body: "强模型拆解规划，轻模型并行执行。通道连续失败自动熔断 60 秒，无缝切换到下一候选。"
  },
  {
    icon: GitFork,
    title: "多专家 DAG 编排",
    body: "用 Markdown 声明专家能力，复杂需求自动拆解为可并行的依赖图，测试失败自动插入修复节点。"
  },
  {
    icon: Lock,
    title: "云端沙箱隔离",
    body: "每个专家只能访问白名单内的工具。路径越界与危险命令在物理层面被拦截，执行环境按账号硬隔离。"
  },
  {
    icon: Smartphone,
    title: "跨端人机审批",
    body: "Diff 预览与高危命令自动挂起，Web、CLI 或手机任意在线终端一键放行，执行流即时恢复。"
  }
];

function DemoDiff() {
  return (
    <div className="overflow-x-auto rounded-lg border border-border bg-background font-mono text-caption leading-relaxed">
      {DEMO_DIFF_TEXT.split("\n").map((line, idx) => {
        let rowClass = "text-muted-foreground px-3 py-0.5";
        if (line.startsWith("+") && !line.startsWith("+++")) {
          rowClass = "bg-emerald-50 text-emerald-800 px-3 py-0.5";
        } else if (line.startsWith("-") && !line.startsWith("---")) {
          rowClass = "bg-red-50 text-red-700 px-3 py-0.5";
        }
        return (
          <div key={idx} className={`whitespace-pre ${rowClass}`}>
            {line || " "}
          </div>
        );
      })}
    </div>
  );
}

export function LandingShowcase({ onEnterWorkspace }: LandingShowcaseProps) {
  const [demoStep, setDemoStep] = useState<0 | 1 | 2>(0);
  const [demoDecision, setDemoDecision] = useState<"approved" | "rejected" | null>(null);

  const gotoDemoStep = (step: 0 | 1 | 2) => {
    setDemoStep(step);
    setDemoDecision(null);
  };

  return (
    <div>
      {/* ==================== Hero ==================== */}
      <section className="max-w-6xl mx-auto px-4 pt-20 pb-16 text-center">
        <p className="mb-5 inline-flex items-center gap-2 rounded-full border border-border bg-background px-3 py-1 text-caption text-foreground-secondary">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
          云端大脑 · 云端执行引擎
        </p>

        <h1 className="mx-auto max-w-3xl text-balance text-display font-semibold text-foreground">
          把 AI 专家
          <br />
          加入你的工程团队
        </h1>

        <p className="mx-auto mt-5 max-w-xl text-pretty text-lead text-muted-foreground">
          云端多模型协同思考，代码与终端在云端沙箱执行。高危操作实时推送到手机，一键审批后继续。
        </p>

        <div className="mt-10 flex flex-wrap items-center justify-center gap-3">
          <Button size="lg" onClick={() => onEnterWorkspace("chat")} className="gap-2 w-full sm:w-auto">
            进入对话台
            <ArrowRight className="h-4 w-4" />
          </Button>
          <Button size="lg" variant="outline" asChild className="gap-2 w-full sm:w-auto">
            <a href={webConfig.downloads.macUniversal}>
              <Download className="h-4 w-4" />
              macOS (.dmg)
            </a>
          </Button>
          <Button size="lg" variant="outline" asChild className="gap-2 w-full sm:w-auto">
            <a href={webConfig.downloads.winX64}>
              <Download className="h-4 w-4" />
              Windows (.exe)
            </a>
          </Button>
        </div>
        <p className="mt-3 text-caption text-muted-foreground">
          桌面端始终下载最新版 · macOS 支持 Intel 与 Apple Silicon · 安装后支持应用内自动更新
        </p>

        {/* ==================== 工作台实机预览 ==================== */}
        <div className="mx-auto mt-14 max-w-5xl text-left">
          <div className="overflow-hidden rounded-xl border border-border bg-background shadow-preview">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-surface px-4 py-3">
              <div className="flex items-center gap-2">
                <span className="h-2.5 w-2.5 rounded-full bg-[var(--gray-5)]" />
                <span className="h-2.5 w-2.5 rounded-full bg-[var(--gray-5)]" />
                <span className="h-2.5 w-2.5 rounded-full bg-[var(--gray-5)]" />
                <span className="ml-2 font-mono text-caption text-muted-foreground">myagent-daemon — multi-expert-pipeline</span>
              </div>
              <div className="flex items-center gap-1 rounded-full bg-muted p-1" role="tablist" aria-label="演示步骤">
                {DEMO_STEPS.map((s) => (
                  <button
                    key={s.idx}
                    type="button"
                    role="tab"
                    aria-selected={demoStep === s.idx}
                    onClick={() => gotoDemoStep(s.idx)}
                    className={`rounded-full px-3 py-1 text-caption font-medium transition-colors ${
                      demoStep === s.idx
                        ? "bg-background text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid min-h-[300px] items-center gap-6 p-6 md:grid-cols-12">
              {demoStep === 0 && (
                <>
                  <div className="space-y-3 md:col-span-5">
                    <Badge variant="outline">Orchestrator</Badge>
                    <h3 className="text-title-sm font-semibold">主控自动拆解多专家依赖图</h3>
                    <p className="text-body text-muted-foreground">
                      主控推理模型读取你的专家能力目录，把复杂工程需求拆解为可并行执行的拓扑图，互不阻塞。
                    </p>
                    <Button size="sm" variant="secondary" onClick={() => gotoDemoStep(1)} className="gap-1.5">
                      查看并行执行
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                  <div className="space-y-2.5 rounded-lg border border-border bg-surface p-4 md:col-span-7">
                    <p className="font-mono text-caption text-muted-foreground">主控已生成 3 节点协同拓扑</p>
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      <div className="rounded-lg border border-border bg-background p-3">
                        <p className="text-caption font-medium text-foreground">阶段 1 · 并行节点 A</p>
                        <p className="mt-1 text-body text-foreground-secondary">全栈编程专家 (DeepSeek-V3)</p>
                        <p className="mt-0.5 text-caption text-muted-foreground">重构认证中间件并生成 Diff</p>
                      </div>
                      <div className="rounded-lg border border-border bg-background p-3">
                        <p className="text-caption font-medium text-foreground">阶段 1 · 并行节点 B</p>
                        <p className="mt-1 text-body text-foreground-secondary">安全审计专家 (Claude-Sonnet)</p>
                        <p className="mt-0.5 text-caption text-muted-foreground">只读扫描 JWT 密钥与注入风险</p>
                      </div>
                    </div>
                    <div className="rounded-lg border border-border bg-background p-2.5 text-caption text-muted-foreground">
                      阶段 2 · 汇聚门禁：构建与测试验证专家（自动运行 tsc 与单测）
                    </div>
                  </div>
                </>
              )}

              {demoStep === 1 && (
                <>
                  <div className="space-y-3 md:col-span-5">
                    <Badge variant="success">沙箱与自愈</Badge>
                    <h3 className="text-title-sm font-semibold">权限物理隔离，报错自动修复</h3>
                    <p className="text-body text-muted-foreground">
                      只读审计专家在物理层面无法调用写文件工具；测试节点捕获编译报错时，编排器自动插入修复节点直至测试通过。
                    </p>
                    <Button size="sm" variant="secondary" onClick={() => gotoDemoStep(2)} className="gap-1.5">
                      查看高危审批
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                  <div className="space-y-2.5 rounded-lg border border-border bg-surface p-4 md:col-span-7">
                    <p className="font-mono text-caption text-muted-foreground">[expert-fullstack-coder] 生成 Unified Diff 补丁</p>
                    <DemoDiff />
                    <p className="text-caption text-amber-700">检测到文件写入操作，已挂起状态机等待确认…</p>
                  </div>
                </>
              )}

              {demoStep === 2 && (
                <>
                  <div className="space-y-3 md:col-span-5">
                    <Badge variant="warning">Human-in-the-Loop</Badge>
                    <h3 className="text-title-sm font-semibold">离开电脑，手机随时审批</h3>
                    <p className="text-body text-muted-foreground">
                      桌面端触发高危命令或文件覆写时，移动端实时弹出补丁预览卡片，点击放行立即恢复执行。
                    </p>
                    <Button size="sm" onClick={() => onEnterWorkspace("remote-daemon")} className="gap-1.5">
                      <Smartphone className="h-3.5 w-3.5" />
                      打开远程控制台
                    </Button>
                  </div>
                  <div className="space-y-2.5 rounded-lg border border-amber-200 bg-amber-50/50 p-4 md:col-span-7">
                    <p className="flex items-center gap-2 text-caption font-semibold text-amber-700">
                      <ShieldAlert className="h-4 w-4" />
                      高危操作挂起等待审批 (app_9f82a1)
                    </p>
                    <div className="space-y-1 rounded-lg border border-border bg-background p-3">
                      <p className="font-mono text-caption text-foreground">[fs.writeFile]</p>
                      <p className="text-caption text-muted-foreground">修改 src/middleware/auth.ts：移除硬编码密钥并接入环境变量校验</p>
                    </div>
                    {demoDecision === null ? (
                      <div className="flex gap-2">
                        <Button size="sm" variant="success" onClick={() => setDemoDecision("approved")} className="gap-1.5">
                          <Check className="h-3.5 w-3.5" />
                          允许执行
                        </Button>
                        <Button size="sm" variant="destructive" onClick={() => setDemoDecision("rejected")} className="gap-1.5">
                          拒绝拦截
                        </Button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        {demoDecision === "approved" ? (
                          <span className="flex items-center gap-1.5 text-caption font-medium text-emerald-700">
                            <CheckCircle2 className="h-4 w-4" />
                            已放行 · 执行流已恢复，补丁正在写入
                          </span>
                        ) : (
                          <span className="flex items-center gap-1.5 text-caption font-medium text-red-700">
                            <ShieldAlert className="h-4 w-4" />
                            已拦截 · 文件写入被拒绝，执行流终止
                          </span>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setDemoDecision(null)}
                          className="h-7 px-2 text-caption text-muted-foreground"
                        >
                          重新演示
                        </Button>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* ==================== 能力分栏 ==================== */}
      <section className="max-w-6xl mx-auto px-4 py-16">
        <div className="max-w-2xl space-y-3">
          <p className="text-caption font-medium text-muted-foreground">架构与能力</p>
          <h2 className="text-display-sm font-semibold tracking-tight">专为复杂工程打造的技术底座</h2>
          <p className="text-lead text-muted-foreground">
            从多模型熔断路由到跨端沙箱审批，每一层都为可靠自动化与人机协同而设计。
          </p>
        </div>

        <div className="mt-12 grid gap-8 sm:grid-cols-2 lg:grid-cols-4 lg:gap-0">
          {CAPABILITIES.map(({ icon: Icon, title, body }, i) => (
            <div
              key={title}
              className={`space-y-3 lg:px-6 ${i > 0 ? "lg:border-l lg:border-border" : "lg:pl-0"}`}
            >
              <Icon className="h-5 w-5 text-foreground" />
              <h3 className="text-title-sm font-semibold">{title}</h3>
              <p className="text-body text-muted-foreground">{body}</p>
            </div>
          ))}
        </div>
      </section>

      {/* ==================== 双版本 ==================== */}
      <section className="max-w-6xl mx-auto px-4 py-16">
        <div className="max-w-2xl space-y-3">
          <p className="text-caption font-medium text-muted-foreground">版本与定价</p>
          <h2 className="text-display-sm font-semibold tracking-tight">云端全托管，开箱即用</h2>
          <p className="text-lead text-muted-foreground">
            引擎与模型池全部运行在云端，登录账号即可使用，按算力点计费。
          </p>
        </div>

        <div className="mt-12 grid max-w-4xl gap-4 md:grid-cols-2">
          <Card className="transition-[box-shadow,border-color] duration-150 hover:border-border-strong hover:shadow-popover">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-title-sm">
                <Laptop className="h-4 w-4" />
                个人版
              </CardTitle>
              <CardDescription>云端引擎全托管，免费模型档满足日常轻量使用。</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2 text-body text-foreground-secondary">
              <div className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-emerald-600" /><span>云端引擎与沙箱执行</span></div>
              <div className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-emerald-600" /><span>自定义 AI 专家 Markdown 配置</span></div>
              <div className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-emerald-600" /><span>CLI / Web / 手机端远程审批</span></div>
            </CardContent>
          </Card>

          <Card className="transition-[box-shadow,border-color] duration-150 hover:border-border-strong hover:shadow-popover">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-title-sm">
                <Zap className="h-4 w-4" />
                云端商业版
              </CardTitle>
              <CardDescription>官方聚合模型池与公网穿透中继，开箱即用。</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2 text-body text-foreground-secondary">
              <div className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-emerald-600" /><span>多模型密钥托管与计费审计</span></div>
              <div className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-emerald-600" /><span>跨设备实时审批中继服务</span></div>
              <div className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-emerald-600" /><span>团队共享专家库与用量看板</span></div>
            </CardContent>
          </Card>
        </div>
      </section>

      {/* ==================== 页脚 ==================== */}
      <footer className="border-t border-border mt-8">
        <div className="max-w-6xl mx-auto flex flex-col items-center gap-2 px-4 py-10 text-center">
          <div className="flex items-center gap-2 text-body text-foreground">
            <ShieldCheck className="h-4 w-4" />
            <span className="font-semibold">MyAgent Platform</span>
            <span className="text-muted-foreground">· 云端大脑与云端执行引擎</span>
          </div>
          <p className="text-caption text-muted-foreground">安全沙箱隔离规范 · 模型服务合规预留接口</p>
        </div>
      </footer>
    </div>
  );
}