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
import { ThinkingRow, useEnterOnce } from "./ThreadPrimitives";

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

export interface FileChangeStat {
  status?: string;
  path: string;
  additions: number;
  deletions: number;
}

function matchFileStat(target: string | undefined, stats?: FileChangeStat[]): FileChangeStat | undefined {
  if (!target || !stats || stats.length === 0) return undefined;
  const norm = target.replace(/\\/g, "/").replace(/^\.\//, "");
  return (
    stats.find((s) => s.path === norm) ??
    stats.find((s) => norm.endsWith(`/${s.path}`) || s.path.endsWith(`/${norm}`) || s.path === norm.split("/").pop())
  );
}

/** 单个工具调用行：图标 + 动词 + 对象（修改文件高亮并带 +N -M，点击直达右侧代码变更） */
const ToolRow = React.memo(function ToolRow({
  step,
  enterKey,
  fileStats,
  onOpenChanges
}: {
  step: ToolStep;
  /** 步骤的稳定标识：fadeIn 只在首次出现时播放 */
  enterKey?: string;
  fileStats?: FileChangeStat[];
  onOpenChanges?: (filePath?: string) => void;
}) {
  const enter = useEnterOnce(enterKey);
  const info = classifyToolLabel(step.label);
  const Icon = CATEGORY_ICON[info.category];
  const running = step.status === "running";
  const verb = running
    ? info.activeVerb
    : step.status === "failed" && info.category === "command"
      ? "命令执行失败"
      : info.category === "command"
        ? "已运行"
        : info.category === "read"
          ? "已读取"
          : info.category === "search"
            ? "已搜索"
            : info.category === "edit"
              ? "已编辑"
              : info.doneVerb;
  const duration = stepDuration(step);
  const isEdit = info.category === "edit" && Boolean(info.target);
  const stat = isEdit ? matchFileStat(info.target, fileStats) : undefined;

  if (isEdit && onOpenChanges) {
    return (
      <button
        type="button"
        onClick={() => onOpenChanges(stat?.path ?? info.target)}
        className={`${enter} group/edit flex w-fit max-w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-[3px] -mx-1.5 text-left text-[12.5px] transition-colors hover:bg-blue/8`}
        title={`点击在右侧代码变更中查看 ${stat?.path ?? info.target}`}
      >
        <Icon size={13} className="shrink-0 text-blue" />
        <span className={`shrink-0 text-blue/80 ${running ? "thread-shimmer font-medium" : ""}`}>{verb}</span>
        <span className="min-w-0 truncate font-code text-[11.5px] font-medium text-blue group-hover/edit:underline">
          {shortenTarget(info.target!, 72)}
        </span>
        {stat && (
          <span className="inline-flex shrink-0 items-center gap-1 font-code text-[11px] font-medium tabular-nums">
            <span className="text-green">+{stat.additions}</span>
            <span className="text-red">-{stat.deletions}</span>
          </span>
        )}
        <StatusMark status={step.status} />
        {duration && <span className="shrink-0 text-[11px] tabular-nums text-fg-faint">{duration}</span>}
      </button>
    );
  }

  return (
    <div className={`${enter} flex min-w-0 items-center gap-2 py-[3px] text-[12.5px] text-fg-muted`} title={step.label}>
      <Icon size={13} className={`shrink-0 ${isEdit ? "text-blue" : "text-fg-faint"}`} />
      <span className={`shrink-0 ${running ? "thread-shimmer font-medium" : ""}`}>{verb}</span>
      {info.target &&
        (info.category === "command" || info.category === "git" ? (
          <code className="min-w-0 truncate rounded-[5px] bg-active px-1.5 py-[1px] font-code text-[11.5px] text-fg">{info.target}</code>
        ) : (
          <span className={`min-w-0 truncate font-code text-[11.5px] ${isEdit ? "font-medium text-blue" : "text-fg"}`}>
            {shortenTarget(info.target, 72)}
          </span>
        ))}
      {stat && (
        <span className="inline-flex shrink-0 items-center gap-1 font-code text-[11px] font-medium tabular-nums">
          <span className="text-green">+{stat.additions}</span>
          <span className="text-red">-{stat.deletions}</span>
        </span>
      )}
      <StatusMark status={step.status} />
      {duration && <span className="shrink-0 text-[11px] tabular-nums text-fg-faint">{duration}</span>}
    </div>
  );
});

/** Codex 式探索分组：连续读文件 / 浏览目录 / 检索合并为一行，可展开查看明细 */
const ExploreRow = React.memo(function ExploreRow({ tools, live, enterKey }: { tools: ToolStep[]; live: boolean; enterKey?: string }) {
  const enter = useEnterOnce(enterKey);
  const running = tools.some((t) => t.status === "running");
  const [manual, setManual] = useState<boolean | null>(null);
  const open = manual ?? (live && running);
  const summary = describeExplore(tools);
  const failed = tools.filter((t) => t.status === "failed").length;
  const lastRunning = [...tools].reverse().find((t) => t.status === "running");
  const lastInfo = lastRunning ? classifyToolLabel(lastRunning.label) : null;

  return (
    <div className={`${enter} flex min-w-0 flex-col`}>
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
        <div className="mt-1 flex flex-col pl-4">
          {tools.map((tool, idx) => (
            <ToolRow
              key={`${tool.callId ?? tool.label}_${idx}`}
              step={tool}
              enterKey={enterKey ? `${enterKey}:tool:${tool.callId ?? tool.startedAt}` : undefined}
            />
          ))}
        </div>
      )}
    </div>
  );
});

