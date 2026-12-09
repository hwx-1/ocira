"use client";

import { useEffect, useRef, useState } from "react";
import {
  Bot,
  Cpu,
  FolderGit2,
  Loader2,
  LogOut,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Terminal,
  Trash2,
  Wrench
} from "lucide-react";
import type { DagExecutionPlan, ExpertConfig } from "@myagent/protocol-sdk";
import { DagVisualizer, type VisualDagNode } from "@/components/DagVisualizer";
import { DiffViewer } from "@/components/DiffViewer";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

export interface PendingApprovalItem {
  approvalId: string;
  taskId: string;
  riskLevel: "medium" | "high";
  actionType: string;
  summary: string;
  payload: { command?: string; filePath?: string; unifiedDiff?: string };
}

export interface ActiveTaskItem {
  taskId: string;
  /** enqueued = 共享队列积压（未认领）；queued = 已认领等待执行槽位；running = 执行中 */
  status: "enqueued" | "queued" | "running";
  prompt?: string;
  priority?: number;
  claimedBy?: string | null;
  claimMode?: "auto" | "manual";
  parentTaskId?: string | null;
}

interface DaemonConsoleProps {
  daemonConnected: boolean;
  onReconnect: () => void;
  authRequired: boolean;
  onLogout: () => Promise<void>;
  experts: ExpertConfig[];
  onNewExpert: () => void;
  workspacePath: string;
  onWorkspacePathChange: (value: string) => void;
  selectedExpert: string;
  onSelectedExpertChange: (value: string) => void;
  taskPrompt: string;
  onTaskPromptChange: (value: string) => void;
  dispatching: boolean;
  taskError: string | null;
  onDispatch: () => void;
  approvals: PendingApprovalItem[];
  approvalPending: Record<string, "approve" | "reject">;
  approvalError: string | null;
  onApproval: (approvalId: string, approved: boolean) => void;
  dagPlan: DagExecutionPlan | null;
  dagNodes: Record<string, VisualDagNode>;
  logs: string[];
  onClearLogs: () => void;
  activeTasks: ActiveTaskItem[];
  onCancelTask: (taskId: string) => void;
  onClaimTask: (taskId: string) => void;
}

