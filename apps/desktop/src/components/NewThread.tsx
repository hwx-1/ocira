import React from "react";
import { OciraMark } from "./OciraMark";
import { History, Keyboard, GitPullRequest, UsersRound } from "lucide-react";
import { usePrefs } from "../hooks/usePrefs";
import { useI18n } from "../lib/i18n";
import type { TaskSummary } from "../lib/workspace-types";
import { chatColumnMax } from "../lib/layout-column";

interface NewThreadProps {
  composer: React.ReactNode;
  onSuggest: (text: string) => void;
  recentTask?: TaskSummary;
  onResume: (taskId: string) => void;
  /** 右侧面板展开时与输入框一起收窄，避免继续入口比输入框宽 */
  dockOpen?: boolean;
}

/** Ocira V2 工作台启动页：品牌锚点 + 统一任务输入框 + 三栏工程快捷卡片 + 继续任务 */
export function NewThread({ composer, onSuggest, recentTask, onResume, dockOpen }: NewThreadProps) {
  const { prefs } = usePrefs();
  const { t, lang } = useI18n();
  const en = lang === "en";
  const suggestions = [
    [
      Keyboard,
      en ? "Keyboard navigation" : "添加键盘导航",
      en ? "Add keyboard support and regression tests." : "为关键路径补充键盘交互与边界测试。",
      en ? "Add keyboard navigation and cover the edge cases with tests." : "为当前项目添加键盘导航，并补充边界测试。",
      "info"
    ],
    [
      GitPullRequest,
      en ? "Review changes" : "审阅代码变更",
      en ? "Audit diffs and highlight regression risks." : "逐文件审查未提交差异与潜在回归风险。",
      en ? "Review the current changes and flag regression risks." : "审阅当前项目的代码变更，指出可能的回归风险。",
      "coral"
    ],
    [
      UsersRound,
      en ? "Work as a team" : "多 Bot 并行协作",
      en ? "Split worktrees and assign specialist agents." : "拆分并行工作树任务并指派合适专家。",
      en ? "Propose a parallel plan and suggest an agent for each task." : "请拆分可并行的任务，并推荐每项任务的负责智能体。",
      "success"
    ]
  ] as const;
  return (
    <div className="oc-home flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-surface">
      <div className="my-auto flex shrink-0 flex-col items-center px-6 py-8">
        <OciraMark animated />
        <h1>{t("newThread.heading")}</h1>
        <p className="oc-home-sub">
          {en
            ? "Worktrees isolate changes by default · Review diffs and approve commands safely"
            : "工作树默认隔离主分支改动 · 可随时审阅代码差异并安全审批命令"}
        </p>
        <div className="w-full">{composer}</div>
        {prefs.showSuggestedPrompts && <div className={`oc-suggestions ${chatColumnMax(dockOpen)}`}>
          {suggestions.map(([Icon, label, desc, prompt, tone]) =>
            <button type="button" key={label} className="oc-button oc-recipe-card" data-tone={tone} onClick={() => onSuggest(prompt)}>
              <span className="oc-recipe-head">
                <Icon size={15} aria-hidden />
                <strong>{label}</strong>
              </span>
              <span className="oc-recipe-desc">{desc}</span>
            </button>)}
        </div>}
        {prefs.showSuggestedPrompts && recentTask && <div className={`mt-3 flex w-full flex-col gap-0.5 ${chatColumnMax(dockOpen)}`}>
          <button type="button" className="oc-button mx-auto max-w-full text-fg-muted" title={recentTask.title || recentTask.prompt}
            onClick={() => onResume(recentTask.id)}>
            <History size={14} className="shrink-0 text-fg-faint" />
            <span className="min-w-0 truncate">{t("newThread.resume", { task: recentTask.title || recentTask.prompt })}</span>
          </button>
        </div>}
      </div>
    </div>
  );
}
