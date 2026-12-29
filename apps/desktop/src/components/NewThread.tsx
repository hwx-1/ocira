import React from "react";
import { OciraMark } from "./OciraMark";
import { History, Keyboard, GitPullRequest, Sparkles, UsersRound } from "lucide-react";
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

/** Launch surface with editable prompt suggestions and a shortcut to the last task. */
export function NewThread({ composer, onSuggest, recentTask, onResume, dockOpen }: NewThreadProps) {
  const { prefs } = usePrefs();
  const { t, lang } = useI18n();
  const en = lang === "en";
  const suggestions = [
    [
      Keyboard,
      en ? "Keyboard navigation" : "添加键盘导航",
      en ? "Add keyboard support and regression tests." : "为关键路径补充键盘交互与边界测试。",
      en ? "Add keyboard navigation and cover the edge cases with tests." : "为当前项目添加键盘导航，并补充边界测试。"
    ],
    [
      GitPullRequest,
      en ? "Review changes" : "审阅代码变更",
      en ? "Audit diffs and highlight regression risks." : "逐文件审查未提交差异与潜在回归风险。",
      en ? "Review the current changes and flag regression risks." : "审阅当前项目的代码变更，指出可能的回归风险。"
    ],
    [
      UsersRound,
      en ? "Work as a team" : "多 Bot 并行协作",
      en ? "Split worktrees and assign specialist agents." : "拆分并行工作树任务并指派合适专家。",
      en ? "Propose a parallel plan and suggest an agent for each task." : "请拆分可并行的任务，并推荐每项任务的负责智能体。"
    ]
  ] as const;
  return (
    <div className="oc-home flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-surface">
      <div className="my-auto flex shrink-0 flex-col items-center px-6 py-8">
        <OciraMark animated />
        <h1>{t("newThread.heading")}</h1>
        <div className="w-full">{composer}</div>
        <p className="mt-3 flex items-center justify-center gap-1.5 text-xs text-fg-muted">
          <Sparkles size={14} aria-hidden />
          {en ? "For multi-step tasks, the agent plans the workflow. You can edit steps as it runs." :
            "多步骤任务由 Agent 自动编写工作流，执行中可以随时调整。"}
        </p>
        {prefs.showSuggestedPrompts && <div className={`oc-suggestions ${chatColumnMax(dockOpen)}`}>
          {suggestions.map(([Icon, label, desc, prompt]) =>
            <button type="button" key={label} className="oc-button oc-recipe" title={desc} onClick={() => onSuggest(prompt)}>
              <Icon size={15} aria-hidden />
              <span>{label}</span>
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
