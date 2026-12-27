import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  ExternalLink,
  FileCode2,
  FileDiff,
  GitBranch,
  Loader2,
  RefreshCw,
  Search
} from "lucide-react";
import { daemonRpc } from "../../lib/daemon-rpc";
import { highlightCode, inferHighlightLangFromPath, SYNTAX_TOKEN_CLASS } from "../../lib/code-highlight";
import {
  aggregateGroupChanges,
  type GroupAggregatedFile,
  type GroupAggregatedFileTouch,
  type GroupWorkerDiffSnapshot
} from "../../lib/group-changes";
import type { BotInfo } from "../../lib/workspace-types";
import { BotAvatar } from "../BotAvatar";
import { CopyButton } from "../thread/Markdown";

export interface GroupChangesPanelProps {
  snapshots: GroupWorkerDiffSnapshot[];
  loading: boolean;
  bots: Map<string, BotInfo>;
  disabled?: boolean;
  onRefresh: () => Promise<void>;
  onInspectSandbox: (botId: string, workerId: string) => void;
  onOpenTask: (taskId: string) => void;
  onRefreshWorkers: () => Promise<void>;
}

const STATUS_BADGE: Record<GroupAggregatedFile["status"], { label: string; cls: string }> = {
  A: { label: "新增", cls: "bg-green-bg text-green border-green/25" },
  M: { label: "修改", cls: "bg-blue/12 text-blue border-blue/25" },
  D: { label: "删除", cls: "bg-red-bg text-red border-red/25" }
};

function splitDirAndName(filePath: string): { dir: string; name: string } {
  const idx = filePath.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: filePath };
  return { dir: filePath.slice(0, idx), name: filePath.slice(idx + 1) };
}

function HighlightedDiffLine({ text, lang }: { text: string; lang: string }) {
  const tokens = useMemo(() => highlightCode(text, lang), [text, lang]);
  return (
    <>
      {tokens.map((tok, i) =>
        tok.kind === "plain" ? (
          <React.Fragment key={i}>{tok.text}</React.Fragment>
        ) : (
          <span key={i} className={SYNTAX_TOKEN_CLASS[tok.kind]}>
            {tok.text}
          </span>
        )
      )}
    </>
  );
}

/**
 * 群聊集中「变更文件」审阅视图：
 * 把群内全部 Bot 独立 worktree 沙箱修改过的文件汇聚在一张清单里，支持按 Bot/状态筛选、
 * 标出多 Bot 修改同一文件的潜在冲突、右侧带语法高亮的统一 Diff 预览，以及一键提交/应用到主工作区。
 */