export function DaemonConsole({
  daemonConnected,
  onReconnect,
  authRequired,
  onLogout,
  experts,
  onNewExpert,
  workspacePath,
  onWorkspacePathChange,
  selectedExpert,
  onSelectedExpertChange,
  taskPrompt,
  onTaskPromptChange,
  dispatching,
  taskError,
  onDispatch,
  approvals,
  approvalPending,
  approvalError,
  onApproval,
  dagPlan,
  dagNodes,
  logs,
  onClearLogs,
  activeTasks,
  onCancelTask,
  onClaimTask
}: DaemonConsoleProps) {
  // 终端日志自动吸底（用户上翻时不打断）
  const logRef = useRef<HTMLPreElement>(null);
  const logPinnedRef = useRef(true);

  const [authBusy, setAuthBusy] = useState(false);

  const handleLogout = async () => {
    if (authBusy) return;
    setAuthBusy(true);
    try {
      await onLogout();
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogScroll = () => {
    const el = logRef.current;
    if (!el) return;
    logPinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
  };

  useEffect(() => {
    const el = logRef.current;
    if (el && logPinnedRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [logs]);

  return (
    <div className="max-w-7xl mx-auto px-4 py-6 grid lg:grid-cols-[280px_1fr] gap-4">
      <aside className="space-y-4">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Cpu className="h-4 w-4" />
              云端引擎连接状态
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            <Button size="sm" variant="secondary" onClick={onReconnect} className="w-full gap-1.5">
              <RefreshCw className="h-3.5 w-3.5" />
              重新连接
            </Button>
            <Badge
              variant={!daemonConnected ? "destructive" : authRequired ? "warning" : "success"}
              className="w-full justify-center"
            >
              {!daemonConnected
                ? "云端中继未连接"
                : authRequired
                  ? "已连接 · 需要登录"
                  : "云端账号已登录 · 中继长连接"}
            </Badge>

            {authRequired && (
              <div className="space-y-2 rounded-lg border border-border bg-surface p-2.5">
                <p className="text-caption text-muted-foreground leading-relaxed">
                  使用云端账号登录（邮箱验证码 / GitHub / Google）。请前往「账号与设备」页完成登录，并确认云端引擎已接入。
                </p>
              </div>
            )}

            {daemonConnected && !authRequired && (
              <Button size="sm" variant="ghost" onClick={() => void handleLogout()} disabled={authBusy} className="w-full gap-1.5 text-muted-foreground">
                <LogOut className="h-3.5 w-3.5" />
                退出登录
              </Button>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2 flex flex-row items-center justify-between">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Bot className="h-4 w-4" />
              已加载专家库 ({experts.length})
            </CardTitle>
            <Button size="sm" variant="secondary" onClick={onNewExpert} className="h-7 px-2 gap-1">
              <Plus className="h-3.5 w-3.5" />
              新建
            </Button>
          </CardHeader>
          <CardContent className="space-y-2 text-xs">
            {experts.length === 0 ? (
              <p className="text-muted-foreground leading-relaxed">连接云端引擎后自动同步 experts/*.md 配置</p>
            ) : (
              experts.map((ex) => (
                <div key={ex.id} className="rounded-lg border border-border bg-surface p-2.5">
                  <div className="font-medium text-foreground">{ex.name}</div>
                  <div className="text-caption text-muted-foreground mt-0.5">{ex.description}</div>
                  <div className="text-[10px] font-mono text-muted-foreground mt-1">tier: {ex.modelPreference?.tier ?? "auto"}</div>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </aside>

      <main className="space-y-4">
        {approvals.length > 0 && (
          <Card className="border-amber-200 bg-amber-50/50">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-amber-700 text-base">
                <ShieldAlert className="h-5 w-5" />
                高危操作挂起等待人工审批 ({approvals.length})
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {approvalError && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-caption text-red-700">
                  {approvalError}
                </div>
              )}
              {approvals.map((app) => {
                const pending = approvalPending[app.approvalId];
                return (
                  <div key={app.approvalId} className="rounded-lg border border-amber-200 bg-background p-3">
                    <div className="mb-2 text-sm font-medium text-foreground">
                      [{app.actionType}] {app.summary}
                    </div>
                    {app.payload.command && (
                      <pre className="mb-2 overflow-x-auto rounded-lg bg-[var(--gray-12)] p-2 text-xs text-[var(--gray-4)]">$ {app.payload.command}</pre>
                    )}
                    {app.payload.unifiedDiff && <DiffViewer diffText={app.payload.unifiedDiff} />}
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        variant="success"
                        disabled={Boolean(pending)}
                        onClick={() => onApproval(app.approvalId, true)}
                        className="gap-1.5"
                      >
                        {pending === "approve" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wrench className="h-4 w-4" />}
                        {pending === "approve" ? "提交中..." : "允许执行"}
                      </Button>
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={Boolean(pending)}
                        onClick={() => onApproval(app.approvalId, false)}
                        className="gap-1.5"
                      >
                        {pending === "reject" ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldAlert className="h-4 w-4" />}
                        {pending === "reject" ? "提交中..." : "拒绝"}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm">
              <FolderGit2 className="h-4 w-4" />
              任务派发控制台
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {taskError && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-caption text-red-700">
                {taskError}
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <Input
                value={workspacePath}
                onChange={(e) => onWorkspacePathChange(e.target.value)}
                placeholder="云端项目绝对路径"
                aria-label="云端项目绝对路径"
                className="min-w-[220px] flex-1"
              />
              <select
                value={selectedExpert}
                onChange={(e) => onSelectedExpertChange(e.target.value)}
                aria-label="选择执行专家"
                className="h-9 rounded-lg border border-input bg-background px-3 text-caption font-medium text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              >
                <option value="">自动路由匹配专家</option>
                {experts.map((ex) => (
                  <option key={ex.id} value={ex.id}>
                    {ex.name} ({ex.modelPreference?.tier ?? "auto"})
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-end gap-2">
              <textarea
                value={taskPrompt}
                onChange={(e) => onTaskPromptChange(e.target.value)}
                rows={3}
                placeholder="下发工程任务，例如：检查当前仓库未提交代码的安全风险..."
                aria-label="任务描述"
                className="flex-1 resize-y rounded-lg border border-input bg-background px-3 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring leading-6 min-h-[76px]"
              />
              <Button
                onClick={onDispatch}
                disabled={!daemonConnected || authRequired || !taskPrompt.trim() || dispatching}
                className="gap-1.5 shrink-0"
              >
                {dispatching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                {dispatching ? "下发中..." : "派发任务"}
              </Button>
            </div>
            {!daemonConnected && (
              <p className="text-caption text-amber-700">未连接云端引擎，建立连接后才能派发任务。</p>
            )}
            {daemonConnected && authRequired && (
              <p className="text-caption text-amber-700">
                连接已建立但尚未登录云端账号，请前往「账号与设备」页登录。
              </p>
            )}
          </CardContent>
        </Card>

        {activeTasks.length > 0 && (
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-2 text-sm">
                <Cpu className="h-4 w-4" />
                任务队列（{activeTasks.length}）
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-1.5">
              {activeTasks.map((t) => (
                <div key={t.taskId} className="flex items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5">
                  <Badge variant={t.status === "running" ? "warning" : "secondary"} className="shrink-0">
                    {t.status === "running" ? "运行中" : t.status === "queued" ? "排队中" : t.claimMode === "manual" ? "待认领" : "积压"}
                  </Badge>
                  <div className="min-w-0 flex-1">
                    <code className="block truncate font-mono text-caption">{t.taskId}</code>
                    {t.prompt && <span className="block truncate text-[11px] text-muted-foreground">{t.prompt}</span>}
                  </div>
                  {typeof t.priority === "number" && t.priority > 0 && (
                    <span className="shrink-0 text-[11px] text-muted-foreground">P{t.priority}</span>
                  )}
                  {t.status === "enqueued" && !t.claimedBy && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => onClaimTask(t.taskId)}
                      className="h-6 shrink-0 px-2 text-[11px]"
                    >
                      认领执行
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => onCancelTask(t.taskId)}
                    className="h-6 shrink-0 px-2 text-[11px] text-red-600"
                  >
                    取消任务
                  </Button>
                </div>
              ))}
            </CardContent>
          </Card>
        )}

        <DagVisualizer plan={dagPlan} nodes={dagNodes} experts={experts} />

        <Card>
          <CardHeader className="pb-2 flex flex-row items-center justify-between">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Terminal className="h-4 w-4" />
              实时执行与终端推流
            </CardTitle>
            <Button
              size="sm"
              variant="ghost"
              disabled={logs.length === 0}
              onClick={onClearLogs}
              className="h-7 px-2 gap-1 text-caption text-muted-foreground"
            >
              <Trash2 className="h-3.5 w-3.5" />
              清空
            </Button>
          </CardHeader>
          <CardContent>
            <pre
              ref={logRef}
              onScroll={handleLogScroll}
              className="max-h-[420px] min-h-[280px] overflow-y-auto rounded-lg bg-[var(--gray-12)] p-3 text-xs leading-relaxed text-[var(--gray-5)] whitespace-pre-wrap"
            >
              {logs.length > 0 ? logs.join("") : "等待任务下发，云端专家输出与伪终端日志将在此实时推流..."}
            </pre>
          </CardContent>
        </Card>
      </main>
    </div>
  );
}