function EntryView({
  entry,
  enterKey,
  live,
  isLast,
  textVariant,
  fileStats,
  onOpenChanges
}: {
  entry: ActivityEntry;
  /** 条目的稳定标识（来自步骤自身，不用下标）：fadeIn 只在首次出现时播放 */
  enterKey?: string;
  live: boolean;
  isLast: boolean;
  textVariant: "answer" | "narration";
  fileStats?: FileChangeStat[];
  onOpenChanges?: (filePath?: string) => void;
}) {
  const enter = useEnterOnce(enterKey);
  switch (entry.kind) {
    case "thinking": {
      const stepLive = live && entry.step.endedAt === undefined;
      const duration = entry.step.endedAt !== undefined ? entry.step.endedAt - entry.step.startedAt : undefined;
      return <ThinkingRow live={stepLive} durationMs={duration} />;
    }
    case "text":
      return textVariant === "answer" ? (
        <div className={`${enter} py-1 text-[15px] leading-[1.78] text-fg`}>
          <Markdown text={entry.step.text} streaming={live && isLast} />
        </div>
      ) : (
        <div className={`${enter} py-0.5 text-[12.5px] leading-[1.68] text-fg-muted`}>
          <Markdown text={entry.step.text} streaming={live && isLast} />
        </div>
      );
    case "explore":
      return <ExploreRow tools={entry.tools} live={live && isLast} enterKey={enterKey} />;
    case "tool":
      return <ToolRow step={entry.step} enterKey={enterKey} fileStats={fileStats} onOpenChanges={onOpenChanges} />;
  }
}

/** Codex 风格的过程文本行（单独成组件，以便按稳定 key 去重入场动画） */
const CodexTextRow = React.memo(function CodexTextRow({
  enterKey,
  text,
  streaming,
  textVariant
}: {
  enterKey?: string;
  text: string;
  streaming: boolean;
  textVariant: "answer" | "narration";
}) {
  const enter = useEnterOnce(enterKey);
  return (
    <div
      className={`${enter} ${
        textVariant === "answer" ? "text-[15px] leading-[1.78] text-fg" : "text-[13px] leading-[1.68] text-fg-muted"
      }`}
    >
      <Markdown text={text} streaming={streaming} />
    </div>
  );
});

