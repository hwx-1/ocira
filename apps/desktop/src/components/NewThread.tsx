import React from "react";
import { FolderSearch, History, ShieldCheck, TestTubeDiagonal } from "lucide-react";
import { usePrefs } from "../hooks/usePrefs";
import { useI18n } from "../lib/i18n";
import type { TaskSummary } from "../lib/workspace-types";
import { chatColumnMax } from "../lib/layout-column";

interface NewThreadProps {
  composer: React.ReactNode;
  onSuggestion: (prompt: string) => void;
  recentTask?: TaskSummary;
  onResume: (taskId: string) => void;
  /** 右侧面板展开时与输入框一起收窄，避免建议列表比输入框宽 */
  dockOpen?: boolean;
}

const SUGGESTIONS = [
  {
    icon: <FolderSearch size={14} />,
    label: "newThread.readme",
    prompt: "newThread.readmePrompt"
  },
  {
    icon: <TestTubeDiagonal size={14} />,
    label: "newThread.tests",
    prompt: "newThread.testsPrompt"
  },
  {
    icon: <ShieldCheck size={14} />,
    label: "newThread.review",
    prompt: "newThread.reviewPrompt"
  }
];

/** Codex 式新建任务空状态：居中品牌标识 + 输入框 + 建议任务 */
export function NewThread({ composer, onSuggestion, recentTask, onResume, dockOpen }: NewThreadProps) {
  const { prefs } = usePrefs();
  const { t } = useI18n();
  const suggestionClass = "flex min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-[12.5px] text-fg-muted hover:bg-subtle hover:text-fg";
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
      <div className="flex flex-1 flex-col items-center justify-center gap-3.5 p-6">
        <svg className="text-fg" width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
          <path d="M12 3v18" />
          <path d="M4.2 7.5l15.6 9" />
          <path d="M4.2 16.5l15.6-9" />
        </svg>
        <h1 className="m-0 mb-3 text-[22px] font-semibold tracking-[-0.01em] text-fg">
          {t("newThread.heading")}
        </h1>
        <div className="w-full">{composer}</div>
        {prefs.showSuggestedPrompts && <div className={`mt-2.5 flex w-full flex-col gap-0.5 ${chatColumnMax(dockOpen)}`}>
          {recentTask && (
            <button type="button" className={suggestionClass} title={recentTask.title || recentTask.prompt}
              onClick={() => onResume(recentTask.id)}>
              <History size={14} className="shrink-0 text-fg-faint" />
              <span className="min-w-0 truncate">{t("newThread.resume", { task: recentTask.title || recentTask.prompt })}</span>
            </button>
          )}
          {SUGGESTIONS.map((s) => (
            <button
              type="button"
              key={s.label}
              title={t(s.prompt)}
              className={suggestionClass}
              onClick={() => onSuggestion(t(s.prompt))}
            >
              <span className="shrink-0 text-fg-faint">{s.icon}</span>
              <span>{t(s.label)}</span>
            </button>
          ))}
        </div>}
      </div>
    </div>
  );
}
