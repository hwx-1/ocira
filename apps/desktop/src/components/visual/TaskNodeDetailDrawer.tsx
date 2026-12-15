import React, { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  CircleX,
  Clock,
  Copy,
  GitBranch,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  X
} from "lucide-react";
import type { DagNodeStatus, ExpertConfig } from "@myagent/protocol-sdk";
import { parseGeneratedAssets } from "../../lib/generated-assets";
import { getNodeResultText, type ApprovalItem } from "../../lib/workspace-types";
import { GeneratedAssetCards } from "../thread/GeneratedAssetCards";
import { Markdown } from "../thread/Markdown";
import { formatNodeDuration, type VisualNodeItem } from "./agent-visual-model";

const STATUS_META: Record<DagNodeStatus, { label: string; chipClass: string }> = {
  pending: { label: "等待前置", chipClass: "bg-active text-fg-muted" },
  running: { label: "执行中", chipClass: "bg-blue/10 text-blue" },
  waiting_approval: { label: "等待审批", chipClass: "bg-amber-bg text-amber" },
  completed: { label: "已完成", chipClass: "bg-green-bg text-green" },
  failed: { label: "执行失败", chipClass: "bg-red-bg text-red" }
};

export interface TaskNodeDetailDrawerProps {
  item: VisualNodeItem;
  nodeMap: Record<string, VisualNodeItem>;
  expert?: ExpertConfig;
  pendingApprovals: ApprovalItem[];
  approvalBusy?: Record<string, "approve" | "reject">;
  onResolve?: (approvalId: string, approved: boolean, feedback?: string) => void;
  onSelectNode: (nodeId: string) => void;
  onOpenChanges?: () => void;
  onClose: () => void;
  compact?: boolean;
  /** 任务工作目录：节点输出里落盘的素材按它解析成可打开 / 可预览的卡片 */
  projectPath?: string;
}

