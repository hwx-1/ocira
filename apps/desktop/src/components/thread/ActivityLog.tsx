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
  buildCodexEntries,
  classifyToolLabel,
  describeExplore,
  formatDuration,
  shortenTarget,
  type ActivityEntry,
  type CodexActivityEntry,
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

/** Codex 风格紧凑动作摘要行：「✎ 编辑了文件运行了命令」「🔍 已读取文件运行了命令」「>_ 运行了命令」 */
function ActionGroupRow({ entry, live }: { entry: Extract<CodexActivityEntry, { kind: "action-group" }>; live: boolean }) {
  const running = entry.tools.some((t) => t.status === "running");
  const failed = entry.tools.filter((t) => t.status === "failed").length;
  const [manual, setManual] = useState<boolean | null>(null);
  const open = manual ?? false;
  const Icon =
    entry.primaryCategory === "edit"
      ? FilePen
      : entry.primaryCategory === "read"
        ? Search
        : entry.primaryCategory === "command"
          ? Terminal
          : CATEGORY_ICON[entry.primaryCategory];

  return (
    <div className="thread-enter flex min-w-0 flex-col">
      <button
        type="button"
        className="group inline-flex w-fit max-w-full min-w-0 items-center gap-1.5 py-[3px] text-left text-[12.5px] text-fg-faint transition-colors hover:text-fg-muted"
        onClick={() => setManual(!open)}
        aria-expanded={open}
      >
        {live && running ? (
          <Loader2 size={12} className="shrink-0 animate-spin text-fg-faint" />
        ) : (
          <Icon size={13} className="shrink-0 text-fg-faint" />
        )}
        <span className={`truncate ${live && running ? "thread-shimmer font-medium" : ""}`}>{entry.summary}</span>
        {failed > 0 && <span className="shrink-0 text-[11px] text-red">· {failed} 失败</span>}
        {open && <ChevronDown size={12} className="shrink-0 text-fg-faint" />}
      </button>
      {open && (
        <div className="mt-0.5 ml-[6px] flex flex-col border-l border-line pl-3 pb-1">
          {entry.tools.map((tool, idx) => (
            <ToolRow key={`${tool.callId ?? tool.label}_${idx}`} step={tool} />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 时间顺序过程流：思考 / 工具 / 正文交错平铺。
 * mode="codex" 时对齐 Codex 风格：工具组收敛为「编辑了文件运行了命令」极简摘要行，阶段性说明以正常正文清晰穿插。
 */
export function ActivityLog({
  steps,
  live,
  textVariant = "narration",
  mode = "default",
  keyPrefix = "a"
}: {
  steps: NodeStep[];
  live: boolean;
  textVariant?: "answer" | "narration";
  mode?: "default" | "codex";
  keyPrefix?: string;
}) {
  const defaultEntries = useMemo(
    () => (mode === "default" ? buildActivityEntries(steps, keyPrefix) : []),
    [mode, steps, keyPrefix]
  );
  const codexEntries = useMemo(
    () => (mode === "codex" ? buildCodexEntries(steps, keyPrefix) : []),
    [mode, steps, keyPrefix]
  );

  if (mode === "codex") {
    if (codexEntries.length === 0) return null;
    return (
      <div className="flex min-w-0 flex-col gap-2.5">
        {codexEntries.map((entry, idx) => {
          const isLast = idx === codexEntries.length - 1;
          if (entry.kind === "action-group") {
            return <ActionGroupRow key={entry.key} entry={entry} live={live && isLast} />;
          }
          if (entry.kind === "thinking") {
            const stepLive = live && entry.step.endedAt === undefined;
            const duration = entry.step.endedAt !== undefined ? entry.step.endedAt - entry.step.startedAt : undefined;
            return (
              <ThinkingRow
                key={entry.key}
                text={entry.step.text}
                live={stepLive}
                durationMs={duration}
                defaultOpen={false}
              />
            );
          }
          return (
            <div key={entry.key} className="thread-enter text-[13.5px] leading-[1.72] text-fg">
              <Markdown text={entry.step.text} />
            </div>
          );
        })}
      </div>
    );
  }

  if (defaultEntries.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {defaultEntries.map((entry, idx) => (
        <EntryView key={entry.key} entry={entry} live={live} isLast={idx === defaultEntries.length - 1} textVariant={textVariant} />
      ))}
    </div>
  );
}
