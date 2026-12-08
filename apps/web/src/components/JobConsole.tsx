"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, CircleStop, Loader2, RefreshCw, ScrollText, Terminal } from "lucide-react";
import type { BackgroundJobInfo, JobOutputResult } from "@myagent/protocol-sdk";
import { rpcErrorMessage } from "@/lib/workspace-tabs";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

interface JobConsoleProps {
  connected: boolean;
  /** job.started / job.finished 事件到达时递增，驱动列表刷新 */
  refreshTick: number;
  onListJobs: () => Promise<BackgroundJobInfo[]>;
  onJobOutput: (jobId: string, offset: number) => Promise<JobOutputResult>;
  onKillJob: (jobId: string) => Promise<{ status?: string; message?: string; error?: string }>;
}

const STATUS_META: Record<BackgroundJobInfo["status"], { label: string; variant: "success" | "destructive" | "warning" | "secondary" | "outline" }> = {
  running: { label: "运行中", variant: "warning" },
  terminating: { label: "终止中", variant: "warning" },
  completed: { label: "已完成", variant: "success" },
  failed: { label: "失败", variant: "destructive" },
  killed: { label: "已终止", variant: "secondary" },
  exited: { label: "已退出", variant: "outline" },
  interrupted: { label: "已中断", variant: "outline" }
};

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatDuration(job: BackgroundJobInfo): string {
  const end = job.status === "running" ? Date.now() : job.updatedAt;
  const sec = Math.max(0, Math.round((end - job.createdAt) / 1000));
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${sec % 60}s`;
}

export function JobConsole({ connected, refreshTick, onListJobs, onJobOutput, onKillJob }: JobConsoleProps) {
  const [jobs, setJobs] = useState<BackgroundJobInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [log, setLog] = useState("");
  const [logError, setLogError] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const [killConfirmId, setKillConfirmId] = useState<string | null>(null);
  const [killing, setKilling] = useState(false);

  const offsetRef = useRef(0);
  const logRef = useRef<HTMLPreElement>(null);
  const logPinnedRef = useRef(true);
  const fetchingRef = useRef(false);

  const selectedJob = jobs.find((j) => j.id === selectedId) ?? null;

  const refreshList = useCallback(async () => {
    if (!connected) return;
    setLoading(true);
    setListError(null);
    try {
      const list = await onListJobs();
      setJobs(list || []);
    } catch (err) {
      setListError(rpcErrorMessage(err, "获取后台任务列表失败"));
    } finally {
      setLoading(false);
    }
  }, [connected, onListJobs]);

  useEffect(() => {
    void refreshList();
  }, [refreshList, refreshTick]);

  // 增量拉取选中 job 的日志（运行中且开启跟随则每 2s 轮询）
  const fetchLog = useCallback(async () => {
    if (!selectedId || !connected || fetchingRef.current) return;
    fetchingRef.current = true;
    try {
      const res = await onJobOutput(selectedId, offsetRef.current);
      if (res.error) {
        setLogError(res.error);
        return;
      }
      setLogError(null);
      if (res.content) {
        offsetRef.current = res.nextOffset ?? offsetRef.current;
        setLog((prev) => (prev + res.content).slice(-200_000));
      } else if ((res.nextOffset ?? 0) < offsetRef.current) {
        offsetRef.current = res.nextOffset ?? 0;
      }
    } catch (err) {
      setLogError(rpcErrorMessage(err, "读取日志失败"));
    } finally {
      fetchingRef.current = false;
    }
  }, [selectedId, connected, onJobOutput]);

  useEffect(() => {
    if (!selectedId) return;
    void fetchLog();
    if (!follow) return;
    const timer = setInterval(() => void fetchLog(), 2000);
    return () => clearInterval(timer);
  }, [selectedId, follow, fetchLog, refreshTick]);

  // 日志吸底（用户上翻时不打断）
  useEffect(() => {
    if (logPinnedRef.current && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [log]);

  const selectJob = (jobId: string) => {
    setSelectedId(jobId);
    setLog("");
    setLogError(null);
    offsetRef.current = 0;
    logPinnedRef.current = true;
  };

  const handleKill = async (jobId: string) => {
    if (killing) return;
    if (killConfirmId !== jobId) {
      setKillConfirmId(jobId);
      setTimeout(() => setKillConfirmId((cur) => (cur === jobId ? null : cur)), 4000);
      return;
    }
    setKilling(true);
    setKillConfirmId(null);
    try {
      await onKillJob(jobId);
      await refreshList();
    } catch (err) {
      setListError(rpcErrorMessage(err, "终止任务失败"));
    } finally {
      setKilling(false);
    }
  };

  return (
    <div className="max-w-7xl mx-auto px-4 py-6 space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-primary" />
          <h2 className="text-base font-semibold tracking-tight">后台任务（长命令 Job）</h2>
          <span className="text-caption text-muted-foreground">
            构建 / 测试 / 安装等长命令在桌面端后台持续运行，关掉页面也不中断
          </span>
        </div>
        <Button size="sm" variant="outline" onClick={() => void refreshList()} disabled={!connected || loading} className="h-8 gap-1.5 text-caption">
          {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          刷新
        </Button>
      </div>

      {!connected && (
        <Card>
          <CardContent className="p-5 text-sm text-muted-foreground">
            桌面端 Daemon 未连接或未登录。请先在「桌面控制与审批」页完成连接，后台任务数据由桌面端提供。
          </CardContent>
        </Card>
      )}

      {listError && (
        <Card className="border-red-200">
          <CardContent className="p-4 text-sm text-red-700">{listError}</CardContent>
        </Card>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(320px,2fr)_3fr]">
        {/* 左：job 列表 */}
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-sm">任务列表（{jobs.length}）</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 max-h-[560px] overflow-y-auto">
            {connected && jobs.length === 0 && !loading && (
              <p className="text-sm text-muted-foreground py-6 text-center">
                暂无后台任务。派发编程任务后，专家执行长命令时会自动出现在这里。
              </p>
            )}
            {jobs.map((job) => {
              const meta = STATUS_META[job.status] ?? STATUS_META.exited;
              const active = job.id === selectedId;
              return (
                <div
                  key={job.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => selectJob(job.id)}
                  onKeyDown={(e) => e.key === "Enter" && selectJob(job.id)}
                  className={`w-full rounded-lg border p-3 text-left transition-colors cursor-pointer ${
                    active ? "border-primary bg-primary/5" : "border-border hover:bg-muted/50"
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <Badge variant={meta.variant} className="shrink-0">
                      {job.status === "running" && <span className="mr-1 inline-block h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse" />}
                      {meta.label}
                    </Badge>
                    <code className="text-caption font-mono truncate flex-1" title={job.command}>{job.command}</code>
                    {job.status === "running" && (
                      <Button
                        size="sm"
                        variant={killConfirmId === job.id ? "destructive" : "outline"}
                        disabled={killing}
                        onClick={(e) => { e.stopPropagation(); void handleKill(job.id); }}
                        className="h-6 shrink-0 gap-1 px-2 text-[11px]"
                      >
                        <CircleStop className="h-3 w-3" />
                        {killConfirmId === job.id ? "确认终止?" : "终止"}
                      </Button>
                    )}
                  </div>
                  <div className="mt-1.5 flex items-center gap-3 text-[11px] text-muted-foreground">
                    <span className="font-mono">{job.id}</span>
                    <span>{formatTime(job.createdAt)}</span>
                    <span>耗时 {formatDuration(job)}</span>
                    {job.exitCode !== null && <span>exit {job.exitCode}</span>}
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>

        {/* 右：日志查看 */}
        <Card>
          <CardHeader className="pb-3 flex-row items-center justify-between space-y-0">
            <CardTitle className="text-sm flex items-center gap-2">
              <ScrollText className="h-4 w-4" />
              输出日志
              {selectedJob && <span className="font-mono text-caption text-muted-foreground">{selectedJob.id}</span>}
            </CardTitle>
            {selectedJob && (
              <Button
                size="sm"
                variant={follow ? "secondary" : "outline"}
                onClick={() => setFollow((v) => !v)}
                className="h-7 gap-1 text-caption"
              >
                <Terminal className="h-3 w-3" />
                {follow ? "跟随中 (2s)" : "已暂停跟随"}
              </Button>
            )}
          </CardHeader>
          <CardContent>
            {!selectedJob ? (
              <p className="text-sm text-muted-foreground py-10 text-center">选择左侧任务查看实时输出</p>
            ) : (
              <>
                {logError && <p className="mb-2 text-caption text-red-600">{logError}</p>}
                <pre
                  ref={logRef}
                  onScroll={() => {
                    const el = logRef.current;
                    if (el) logPinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
                  }}
                  className="h-[460px] overflow-y-auto rounded-lg bg-zinc-950 p-3 font-mono text-[12px] leading-relaxed text-zinc-200 whitespace-pre-wrap break-all"
                >
                  {log || "(暂无输出)"}
                </pre>
                <div className="mt-2 flex items-center gap-3 text-[11px] text-muted-foreground">
                  <span>工作区: {selectedJob.workspacePath}</span>
                  {selectedJob.pid && <span>pid {selectedJob.pid}</span>}
                  <span>日志: {selectedJob.logPath}</span>
                </div>
              </>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}