/** 节点任务详情抽屉：展示认领指令、所属 Agent、上下游依赖、实时步骤进度、思考记录与完整输出 */
export function TaskNodeDetailDrawer({
  item,
  nodeMap,
  expert,
  pendingApprovals,
  approvalBusy,
  onResolve,
  onSelectNode,
  onOpenChanges,
  onClose,
  compact = false,
  projectPath
}: TaskNodeDetailDrawerProps) {
  const { node } = item;
  const statusMeta = STATUS_META[item.status];
  const outRef = useRef<HTMLPreElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState(false);
  const [outputTab, setOutputTab] = useState<"raw" | "result">("raw");
  const [stepsOpen, setStepsOpen] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  // 节点运行中时每秒刷新一次耗时显示
  useEffect(() => {
    if (item.status !== "running" && item.status !== "waiting_approval") return;
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [item.status]);

  // 运行中自动滚动到最新输出
  useEffect(() => {
    const el = outRef.current;
    if (el && (item.status === "running" || item.status === "waiting_approval")) {
      el.scrollTop = el.scrollHeight;
    }
  }, [node.output, item.status]);

  // Esc 关闭详情抽屉
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      const overlay = drawerRef.current?.closest("[data-execution-overlay]");
      if (overlay && (!overlay.contains(e.target as Node) || overlay.classList.contains("hidden"))) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // 切换到另一个节点时，执行步骤重新收起，保持详情页默认紧凑
  useEffect(() => {
    setStepsOpen(false);
  }, [item.nodeId]);

  const cleanResult = getNodeResultText(node);
  const displayOutput = outputTab === "result" && cleanResult ? cleanResult : node.output || cleanResult;
  // 输出里带「已生成素材」清单时摘出来渲染成卡片，原始日志里不再重复这段文本
  const { body: outputBody, assets: outputAssets } = parseGeneratedAssets(displayOutput);
  const outputText = outputAssets.length > 0 ? outputBody : displayOutput;
  const duration = formatNodeDuration(node.startedAt, node.completedAt, nowTick);
  const instruction = (node.instruction ?? "").trim();

  const handleCopy = async () => {
    if (!displayOutput) return;
    try {
      await navigator.clipboard.writeText(displayOutput);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* 忽略剪贴板权限错误 */
    }
  };

  return (
    <aside
      ref={drawerRef}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      className={
        compact
          ? "absolute inset-0 z-20 flex flex-col bg-surface"
          : "flex w-[420px] shrink-0 flex-col border-l border-line bg-surface max-[1120px]:w-[360px]"
      }
      aria-label={`任务详情：${item.title}`}
    >
      {/* 顶栏 */}
      <div className="flex items-start gap-2 px-4 pt-3.5 pb-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${statusMeta.chipClass}`}>
              {item.status === "running" && <Loader2 size={10} className="animate-spin" />}
              {item.status === "completed" && <CheckCircle2 size={10} />}
              {item.status === "failed" && <CircleX size={10} />}
              {item.status === "waiting_approval" && <ShieldAlert size={10} />}
              {item.status === "pending" && <Circle size={10} />}
              <span>{statusMeta.label}</span>
            </span>
            {item.isVerificationStep && (
              <span className="inline-flex items-center gap-1 rounded-full bg-active px-2 py-0.5 text-[11px] text-fg-muted">
                <ShieldCheck size={10} />
                验证节点
              </span>
            )}
            <span className="font-code text-[11px] text-fg-faint">{item.nodeId}</span>
            {duration && (
              <span className="inline-flex items-center gap-1 text-[11px] tabular-nums text-fg-faint">
                <Clock size={10} />
                {duration}
              </span>
            )}
          </div>
          <h3 className="m-0 mt-1.5 text-[14px] leading-[1.4] font-semibold text-fg">{item.title}</h3>
        </div>
        <button
          type="button"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
          title="关闭任务详情（Esc）"
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </div>

      {/* 详情内容区：去卡片化平铺 */}
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-3">
        {/* 认领 Agent 信息 */}
        <section className="pb-1">
          <div className="flex items-center gap-2">
            <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${item.agentAccent.dotClass}`} />
            <span className="text-[12.5px] font-semibold text-fg">{item.agentName}</span>
            {expert?.domain && (
              <span className="rounded-full bg-subtle px-2 py-0.5 text-[10.5px] text-fg-faint">
                {expert.domain}
              </span>
            )}
            <span className="ml-auto text-[11px] tabular-nums text-fg-faint">进度 {item.progressPct}%</span>
          </div>
          {expert?.description && (
            <p className="m-0 mt-1 text-[11.5px] leading-[1.55] text-fg-muted">{expert.description}</p>
          )}
          <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-active">
            <div
              className={`h-full rounded-full transition-[width] duration-300 ${
                item.status === "failed"
                  ? "bg-red"
                  : item.status === "completed"
                    ? "bg-green"
                    : item.status === "waiting_approval"
                      ? "bg-amber"
                      : "bg-blue"
              }`}
              style={{ width: `${Math.max(item.progressPct, item.status === "pending" ? 0 : 8)}%` }}
            />
          </div>
          {expert && expert.skills.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1">
              {expert.skills.slice(0, 6).map((skill) => (
                <span key={skill} className="rounded-md bg-subtle px-1.5 py-0.5 text-[10.5px] text-fg-muted">
                  {skill}
                </span>
              ))}
            </div>
          )}
        </section>

        {/* 认领任务指令与验收标准：属于任务结论，完整展示，只做 Markdown 排版 */}
        {instruction && (
          <section className="border-t border-line pt-4">
            <div className="mb-1.5 text-[11.5px] font-medium text-fg-faint">认领任务说明</div>
            <div className="text-[12.5px] leading-[1.7] break-words text-fg">
              <Markdown text={instruction} />
            </div>
          </section>
        )}

        {/* 上下游依赖链 */}
        {(item.dependsOn.length > 0 || item.dependents.length > 0) && (
          <section className="space-y-3 border-t border-line pt-4">
            {item.dependsOn.length > 0 && (
              <div>
                <div className="mb-1.5 flex items-center gap-1 text-[11.5px] font-medium text-fg-faint">
                  <ArrowLeft size={11} />
                  <span>前置依赖（{item.dependsOn.length}）</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {item.dependsOn.map((depId) => {
                    const dep = nodeMap[depId];
                    return (
                      <button
                        key={depId}
                        type="button"
                        className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-subtle px-2.5 py-1 text-[11.5px] text-fg hover:bg-hover"
                        onClick={() => onSelectNode(depId)}
                      >
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            dep?.status === "completed"
                              ? "bg-green"
                              : dep?.status === "running"
                                ? "bg-blue"
                                : dep?.status === "failed"
                                  ? "bg-red"
                                  : "bg-fg-faint"
                          }`}
                        />
                        <span className="truncate">{dep?.title ?? depId}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {item.dependents.length > 0 && (
              <div>
                <div className="mb-1.5 flex items-center gap-1 text-[11.5px] font-medium text-fg-faint">
                  <ArrowRight size={11} />
                  <span>下游触发（{item.dependents.length}）</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {item.dependents.map((nextId) => {
                    const nextItem = nodeMap[nextId];
                    return (
                      <button
                        key={nextId}
                        type="button"
                        className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-subtle px-2.5 py-1 text-[11.5px] text-fg hover:bg-hover"
                        onClick={() => onSelectNode(nextId)}
                      >
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            nextItem?.status === "completed"
                              ? "bg-green"
                              : nextItem?.status === "running"
                                ? "bg-blue"
                                : nextItem?.status === "failed"
                                  ? "bg-red"
                                  : "bg-fg-faint"
                          }`}
                        />
                        <span className="truncate">{nextItem?.title ?? nextId}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </section>
        )}

        {/* 待审批提示（当节点处于等待审批且存在待处理审批项时展示） */}
        {item.status === "waiting_approval" && pendingApprovals.length > 0 && onResolve && (
          <section className="rounded-xl bg-amber-bg p-3">
            <div className="mb-1.5 flex items-center gap-1.5 text-[12px] font-semibold text-amber">
              <ShieldAlert size={13} />
              <span>等待人工审批（{pendingApprovals.length}）</span>
            </div>
            <div className="space-y-2">
              {pendingApprovals.map((app) => {
                const busy = approvalBusy?.[app.approvalId];
                return (
                  <div key={app.approvalId} className="rounded-lg bg-surface/80 p-2.5">
                    <div className="text-[12px] leading-[1.5] text-fg">{app.summary}</div>
                    {app.payload.command && (
                      <code className="mt-1 block rounded bg-subtle px-2 py-1 font-code text-[11px] text-fg-muted">
                        $ {app.payload.command}
                      </code>
                    )}
                    <div className="mt-2 flex gap-1.5">
                      <button
                        type="button"
                        disabled={Boolean(busy)}
                        className="inline-flex items-center gap-1 rounded-full bg-accent px-3 py-1 text-[11.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
                        onClick={() => onResolve(app.approvalId, true)}
                      >
                        {busy === "approve" ? <Loader2 size={11} className="animate-spin" /> : <Check size={11} />}
                        允许执行
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(busy)}
                        className="inline-flex items-center gap-1 rounded-full bg-red-bg px-3 py-1 text-[11.5px] font-medium text-red hover:opacity-85 disabled:opacity-50"
                        onClick={() => onResolve(app.approvalId, false)}
                      >
                        {busy === "reject" ? <Loader2 size={11} className="animate-spin" /> : <X size={11} />}
                        拒绝
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* 实时执行步骤：默认收成一行（最新步骤 + 总数），按需展开完整轨迹 */}
        <section className="border-t border-line pt-4">
          {node.phases.length === 0 ? (
            <>
              <div className="mb-2 flex items-center justify-between">
                <span className="flex items-center gap-1 text-[11.5px] font-medium text-fg-faint">
                  <Sparkles size={11} />
                  <span>实时执行步骤</span>
                </span>
              </div>
              <div className="py-1 text-[11.5px] text-fg-faint">
                {item.status === "pending"
                  ? "等待前置依赖完成后开始执行"
                  : item.status === "running"
                    ? "Agent 正在分析上下文并准备工具调用…"
                    : "暂无分步操作记录"}
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                className="group flex w-full min-w-0 items-center justify-between gap-2 text-left"
                onClick={() => setStepsOpen((value) => !value)}
                aria-expanded={stepsOpen}
              >
                <span className="flex items-center gap-1 text-[11.5px] font-medium text-fg-faint transition-colors group-hover:text-fg">
                  <Sparkles size={11} />
                  <span>实时执行步骤</span>
                </span>
                <span className="flex shrink-0 items-center gap-1 text-[11px] text-fg-faint">
                  <span>{node.phases.length} 项</span>
                  {stepsOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
                </span>
              </button>
              {!stepsOpen && (
                <div className="mt-1.5 flex min-w-0 items-center gap-1.5 text-[11.5px] text-fg-muted">
                  {item.status === "running" ? (
                    <Loader2 size={11} className="shrink-0 animate-spin text-blue" />
                  ) : (
                    <Check size={11} className="shrink-0 text-green" />
                  )}
                  <span className="min-w-0 truncate" title={node.phases[node.phases.length - 1]}>
                    {node.phases[node.phases.length - 1]}
                  </span>
                </div>
              )}
              {stepsOpen && (
                <div className="mt-2 space-y-1.5">
                  {node.phases.map((phase, idx) => {
                    const isLatestRunning = item.status === "running" && idx === node.phases.length - 1;
                    return (
                      <div key={`${phase}_${idx}`} className="flex items-start gap-2 text-[12px]">
                        <span className="mt-0.5 shrink-0">
                          {isLatestRunning ? (
                            <Loader2 size={12} className="animate-spin text-blue" />
                          ) : (
                            <Check size={12} className="text-green" />
                          )}
                        </span>
                        <span className={`min-w-0 flex-1 leading-[1.5] break-words ${isLatestRunning ? "font-medium text-fg" : "text-fg-muted"}`}>
                          {phase}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </section>

        {/* 思考过程 */}
        {node.thinking.trim() && (
          <section className="border-t border-line pt-4">
            <div className="mb-1.5 flex items-center gap-1 text-[11.5px] font-medium text-fg-faint">
              <Brain size={11} />
              <span>思考过程</span>
            </div>
            <pre className="m-0 max-h-[160px] overflow-y-auto rounded-lg bg-subtle/60 p-3 font-sans text-[11.5px] leading-[1.6] break-words whitespace-pre-wrap text-fg-muted">
              {node.thinking}
            </pre>
          </section>
        )}

        {/* 执行输出 */}
        <section className="border-t border-line pt-4">
          <div className="mb-1.5 flex items-center gap-1.5">
            <span className="flex items-center gap-1 text-[11.5px] font-medium text-fg-faint">
              <Terminal size={11} />
              <span>执行输出</span>
            </span>
            {cleanResult && node.output && cleanResult !== node.output.trim() && (
              <div className="ml-1 flex rounded-md bg-subtle p-0.5 text-[10.5px]">
                <button
                  type="button"
                  className={`rounded px-1.5 py-0.5 ${outputTab === "raw" ? "bg-surface font-medium text-fg" : "text-fg-faint hover:text-fg"}`}
                  onClick={() => setOutputTab("raw")}
                >
                  日志流
                </button>
                <button
                  type="button"
                  className={`rounded px-1.5 py-0.5 ${outputTab === "result" ? "bg-surface font-medium text-fg" : "text-fg-faint hover:text-fg"}`}
                  onClick={() => setOutputTab("result")}
                >
                  交付摘要
                </button>
              </div>
            )}
            <div className="flex-1" />
            {displayOutput && (
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-fg-muted hover:bg-hover hover:text-fg"
                onClick={() => void handleCopy()}
              >
                {copied ? <Check size={11} className="text-green" /> : <Copy size={11} />}
                <span>{copied ? "已复制" : "复制"}</span>
              </button>
            )}
          </div>
          {displayOutput ? (
            <div className="flex flex-col gap-2">
              {outputAssets.length > 0 && (
                <GeneratedAssetCards assets={outputAssets} projectPath={projectPath} variant="compact" />
              )}
              {outputText.trim() && (
                <pre
                  ref={outRef}
                  className="m-0 max-h-[300px] overflow-y-auto rounded-lg bg-subtle/70 p-3 font-code text-[11.5px] leading-[1.6] break-words whitespace-pre-wrap text-fg"
                >
                  {outputText}
                </pre>
              )}
            </div>
          ) : (
            <div className="py-3 text-[11.5px] text-fg-faint">
              暂无输出内容
            </div>
          )}
        </section>
      </div>

      {/* 底部快捷动作 */}
      {onOpenChanges && (
        <div className="flex items-center justify-end gap-2 px-4 py-3">
          <button
            type="button"
            className="inline-flex items-center gap-1.5 rounded-full bg-subtle px-3.5 py-1.5 text-[12px] font-medium text-fg-muted hover:bg-hover hover:text-fg"
            onClick={onOpenChanges}
          >
            <GitBranch size={12} />
            <span>查看代码变更</span>
          </button>
        </div>
      )}
    </aside>
  );
}
