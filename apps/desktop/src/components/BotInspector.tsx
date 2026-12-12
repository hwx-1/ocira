import React, { useEffect, useState } from "react";
import {
  Clock3,
  FileText,
  Home,
  ListChecks,
  Loader2,
  Play,
  Settings,
  Sparkles,
  Webhook
} from "lucide-react";
import type { BotAutomation, BotInfo, BotRun } from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { useI18n } from "../lib/i18n";
import { BotAvatar } from "./BotAvatar";

type InspectorTab = "home" | "automations" | "files";

export interface BotInspectorProps {
  bot: BotInfo;
  automations: BotAutomation[];
  runs: BotRun[];
  onManage: () => void;
  onRunAutomation?: (automationId: string) => Promise<void> | void;
  onOpenTask: (taskId: string) => void;
  onUseSuggestion: (text: string) => void;
}

const DEFAULT_SUGGESTIONS_ZH = [
  "先介绍一下你的职责范围和当前可用能力",
  "帮我巡检当前项目的最近改动与潜在风险",
  "整理一条可长期复用的工作习惯写入 MEMORY.md"
];

const DEFAULT_SUGGESTIONS_EN = [
  "Introduce your responsibilities and current capabilities",
  "Review recent changes in this workspace for risks",
  "Summarize a reusable workflow rule into MEMORY.md"
];