export function GroupChangesPanel({
  snapshots,
  loading,
  bots,
  disabled,
  onRefresh,
  onInspectSandbox,
  onOpenTask,
  onRefreshWorkers
}: GroupChangesPanelProps) {
  const [botFilter, setBotFilter] = useState<string>("all");
  const [includeApplied, setIncludeApplied] = useState(false);
  const [query, setQuery] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [selectedTouchKey, setSelectedTouchKey] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const summary = useMemo(
    () => aggregateGroupChanges(snapshots, { botFilter, includeApplied, query }),
    [snapshots, botFilter, includeApplied, query]
  );

  // 可筛选的参与改动 Bot 列表
  const contributorBots = useMemo(() => {
    const map = new Map<string, { id: string; name: string; files: number }>();
    for (const snap of snapshots) {
      if (snap.parsedFiles.length === 0) continue;
      if (!includeApplied && snap.worktreeState !== "active") continue;
      if (!snap.botId) continue;
      const cur = map.get(snap.botId);
      if (cur) cur.files += snap.parsedFiles.length;
      else map.set(snap.botId, { id: snap.botId, name: snap.botName, files: snap.parsedFiles.length });
    }
    return [...map.values()];
  }, [snapshots, includeApplied]);

  // 自动保持选中有效文件
  useEffect(() => {
    if (summary.files.length === 0) {
      setSelectedPath(null);
      return;
    }
    if (!selectedPath || !summary.files.some((f) => f.path === selectedPath)) {
      setSelectedPath(summary.files[0].path);
    }
  }, [summary.files, selectedPath]);

  const selectedFile = useMemo(
    () => summary.files.find((f) => f.path === selectedPath) ?? summary.files[0] ?? null,
    [summary.files, selectedPath]
  );

  useEffect(() => {
    if (!selectedFile) {
      setSelectedTouchKey(null);
      return;
    }
    const keys = selectedFile.touches.map((t) => `${t.taskId}:${t.workerId}`);
    if (!selectedTouchKey || !keys.includes(selectedTouchKey)) {
      setSelectedTouchKey(keys[0] ?? null);
    }
  }, [selectedFile, selectedTouchKey]);

  const activeTouch: GroupAggregatedFileTouch | null = useMemo(() => {
    if (!selectedFile) return null;
    return (
      selectedFile.touches.find((t) => `${t.taskId}:${t.workerId}` === selectedTouchKey) ??
      selectedFile.touches[0] ??
      null
    );
  }, [selectedFile, selectedTouchKey]);

  const runSandboxAction = async (key: string, fn: () => Promise<void>) => {
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      await fn();
      await onRefresh();
      await onRefreshWorkers();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const lang = useMemo(() => inferHighlightLangFromPath(selectedFile?.path), [selectedFile?.path]);
  const rawFilePatch = useMemo(() => {
    if (!activeTouch) return "";
    return activeTouch.file.lines
      .map((l) => (l.kind === "meta" ? l.text : l.kind === "add" ? `+${l.text}` : l.kind === "del" ? `-${l.text}` : ` ${l.text}`))
      .join("\n");
  }, [activeTouch]);

  const totalAppliedCount = useMemo(
    () => snapshots.filter((s) => s.worktreeState !== "active" && s.parsedFiles.length > 0).length,
    [snapshots]
  );

  return (
    <div className="gc-review flex min-h-0 flex-1 flex-col bg-surface">
      {/* 顶部汇总与筛选工具栏 */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line/60 bg-subtle/35 px-4 py-2.5 text-xs">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 font-semibold text-fg">
            <FileDiff size={14} className="text-accent" />
            群聊变更汇总
          </span>
          <span className="rounded-full bg-surface px-2 py-0.5 text-[11px] font-medium text-fg-muted ring-1 ring-line">
            {summary.totalFiles} 个文件
          </span>
          {summary.totalAdditions > 0 && (
            <span className="font-code text-[11.5px] font-medium text-green">+{summary.totalAdditions}</span>
          )}
          {summary.totalDeletions > 0 && (
            <span className="font-code text-[11.5px] font-medium text-red">-{summary.totalDeletions}</span>
          )}
          {summary.conflictFileCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full border border-amber-border bg-amber-bg/70 px-2 py-0.5 text-[11px] font-medium text-amber">
              <AlertTriangle size={11} />
              {summary.conflictFileCount} 处多 Bot 同文件改动
            </span>
          )}
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <div className="relative flex items-center">
            <Search size={12} className="pointer-events-none absolute left-2.5 text-fg-faint" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="筛选文件路径或 Bot…"
              className="oc-field h-7 w-[180px] rounded-lg pr-2.5 pl-7 text-[11.5px] text-fg placeholder:text-fg-faint"
            />
          </div>

          <button
            type="button"
            className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-[11.5px] transition-colors ${
              includeApplied
                ? "border-line-strong bg-active font-medium text-fg"
                : "border-line/65 bg-surface text-fg-muted hover:bg-hover hover:text-fg"
            }`}
            onClick={() => setIncludeApplied((v) => !v)}
            title="切换是否显示已应用/历史沙箱的改动"
          >
            <span>{includeApplied ? "含已应用" : "仅待应用"}</span>
            {totalAppliedCount > 0 && !includeApplied && (
              <span className="text-[10.5px] text-fg-faint">(+{totalAppliedCount})</span>
            )}
          </button>

          <button
            type="button"
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-line/65 bg-surface px-2.5 text-[11.5px] text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
            disabled={loading}
            onClick={() => void onRefresh()}
          >
            {loading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
            <span>刷新</span>
          </button>
        </div>
      </div>

      {/* Bot 成员过滤条 */}
      {contributorBots.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-line/50 bg-surface px-4 py-1.5 text-[11.5px]">
          <button
            type="button"
            className={`rounded-full px-2.5 py-0.5 transition-colors ${
              botFilter === "all" ? "bg-accent font-medium text-accent-contrast" : "bg-subtle text-fg-muted hover:bg-hover hover:text-fg"
            }`}
            onClick={() => setBotFilter("all")}
          >
            全部成员
          </button>
          {contributorBots.map((b) => {
            const bot = bots.get(b.id);
            const active = botFilter === b.id;
            return (
              <button
                key={b.id}
                type="button"
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 transition-colors ${
                  active ? "bg-accent font-medium text-accent-contrast" : "bg-subtle text-fg-muted hover:bg-hover hover:text-fg"
                }`}
                onClick={() => setBotFilter(b.id)}
              >
                <BotAvatar avatar={bot?.avatar} size="xs" />
                <span className="max-w-[160px] truncate">{b.name}</span>
                <span className={`text-[10.5px] ${active ? "opacity-80" : "text-fg-faint"}`}>{b.files}</span>
              </button>
            );
          })}
        </div>
      )}

      {(notice || error) && (
        <div
          className={`flex items-center justify-between border-b border-line/50 px-4 py-1.5 text-[11.5px] ${
            error ? "bg-red-bg/50 text-red" : "bg-green-bg/50 text-green"
          }`}
        >
          <span>{error ?? notice}</span>
          <button
            type="button"
            className="text-[11px] opacity-75 hover:opacity-100"
            onClick={() => {
              setError(null);
              setNotice(null);
            }}
          >
            关闭
          </button>
        </div>
      )}

      {/* 主体：左侧文件清单 + 右侧语法高亮 Diff */}
      {summary.files.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center text-fg-faint">
          <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-subtle text-fg-muted">
            {loading ? <Loader2 size={20} className="animate-spin" /> : <FileCode2 size={20} />}
          </span>
          <div className="text-[13px] font-medium text-fg">
            {loading ? "正在汇总群内各 Bot 沙箱改动…" : includeApplied ? "暂无可展示的沙箱代码改动" : "暂无待应用的沙箱代码改动"}
          </div>
          <p className="m-0 max-w-[380px] text-[12px] leading-relaxed">
            {includeApplied
              ? "当群内 Bot 在独立工作树中修改文件后，这里会自动集中列出全部文件、增删行数和语法高亮 Diff。"
              : totalAppliedCount > 0
                ? `有 ${totalAppliedCount} 个沙箱的改动已应用到主工作区，点击右上角「仅待应用」可切换查看历史改动。`
                : "当群内 Bot 派活修改代码后，所有改动文件会集中汇总在这里，方便逐文件审阅与一键应用。"}
          </p>
          {!includeApplied && totalAppliedCount > 0 && (
            <button
              type="button"
              className="mt-1 rounded-full bg-subtle px-3 py-1 text-[11.5px] font-medium text-fg hover:bg-hover"
              onClick={() => setIncludeApplied(true)}
            >
              查看已应用的 {totalAppliedCount} 个沙箱改动
            </button>
          )}
        </div>
      ) : (
        <div className="gc-review-split flex min-h-0 flex-1 overflow-hidden">
          {/* 左栏：集中变更文件列表 */}
          <aside className="flex w-[310px] shrink-0 flex-col border-r border-line/60 bg-sidebar/40 max-[980px]:w-[240px]">
            <div className="flex items-center justify-between border-b border-line/50 px-3 py-2 text-[11px] font-medium text-fg-faint">
              <span>已修改文件 ({summary.files.length})</span>
              <span>按冲突 / 路径排序</span>
            </div>
            <div className="flex-1 overflow-y-auto p-1.5">
              {summary.files.map((item) => {
                const selected = item.path === selectedFile?.path;
                const { dir, name } = splitDirAndName(item.path);
                const badge = STATUS_BADGE[item.status];
                return (
                  <button
                    key={item.path}
                    type="button"
                    onClick={() => setSelectedPath(item.path)}
                    className={`mb-1 flex w-full flex-col gap-1 rounded-xl px-2.5 py-2 text-left transition-colors ${
                      selected
                        ? "bg-active/90 ring-1 ring-line-strong"
                        : "hover:bg-hover/70"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className={`shrink-0 rounded border px-1 py-px text-[9.5px] font-semibold ${badge.cls}`}>
                        {item.status}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-code text-[12px] font-medium text-fg" title={item.path}>
                        {name}
                      </span>
                      {item.hasConflict && (
                        <span
                          className="shrink-0 text-amber"
                          title="多个待应用沙箱同时修改了该文件，应用前请确认合并顺序"
                        >
                          <AlertTriangle size={12} />
                        </span>
                      )}
                      <span className="shrink-0 font-code text-[10.5px]">
                        {item.totalAdditions > 0 && <span className="text-green">+{item.totalAdditions}</span>}
                        {item.totalDeletions > 0 && <span className="ml-1 text-red">-{item.totalDeletions}</span>}
                      </span>
                    </div>
                    {dir && (
                      <div className="truncate font-code text-[10.5px] text-fg-faint" title={dir}>
                        {dir}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-1 pt-0.5">
                      {item.touches.map((touch) => {
                        const bot = touch.botId ? bots.get(touch.botId) : undefined;
                        return (
                          <span
                            key={`${touch.taskId}:${touch.workerId}`}
                            className="inline-flex max-w-full items-center gap-1 rounded-full bg-surface/80 px-1.5 py-px text-[10px] text-fg-muted ring-1 ring-line/60"
                          >
                            <BotAvatar avatar={bot?.avatar} size="xs" />
                            <span className="max-w-[110px] truncate">{touch.botName}</span>
                            {touch.worktreeState === "applied" && (
                              <span className="text-green">已应用</span>
                            )}
                          </span>
                        );
                      })}
                    </div>
                  </button>
                );
              })}
            </div>
          </aside>

          {/* 右栏：选中文件的语法高亮 Diff 与沙箱操作 */}
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-surface">
            {selectedFile && activeTouch && (
              <>
                <div className="flex flex-wrap items-center gap-2 border-b border-line/60 bg-subtle/30 px-4 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className={`shrink-0 rounded border px-1.5 py-px text-[10px] font-semibold ${STATUS_BADGE[selectedFile.status].cls}`}>
                        {STATUS_BADGE[selectedFile.status].label}
                      </span>
                      <span className="truncate font-code text-[12.5px] font-semibold text-fg" title={selectedFile.path}>
                        {selectedFile.path}
                      </span>
                      <span className="shrink-0 font-code text-[11.5px]">
                        <span className="text-green">+{activeTouch.additions}</span>{" "}
                        <span className="text-red">-{activeTouch.deletions}</span>
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-fg-faint">
                      <span className="inline-flex items-center gap-1 text-fg-muted">
                        <BotAvatar avatar={activeTouch.botId ? bots.get(activeTouch.botId)?.avatar : undefined} size="xs" />
                        <span className="font-medium text-fg">{activeTouch.botName}</span>
                      </span>
                      {activeTouch.branch && (
                        <span className="inline-flex items-center gap-1 font-code">
                          <GitBranch size={11} />
                          {activeTouch.branch}
                        </span>
                      )}
                      <span>第 {activeTouch.round} 轮</span>
                      {activeTouch.worktreeState === "applied" && (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-green-bg px-2 py-px text-[10.5px] font-medium text-green">
                          <Check size={10} /> 已应用到主工作区
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <CopyButton text={rawFilePatch} label="复制补丁" className="h-7 border border-line/65 bg-surface px-2" />
                    {activeTouch.botId && (
                      <button
                        type="button"
                        className="inline-flex h-7 items-center gap-1 rounded-lg border border-line/65 bg-surface px-2.5 text-[11.5px] text-fg-muted hover:bg-hover hover:text-fg"
                        onClick={() => onInspectSandbox(activeTouch.botId!, activeTouch.workerId)}
                      >
                        <span>进入沙箱</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="inline-flex h-7 items-center gap-1 rounded-lg border border-line/65 bg-surface px-2.5 text-[11.5px] text-fg-muted hover:bg-hover hover:text-fg"
                      onClick={() => onOpenTask(activeTouch.taskId)}
                    >
                      <span>任务线程</span>
                      <ExternalLink size={11} />
                    </button>
                    {activeTouch.worktreeState === "active" && (
                      <>
                        <button
                          type="button"
                          disabled={disabled || busyKey !== null}
                          className="inline-flex h-7 items-center gap-1 rounded-lg border border-line/65 bg-surface px-2.5 text-[11.5px] text-fg hover:bg-hover disabled:opacity-50"
                          onClick={() =>
                            void runSandboxAction(`commit:${activeTouch.taskId}`, async () => {
                              const res = await daemonRpc.request<{ branch?: string; commitSha?: string | null }>(
                                "worktree.commit",
                                { taskId: activeTouch.taskId }
                              );
                              const sha = res?.commitSha ? ` (${res.commitSha.slice(0, 7)})` : "";
                              setNotice(`已提交「${activeTouch.botName}」沙箱到分支 ${res?.branch ?? activeTouch.branch ?? ""}${sha}`);
                            })
                          }
                        >
                          {busyKey === `commit:${activeTouch.taskId}` ? (
                            <Loader2 size={11} className="animate-spin" />
                          ) : (
                            <GitBranch size={11} />
                          )}
                          <span>提交分支</span>
                        </button>
                        <button
                          type="button"
                          disabled={disabled || busyKey !== null}
                          className="inline-flex h-7 items-center gap-1 rounded-lg bg-accent px-3 text-[11.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
                          onClick={() =>
                            void runSandboxAction(`apply:${activeTouch.taskId}`, async () => {
                              await daemonRpc.request("worktree.apply", { taskId: activeTouch.taskId });
                              setNotice(`已将「${activeTouch.botName}」沙箱的全部改动应用到主工作区`);
                            })
                          }
                        >
                          {busyKey === `apply:${activeTouch.taskId}` ? (
                            <Loader2 size={11} className="animate-spin" />
                          ) : (
                            <Check size={11} />
                          )}
                          <span>应用该沙箱</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* 若多个沙箱改了同一个文件，提供切换 tab */}
                {selectedFile.touches.length > 1 && (
                  <div className="flex flex-wrap items-center gap-1.5 border-b border-line/50 bg-amber-bg/30 px-4 py-1.5 text-[11px]">
                    <span className="inline-flex items-center gap-1 font-medium text-amber">
                      <AlertTriangle size={11} />
                      多个沙箱修改了此文件，切换对比：
                    </span>
                    {selectedFile.touches.map((touch) => {
                      const key = `${touch.taskId}:${touch.workerId}`;
                      const current = key === `${activeTouch.taskId}:${activeTouch.workerId}`;
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => setSelectedTouchKey(key)}
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 transition-colors ${
                            current
                              ? "bg-surface font-medium text-fg ring-1 ring-line-strong"
                              : "text-fg-muted hover:bg-surface/60 hover:text-fg"
                          }`}
                        >
                          <span>{touch.botName}</span>
                          <span className="font-code text-[10px] text-fg-faint">R{touch.round}</span>
                          <span className="font-code text-[10px] text-green">+{touch.additions}</span>
                          <span className="font-code text-[10px] text-red">-{touch.deletions}</span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* 语法高亮 Diff 主体 */}
                <div className="flex-1 overflow-auto p-3">
                  <div className="overflow-x-auto rounded-xl border border-line/70 bg-subtle/35 font-code text-[12px] leading-[1.65]">
                    {activeTouch.file.lines.map((line, lIdx) => {
                      if (line.kind === "meta") {
                        return (
                          <div
                            key={lIdx}
                            className={`border-y border-line/40 bg-subtle/80 px-3 py-1 text-[11px] text-blue ${lIdx === 0 ? "border-t-0" : ""}`}
                          >
                            {line.text}
                          </div>
                        );
                      }
                      const rowBg =
                        line.kind === "add"
                          ? "bg-green-bg/55"
                          : line.kind === "del"
                            ? "bg-red-bg/55"
                            : "";
                      const sign = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
                      const signCls =
                        line.kind === "add"
                          ? "text-green font-semibold"
                          : line.kind === "del"
                            ? "text-red font-semibold"
                            : "text-fg-faint/60";
                      return (
                        <div key={lIdx} className={`flex min-w-max items-stretch ${rowBg}`}>
                          <span className="w-11 shrink-0 select-none border-r border-line/40 pr-2 text-right text-[10.5px] tabular-nums text-fg-faint">
                            {line.oldLine ?? ""}
                          </span>
                          <span className="w-11 shrink-0 select-none border-r border-line/40 pr-2 text-right text-[10.5px] tabular-nums text-fg-faint">
                            {line.newLine ?? ""}
                          </span>
                          <span className={`w-5 shrink-0 select-none text-center ${signCls}`}>{sign}</span>
                          <span className="flex-1 pr-4 whitespace-pre text-fg">
                            <HighlightedDiffLine text={line.text} lang={lang} />
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
