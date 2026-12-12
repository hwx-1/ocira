import React, { useMemo, useState } from "react";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  CircleX,
  FilePen,
  FileText,
  FolderOpen,
  GitBranch,
  Loader2,
  Search,
  Terminal,
  Wrench
} from "lucide-react";
import type { NodeStep } from "../../lib/workspace-types";
import {
  buildActivityEntries,
  classifyToolLabel,
  describeExplore,
  formatDuration,
  shortenTarget,
  type ActivityEntry,
  type ToolCategory,
  type ToolStep
} from "./activity-model";
import { Markdown } from "./Markdown";
import { ThinkingRow } from "./ThreadPrimitives";

const CATEGORY_ICON: Record<ToolCategory, React.ComponentType<{ size?: number; className?: string }>> = {
  read: FileText,
  list: FolderOpen,
  search: Search,
  edit: FilePen,
  command: Terminal,
  git: GitBranch,
  skill: BookOpen,
  other: Wrench
};

function StatusMark({ status }: { status: ToolStep["status"] }) {
  if (status === "running") return <Loader2 size={12} className="shrink-0 animate-spin text-fg-faint" />;
  if (status === "failed") return <CircleX size={12} className="shrink-0 text-red" />;
  return null;
}

function stepDuration(step: ToolStep): string {
  if (step.endedAt === undefined) return "";
  const ms = step.endedAt - step.startedAt;
  return ms >= 1500 ? formatDuration(ms) : "";
}

/** 单个工具调用行：图标 + 动词 + 对象（命令用等宽代码片段） */
function ToolRow({ step }: { step: ToolStep }) {
  const info = classifyToolLabel(step.label);
  const Icon = CATEGORY_ICON[info.category];
  const running = step.status === "running";
  const verb = running ? info.activeVerb : info.doneVerb;
  const duration = stepDuration(step);
  return (
    <div className="thread-enter flex min-w-0 items-center gap-2 py-[3px] text-[12.5px] text-fg-muted" title={step.label}>
      <Icon size={13} className="shrink-0 text-fg-faint" />
      <span className={`shrink-0 ${running ? "thread-shimmer font-medium" : ""}`}>{verb}</span>
      {info.target &&
        (info.category === "command" || info.category === "git" ? (
          <code className="min-w-0 truncate rounded-[5px] bg-active px-1.5 py-[1px] font-code text-[11.5px] text-fg">{info.target}</code>
        ) : (
          <span className="min-w-0 truncate font-code text-[11.5px] text-fg">{shortenTarget(info.target, 72)}</span>
        ))}
      <StatusMark status={step.status} />
      {duration && <span className="shrink-0 text-[11px] tabular-nums text-fg-faint">{duration}</span>}
    </div>
  );
}

/** Codex 式探索分组：连续读文件 / 浏览目录 / 检索合并为一行，可展开查看明细 */
function ExploreRow({ tools, live }: { tools: ToolStep[]; live: boolean }) {
  const running = tools.some((t) => t.status === "running");
  const [manual, setManual] = useState<boolean | null>(null);
  const open = manual ?? (live && running);
  const summary = describeExplore(tools);
  const failed = tools.filter((t) => t.status === "failed").length;
  const lastRunning = [...tools].reverse().find((t) => t.status === "running");
  const lastInfo = lastRunning ? classifyToolLabel(lastRunning.label) : null;

  return (
    <div className="thread-enter flex min-w-0 flex-col">
      <button
        type="button"
        className="group flex w-fit max-w-full min-w-0 items-center gap-2 py-[3px] text-left text-[12.5px] text-fg-muted hover:text-fg"
        onClick={() => setManual(!open)}
        aria-expanded={open}
      >
        <Search size={13} className="shrink-0 text-fg-faint" />
        <span className={`shrink-0 ${running ? "thread-shimmer font-medium" : ""}`}>{running ? "正在探索" : "已探索"}</span>
        <span className="min-w-0 truncate text-fg-faint">
          {running && lastInfo?.target ? shortenTarget(lastInfo.target) : summary}
        </span>
        {failed > 0 && <span className="shrink-0 text-[11px] text-red">{failed} 项失败</span>}
        {open ? <ChevronDown size={12} className="shrink-0 text-fg-faint" /> : <ChevronRight size={12} className="shrink-0 text-fg-faint" />}
      </button>
      {open && (
        <div className="mt-0.5 ml-[6px] flex flex-col border-l border-line pl-3">
          {tools.map((tool, idx) => (
            <ToolRow key={`${tool.callId ?? tool.label}_${idx}`} step={tool} />
          ))}
        </div>
      )}
    </div>
  );
}

function EntryView({ entry, live, isLast, textVariant }: { entry: ActivityEntry; live: boolean; isLast: boolean; textVariant: "answer" | "narration" }) {
  switch (entry.kind) {
    case "thinking": {
      const stepLive = live && entry.step.endedAt === undefined;
      const duration = entry.step.endedAt !== undefined ? entry.step.endedAt - entry.step.startedAt : undefined;
      return <ThinkingRow text={entry.step.text} live={stepLive} durationMs={duration} />;
    }
    case "text":
      return textVariant === "answer" ? (
        <div className="thread-enter py-1 text-[13.5px] leading-[1.75] text-fg">
          <Markdown text={entry.step.text} />
        </div>
      ) : (
        <div className="thread-enter py-0.5 text-[12.5px] leading-[1.65] text-fg-muted">
          <Markdown text={entry.step.text} />
        </div>
      );
    case "explore":
      return <ExploreRow tools={entry.tools} live={live && isLast} />;
    case "tool":
      return <ToolRow step={entry.step} />;
  }
}

/**
 * 时间顺序过程流：思考 / 工具 / 正文交错平铺，不再拆成「思考过程」「阶段进展」「输出日志」三块盒子。
 * textVariant=answer 时正文按正式回答排版（运行中实时流式），narration 时作为过程中的说明弱化显示。
 */
export function ActivityLog({
  steps,
  live,
  textVariant = "narration",
  keyPrefix = "a"
}: {
  steps: NodeStep[];
  live: boolean;
  textVariant?: "answer" | "narration";
  keyPrefix?: string;
}) {
  const entries = useMemo(() => buildActivityEntries(steps, keyPrefix), [steps, keyPrefix]);
  if (entries.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {entries.map((entry, idx) => (
        <EntryView key={entry.key} entry={entry} live={live} isLast={idx === entries.length - 1} textVariant={textVariant} />
      ))}
    </div>
  );
}
