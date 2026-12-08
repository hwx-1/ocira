"use client";

import { useMemo } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  CheckCircle2,
  Clock,
  GitFork,
  Loader2,
  ShieldCheck,
  Sparkles,
  Wrench,
  XCircle
} from "lucide-react";
import type { DagExecutionPlan, DagNodeStatus, ExpertConfig } from "@myagent/protocol-sdk";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export interface VisualDagNode {
  id: string;
  title: string;
  expertId: string;
  dependsOn: string[];
  isVerificationStep?: boolean;
  status: DagNodeStatus;
  lastChunk?: string;
}

interface DagVisualizerProps {
  plan: DagExecutionPlan | null;
  nodes: Record<string, VisualDagNode>;
  experts: ExpertConfig[];
}

export function DagVisualizer({ plan, nodes, experts }: DagVisualizerProps) {
  const expertMap = useMemo(() => {
    const map = new Map<string, ExpertConfig>();
    experts.forEach((e) => map.set(e.id, e));
    return map;
  }, [experts]);

  // 按拓扑层级 (Stage 0, Stage 1, Stage 2...) 自动分组，实现并行节点同列展示
  const stages = useMemo(() => {
    const nodeList = Object.values(nodes);
    if (nodeList.length === 0) return [];

    const levelMap = new Map<string, number>();

    const getLevel = (nodeId: string, visited = new Set<string>()): number => {
      if (levelMap.has(nodeId)) return levelMap.get(nodeId)!;
      if (visited.has(nodeId)) return 0;
      visited.add(nodeId);

      const node = nodes[nodeId];
      if (!node || !node.dependsOn || node.dependsOn.length === 0) {
        levelMap.set(nodeId, 0);
        return 0;
      }

      const maxParentLevel = Math.max(
        ...node.dependsOn.map((depId) => (nodes[depId] ? getLevel(depId, visited) : -1))
      );
      const level = maxParentLevel + 1;
      levelMap.set(nodeId, level);
      return level;
    };

    nodeList.forEach((n) => getLevel(n.id));

    const grouped: VisualDagNode[][] = [];
    nodeList.forEach((n) => {
      const lvl = levelMap.get(n.id) ?? 0;
      if (!grouped[lvl]) grouped[lvl] = [];
      grouped[lvl].push(n);
    });

    return grouped.filter(Boolean);
  }, [nodes]);

  const stats = useMemo(() => {
    const list = Object.values(nodes);
    const total = list.length;
    const completed = list.filter((n) => n.status === "completed").length;
    const failed = list.filter((n) => n.status === "failed").length;
    const running = list.filter((n) => n.status === "running").length;
    const percent = total === 0 ? 0 : Math.round((completed / total) * 100);
    return { total, completed, failed, running, percent };
  }, [nodes]);

  if (!plan && Object.keys(nodes).length === 0) {
    return null;
  }

  return (
    <Card className="border-border overflow-hidden">
      <CardHeader className="pb-3 border-b border-border bg-surface">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="space-y-1">
            <CardTitle className="text-sm font-semibold flex items-center gap-2">
              <GitFork className="h-4 w-4 text-primary" />
              <span>多专家协同 DAG 编排拓扑</span>
              <Badge variant="outline" className="text-[11px] font-mono">
                {stats.completed}/{stats.total} 节点完成
              </Badge>
            </CardTitle>
            {plan?.goalSummary && (
              <p className="text-xs text-muted-foreground flex items-center gap-1.5">
                <Sparkles className="h-3.5 w-3.5 text-primary shrink-0" />
                <span>{plan.goalSummary}</span>
              </p>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {stats.running > 0 && (
              <Badge variant="default" className="gap-1 text-[11px]">
                <Loader2 className="h-3 w-3 animate-spin" />
                <span>{stats.running} 专家并行中</span>
              </Badge>
            )}
            {stats.failed > 0 && (
              <Badge variant="destructive" className="gap-1 text-[11px]">
                <AlertTriangle className="h-3 w-3" />
                <span>{stats.failed} 异常/触发自愈</span>
              </Badge>
            )}
            <span className="text-xs font-mono font-semibold text-primary">{stats.percent}%</span>
          </div>
        </div>

        {/* 全局并行进度条 */}
        <div className="w-full h-1.5 bg-secondary rounded-full overflow-hidden mt-3">
          <div
            className="h-full bg-primary transition-all duration-500 ease-out"
            style={{ width: `${stats.percent}%` }}
          />
        </div>
      </CardHeader>

      <CardContent className="p-4 overflow-x-auto">
        <div className="flex items-stretch gap-4 min-w-max">
          {stages.map((stageNodes, stageIdx) => (
            <div key={stageIdx} className="flex items-center gap-4">
              {/* 单个拓扑层级列 (同列内所有节点为并行执行) */}
              <div className="flex flex-col gap-3 w-72">
                <div className="flex items-center justify-between text-[11px] font-mono text-muted-foreground px-1">
                  <span>STAGE {stageIdx + 1}</span>
                  <span>{stageNodes.length > 1 ? `⚡ ${stageNodes.length} 路并行` : "单步执行"}</span>
                </div>

                {stageNodes.map((node) => {
                  const expert = expertMap.get(node.expertId);
                  const isAutoFix = node.id.startsWith("fix_") || node.id.startsWith("reverify_");

                  return (
                    <div
                      key={node.id}
                      className={`rounded-lg border p-3 transition-all flex flex-col gap-2 ${getNodeCardStyle(node.status)}`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          {renderStatusIcon(node.status)}
                          <span className="text-xs font-semibold truncate" title={node.title}>
                            {node.title}
                          </span>
                        </div>
                        <span className="text-[10px] font-mono text-muted-foreground shrink-0">{node.id}</span>
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap">
                        <Badge variant="secondary" className="text-[10px] px-1.5 py-0 gap-1">
                          <Bot className="h-3 w-3 text-primary" />
                          <span>{expert?.name || node.expertId}</span>
                        </Badge>

                        {node.isVerificationStep && (
                          <Badge variant="outline" className="text-[10px] px-1.5 py-0 gap-1 border-emerald-200 text-emerald-700">
                            <ShieldCheck className="h-3 w-3" />
                            <span>验证门禁</span>
                          </Badge>
                        )}

                        {isAutoFix && (
                          <Badge variant="warning" className="text-[10px] px-1.5 py-0 gap-1">
                            <Wrench className="h-3 w-3" />
                            <span>自愈闭环</span>
                          </Badge>
                        )}
                      </div>

                      {node.dependsOn.length > 0 && (
                        <div className="text-[10px] font-mono text-muted-foreground">
                          前置依赖: [{node.dependsOn.join(", ")}]
                        </div>
                      )}

                      {node.lastChunk && (
                        <div className="text-[11px] font-mono text-muted-foreground bg-muted rounded p-1.5 line-clamp-2 break-all">
                          {node.lastChunk.trim()}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {stageIdx < stages.length - 1 && (
                <div className="flex items-center justify-center text-muted-foreground/50">
                  <ArrowRight className="h-5 w-5" />
                </div>
              )}
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

function getNodeCardStyle(status: DagNodeStatus): string {
  switch (status) {
    case "running":
      return "border-[var(--gray-8)] bg-surface shadow-popover";
    case "waiting_approval":
      return "border-amber-300 bg-amber-50";
    case "completed":
      return "border-emerald-200 bg-emerald-50/60";
    case "failed":
      return "border-red-200 bg-red-50";
    default:
      return "border-border bg-background opacity-80";
  }
}

function renderStatusIcon(status: DagNodeStatus) {
  switch (status) {
    case "running":
      return <Loader2 className="h-3.5 w-3.5 text-foreground animate-spin shrink-0" />;
    case "waiting_approval":
      return <AlertTriangle className="h-3.5 w-3.5 text-amber-600 shrink-0" />;
    case "completed":
      return <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 shrink-0" />;
    case "failed":
      return <XCircle className="h-3.5 w-3.5 text-red-600 shrink-0" />;
    default:
      return <Clock className="h-3.5 w-3.5 text-muted-foreground shrink-0" />;
  }
}
