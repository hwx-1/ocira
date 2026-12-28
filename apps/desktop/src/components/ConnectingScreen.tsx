import React, { useState } from "react";
import { FileText, Loader2, RefreshCw, WifiOff } from "lucide-react";
import { engineDiagnosticText } from "../lib/engine-diagnostic";
import type { ConnectionDetail } from "../lib/daemon-rpc";

interface ConnectingScreenProps {
  offline: boolean;
  detail: ConnectionDetail;
  onRetry: () => void;
  onLoadLogs: () => Promise<string[]>;
}

/** 本机引擎连接中 / 自动重启中 / 启动失败诊断页 */
export function ConnectingScreen({ offline, detail, onRetry, onLoadLogs }: ConnectingScreenProps) {
  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState<string[]>([]);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [logsFailed, setLogsFailed] = useState(false);

  const toggleLogs = async () => {
    if (logsOpen) {
      setLogsOpen(false);
      return;
    }
    setLogsOpen(true);
    setLoadingLogs(true);
    setLogsFailed(false);
    try {
      setLogs(await onLoadLogs());
    } catch {
      setLogsFailed(true);
    } finally {
      setLoadingLogs(false);
    }
  };

  const diagnosis = engineDiagnosticText(detail.diagnostic ?? (detail.reason?.includes("ENGINE_LOCKED") ? "engine_locked" : undefined));
  const restarting = detail.state === "restarting" && (detail.attempt ?? 0) > 0;

  return (
    <div className="flex h-full flex-col items-center justify-center gap-3.5 bg-surface px-4 py-6 text-center">
      <img src="/icon.png" alt="Ocira" width={48} height={48} className="rounded-[11px]" />

      {offline ? (
        <>
          <div className="flex items-center gap-2 text-sm font-semibold text-red">
            <WifiOff size={16} />
            <span>{diagnosis?.title ?? "本机 Agent 引擎启动失败"}</span>
          </div>
          <p className="m-0 max-w-[380px] text-xs leading-[1.7] text-fg-muted">
            {diagnosis?.next ?? detail.reason ?? "本机引擎未就绪。请先查看引擎日志，再重试连接。"}
            {detail.exitCode !== undefined && <span className="block">退出码：{detail.exitCode}</span>}
          </p>

          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              className="oc-button oc-button--primary px-3.5 py-1.5 text-[12.5px]"
              onClick={onRetry}
            >
              <RefreshCw size={14} />
              <span>重试连接</span>
            </button>
            <button
              type="button"
              className="oc-button px-3.5 py-1.5 text-[12.5px]"
              aria-expanded={logsOpen}
              onClick={() => void toggleLogs()}
            >
              <FileText size={14} />
              <span>{logsOpen ? "收起引擎日志" : "查看引擎日志"}</span>
            </button>
          </div>

          {logsOpen ? (
            <div className="mt-1 max-h-[220px] w-full max-w-[540px] overflow-auto rounded-lg bg-subtle p-3 text-left font-mono text-[11px] leading-[1.6] text-fg-muted">
              {loadingLogs ? (
                <span>正在读取日志...</span>
              ) : logsFailed ? (
                <span>未能读取引擎日志，请重试。</span>
              ) : logs.length === 0 ? (
                <span>暂无引擎输出日志</span>
              ) : (
                logs.map((line, i) => (
                  <div key={i} className="whitespace-pre-wrap break-all">
                    {line}
                  </div>
                ))
              )}
            </div>
          ) : null}
        </>
      ) : (
        <>
          <div role="status" className="flex items-center gap-2 text-sm text-fg">
            <Loader2 size={16} className="animate-spin text-fg-muted" />
            <span>
              {detail.memoryMigration ? "正在升级本地记忆索引" : restarting
                ? `本机引擎异常退出，正在自动重启（第 ${detail.attempt}/${detail.maxAttempts ?? 5} 次）...`
                : "正在启动本机 Agent 引擎..."}
            </span>
          </div>
          <p className="m-0 max-w-[340px] text-xs text-fg-faint">
            {detail.memoryMigration
              ? "记录较多时需要一些时间。请保持应用打开，升级完成后会自动继续。"
              : restarting && detail.reason
              ? detail.reason
              : "正在等待引擎就绪握手，通常只需几秒钟"}
          </p>
        </>
      )}
    </div>
  );
}