export function BotInspector({
  bot,
  automations,
  runs,
  onManage,
  onRunAutomation,
  onOpenTask,
  onUseSuggestion
}: BotInspectorProps) {
  const { lang } = useI18n();
  const isEn = lang === "en";
  const [tab, setTab] = useState<InspectorTab>("home");
  const [runningAutoId, setRunningAutoId] = useState<string | null>(null);
  const [activeFile, setActiveFile] = useState<"SOUL.md" | "MEMORY.md">("SOUL.md");
  const [fileContent, setFileContent] = useState<string>("");
  const [loadingFile, setLoadingFile] = useState(false);

  const activeRuns = runs.filter((r) => r.status === "running" || r.status === "queued" || r.status === "waiting_approval");
  const recentRuns = runs.slice(0, 5);
  const suggestions = isEn ? DEFAULT_SUGGESTIONS_EN : DEFAULT_SUGGESTIONS_ZH;

  useEffect(() => {
    if (tab !== "files") return;
    let cancelled = false;
    setLoadingFile(true);
    void daemonRpc
      .request<{ content: string }>("bot.getFile", { botId: bot.id, file: activeFile })
      .then((res) => {
        if (!cancelled) setFileContent(res.content ?? "");
      })
      .catch(() => {
        if (!cancelled) setFileContent("");
      })
      .finally(() => {
        if (!cancelled) setLoadingFile(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, activeFile, bot.id]);

  return (
    <aside className="hidden w-[296px] shrink-0 flex-col border-l border-line bg-sidebar/55 xl:flex">
      {/* 顶部导航标签（对齐 Orca 右栏 主页 / 自动化 / 文件） */}
      <div className="flex h-[48px] shrink-0 items-center gap-1 border-b border-line px-2.5">
        {(
          [
            { id: "home" as const, icon: Home, label: isEn ? "Home" : "主页" },
            { id: "automations" as const, icon: Clock3, label: isEn ? "Auto" : "自动化" },
            { id: "files" as const, icon: FileText, label: isEn ? "Files" : "文件" }
          ]
        ).map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[12px] transition-colors ${
                active ? "bg-surface font-medium text-fg shadow-[0_1px_2px_rgba(0,0,0,0.06)]" : "text-fg-muted hover:bg-hover hover:text-fg"
              }`}
            >
              <Icon size={13} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      {/* 内容区 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {/* Bot 头部卡片 */}
        <div className="flex items-center gap-2.5 pb-4">
          <BotAvatar avatar={bot.avatar} size="lg" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13.5px] font-semibold text-fg">{bot.name}</div>
            <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-fg-faint">
              <span className={`h-1.5 w-1.5 rounded-full ${bot.enabled ? "bg-green" : "bg-fg-faint"}`} />
              <span>{bot.enabled ? (isEn ? "Ready" : "运行就绪") : (isEn ? "Paused" : "已暂停")}</span>
            </div>
          </div>
          <button
            type="button"
            onClick={onManage}
            title={isEn ? "Bot settings" : "Bot 设置与记忆"}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg"
          >
            <Settings size={14} />
          </button>
        </div>

        {tab === "home" && (
          <div className="space-y-6">
            {/* 当前事项 */}
            {activeRuns.length === 0 ? (
              <div className="py-6 text-center">
                <ListChecks size={18} className="mx-auto text-fg-faint" />
                <div className="mt-2 text-[12.5px] font-medium text-fg">
                  {isEn ? "Nothing in progress" : "还没有事项"}
                </div>
                <p className="mt-1 px-2 text-[11.5px] leading-5 text-fg-faint">
                  {isEn
                    ? `When ${bot.name} picks up tasks for you, progress and approvals will appear here.`
                    : `当 ${bot.name} 为你接手任务时，会在这里显示它正在做什么，以及需要你做什么。`}
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="text-[11px] font-medium text-fg-faint">
                  {isEn ? "Active" : "进行中"}
                </div>
                {activeRuns.map((run) => (
                  <button
                    key={run.id}
                    type="button"
                    onClick={() => run.taskId && onOpenTask(run.taskId)}
                    className="w-full rounded-xl border border-line bg-surface p-2.5 text-left transition-colors hover:border-line-strong"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11.5px] font-medium text-fg">
                      <span className="truncate">{run.prompt}</span>
                      <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] ${
                        run.status === "waiting_approval" ? "bg-amber-bg text-amber" : "bg-subtle text-fg-muted"
                      }`}>
                        {run.status === "waiting_approval" ? (isEn ? "Approval" : "待审批") : (isEn ? "Running" : "执行中")}
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            )}

            {/* 自动化摘要 */}
            <div>
              <div className="mb-2 flex items-center justify-between">
                <span className="text-[11.5px] font-medium text-fg-faint">
                  {isEn ? "Automations" : "自动化"}
                </span>
                <button
                  type="button"
                  onClick={onManage}
                  className="text-[11px] text-fg-faint hover:text-fg"
                >
                  {isEn ? "Manage" : "管理"}
                </button>
              </div>
              {automations.length === 0 ? (
                <p className="text-[11.5px] leading-5 text-fg-faint">
                  {isEn
                    ? `Ask ${bot.name} in chat to run tasks on a schedule or when an event happens.`
                    : `在聊天中让 ${bot.name} 按计划运行任务，或在某个事件发生时自动巡检。`}
                </p>
              ) : (
                <div className="space-y-1">
                  {automations.slice(0, 4).map((auto) => (
                    <div
                      key={auto.id}
                      className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-[12px] hover:bg-hover/70"
                    >
                      <span className="flex min-w-0 items-center gap-2 text-fg">
                        {auto.triggerType === "webhook" ? (
                          <Webhook size={12} className="shrink-0 text-fg-faint" />
                        ) : (
                          <Clock3 size={12} className="shrink-0 text-fg-faint" />
                        )}
                        <span className="truncate">{auto.name}</span>
                      </span>
                      <span className="shrink-0 text-[10.5px] text-fg-faint">
                        {auto.enabled ? (auto.schedule || (isEn ? "Active" : "已启用")) : (isEn ? "Paused" : "暂停")}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* 建议 */}
            <div>
              <div className="mb-2 text-[11.5px] font-medium text-fg-faint">
                {isEn ? "Suggestions" : "建议"}
              </div>
              <div className="space-y-1">
                {suggestions.map((text) => (
                  <button
                    key={text}
                    type="button"
                    onClick={() => onUseSuggestion(text)}
                    className="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] leading-5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
                  >
                    <Sparkles size={12} className="mt-1 shrink-0 text-fg-faint" />
                    <span>{text}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {tab === "automations" && (
          <div className="space-y-3">
            {automations.length === 0 ? (
              <div className="py-8 text-center text-xs text-fg-faint">
                <p>{isEn ? "No automations configured yet." : "暂无定时或 Webhook 自动化。"}</p>
                <button
                  type="button"
                  onClick={onManage}
                  className="mt-3 rounded-full border border-line bg-surface px-3 py-1 text-[11.5px] text-fg hover:bg-hover"
                >
                  {isEn ? "Configure automations" : "前往配置自动化"}
                </button>
              </div>
            ) : (
              automations.map((auto) => (
                <div key={auto.id} className="rounded-xl border border-line bg-surface p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[12.5px] font-medium text-fg">{auto.name}</span>
                    {onRunAutomation && auto.enabled && (
                      <button
                        type="button"
                        disabled={runningAutoId === auto.id}
                        onClick={async () => {
                          setRunningAutoId(auto.id);
                          try {
                            await onRunAutomation(auto.id);
                          } finally {
                            setRunningAutoId(null);
                          }
                        }}
                        className="inline-flex h-6 items-center gap-1 rounded-full bg-subtle px-2 text-[11px] text-fg hover:bg-hover disabled:opacity-50"
                      >
                        {runningAutoId === auto.id ? <Loader2 size={10} className="animate-spin" /> : <Play size={10} />}
                        <span>{isEn ? "Run" : "运行"}</span>
                      </button>
                    )}
                  </div>
                  <p className="mt-1 line-clamp-2 text-[11px] leading-4 text-fg-faint">{auto.prompt}</p>
                </div>
              ))
            )}

            {recentRuns.length > 0 && (
              <div className="pt-2">
                <div className="mb-1.5 text-[11px] font-medium text-fg-faint">
                  {isEn ? "Recent runs" : "最近运行"}
                </div>
                <div className="space-y-1">
                  {recentRuns.map((run) => (
                    <button
                      key={run.id}
                      type="button"
                      onClick={() => run.taskId && onOpenTask(run.taskId)}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[11.5px] text-fg-muted hover:bg-hover hover:text-fg"
                    >
                      <span className="truncate">{run.prompt}</span>
                      <span className="shrink-0 text-[10px] text-fg-faint">{run.status}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {tab === "files" && (
          <div className="space-y-3">
            <div className="flex items-center gap-1 rounded-lg bg-active/70 p-0.5">
              {(["SOUL.md", "MEMORY.md"] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setActiveFile(f)}
                  className={`flex-1 rounded-md py-1 font-code text-[11px] transition-colors ${
                    activeFile === f ? "bg-surface font-medium text-fg shadow-2xs" : "text-fg-faint hover:text-fg-muted"
                  }`}
                >
                  {f}
                </button>
              ))}
            </div>
            {loadingFile ? (
              <div className="flex justify-center py-8 text-fg-faint">
                <Loader2 size={16} className="animate-spin" />
              </div>
            ) : (
              <pre className="max-h-[380px] overflow-auto whitespace-pre-wrap rounded-xl border border-line bg-surface p-3 font-code text-[11px] leading-5 text-fg-muted">
                {fileContent || (isEn ? "(empty)" : "（暂无内容）")}
              </pre>
            )}
            <button
              type="button"
              onClick={onManage}
              className="w-full rounded-xl border border-line bg-surface py-1.5 text-[11.5px] font-medium text-fg-muted hover:bg-hover hover:text-fg"
            >
              {isEn ? "Edit memory & skills" : "编辑完整记忆与技能"}
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