/** Codex 风格紧凑动作摘要行：「✎ 编辑了文件运行了命令」「🔍 已读取文件运行了命令」「>_ 运行了命令」 */
const ActionGroupRow = React.memo(function ActionGroupRow({
  entry,
  live,
  enterKey,
  fileStats,
  onOpenChanges
}: {
  entry: Extract<CodexActivityEntry, { kind: "action-group" }>;
  live: boolean;
  enterKey?: string;
  fileStats?: FileChangeStat[];
  onOpenChanges?: (filePath?: string) => void;
}) {
  const enter = useEnterOnce(enterKey);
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

  // 提取本组内实际编辑的文件，方便单行直接展示彩色文件名 + +N -M 并一键跳转右侧代码变更
  const editedTargets = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ raw: string; stat?: FileChangeStat }> = [];
    for (const tool of entry.tools) {
      const info = classifyToolLabel(tool.label);
      if (info.category !== "edit" || !info.target || seen.has(info.target)) continue;
      seen.add(info.target);
      list.push({ raw: info.target, stat: matchFileStat(info.target, fileStats) });
    }
    return list;
  }, [entry.tools, fileStats]);

  return (
    <div className={`${enter} flex min-w-0 flex-col gap-1`}>
      <button
        type="button"
        className="group inline-flex w-fit max-w-full min-w-0 items-center gap-1.5 py-[3px] text-left text-[12.5px] text-fg-faint transition-colors hover:text-fg-muted"
        onClick={() => setManual(!open)}
        aria-expanded={open}
      >
        {live && running ? (
          <Loader2 size={12} className="shrink-0 animate-spin text-fg-faint" />
        ) : (
          <Icon size={13} className={`shrink-0 ${editedTargets.length > 0 ? "text-blue" : "text-fg-faint"}`} />
        )}
        <span className={`truncate ${live && running ? "thread-shimmer font-medium" : ""}`}>{entry.summary}</span>
        {failed > 0 && <span className="shrink-0 text-[11px] text-red">· {failed} 失败</span>}
        {open ? (
          <ChevronDown size={12} className="shrink-0 text-fg-faint" />
        ) : (
          <ChevronRight size={12} className="shrink-0 text-fg-faint/70 transition-opacity group-hover:text-fg-muted" />
        )}
      </button>
      {/* 被修改的文件：轻量淡蓝底色 + +N -M，无外框线 */}
      {!open && editedTargets.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pl-4">
          {editedTargets.map(({ raw, stat }) => (
            <button
              key={raw}
              type="button"
              onClick={() => onOpenChanges?.(stat?.path ?? raw)}
              className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-blue/8 px-2 py-0.5 text-[11.5px] transition-colors hover:bg-blue/14"
              title={`点击在右侧代码变更中查看 ${stat?.path ?? raw}`}
            >
              <span className="truncate font-code font-medium text-blue">{shortenTarget(stat?.path ?? raw, 42)}</span>
              {stat && (
                <span className="inline-flex shrink-0 items-center gap-1 font-code text-[10.5px] font-medium tabular-nums">
                  <span className="text-green">+{stat.additions}</span>
                  <span className="text-red">-{stat.deletions}</span>
                </span>
              )}
            </button>
          ))}
        </div>
      )}
      {open && (
        <div className="mt-1 flex flex-col pl-4 pb-1">
          {entry.tools.map((tool, idx) => (
            <ToolRow
              key={`${tool.callId ?? tool.label}_${idx}`}
              step={tool}
              enterKey={enterKey ? `${enterKey}:tool:${tool.callId ?? tool.startedAt}` : undefined}
              fileStats={fileStats}
              onOpenChanges={onOpenChanges}
            />
          ))}
        </div>
      )}
    </div>
  );
});

/**
 * 时间顺序过程流：思考 / 工具 / 正文交错平铺。
 * mode="codex" 时对齐 Codex 风格：工具组收敛为「编辑了文件运行了命令」极简摘要行，阶段性说明以正常正文清晰穿插。
 */
export const ActivityLog = React.memo(function ActivityLog({
  steps,
  live,
  textVariant = "narration",
  mode = "default",
  keyPrefix = "a",
  fileStats,
  onOpenChanges
}: {
  steps: NodeStep[];
  live: boolean;
  textVariant?: "answer" | "narration";
  mode?: "default" | "codex";
  keyPrefix?: string;
  fileStats?: FileChangeStat[];
  onOpenChanges?: (filePath?: string) => void;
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
            return (
              <ActionGroupRow
                key={entry.key}
                entry={entry}
                enterKey={entry.key}
                live={live && isLast}
                fileStats={fileStats}
                onOpenChanges={onOpenChanges}
              />
            );
          }
          if (entry.kind === "thinking") {
            const stepLive = live && entry.step.endedAt === undefined;
            const duration = entry.step.endedAt !== undefined ? entry.step.endedAt - entry.step.startedAt : undefined;
            return (
              <ThinkingRow
                key={entry.key}
                live={stepLive}
                durationMs={duration}
              />
            );
          }
          return (
            <CodexTextRow
              key={entry.key}
              enterKey={entry.key}
              text={entry.step.text}
              streaming={live && isLast}
              textVariant={textVariant}
            />
          );
        })}
      </div>
    );
  }

  if (defaultEntries.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {defaultEntries.map((entry, idx) => (
        <EntryView
          key={entry.key}
          entry={entry}
          enterKey={entry.key}
          live={live}
          isLast={idx === defaultEntries.length - 1}
          textVariant={textVariant}
          fileStats={fileStats}
          onOpenChanges={onOpenChanges}
        />
      ))}
    </div>
  );
});
