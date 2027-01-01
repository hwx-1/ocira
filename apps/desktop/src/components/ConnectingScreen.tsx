import React, { useRef, useState } from "react";
import { FileText, Loader2, RefreshCw, WifiOff } from "lucide-react";
import { engineDiagnosticText } from "../lib/engine-diagnostic";
import type { ConnectionDetail } from "../lib/daemon-rpc";

interface ConnectingScreenProps {
  offline: boolean;
  detail: ConnectionDetail;
  onRetry: () => void;
  onLoadLogs: () => Promise<string[]>;
}

// Unmount the snapshot when we leave the failure screen, even while a read is pending.
function FailureActions({ onRetry, onLoadLogs }: Pick<ConnectingScreenProps, "onRetry" | "onLoadLogs">) {
  const [logs, setLogs] = useState<string[] | "loading" | "failed" | null>(null);
  const readId = useRef(0);

  const toggleLogs = async () => {
    const id = ++readId.current;
    if (logs !== null) {
      setLogs(null);
      return;
    }
    setLogs("loading");
    try {
      const snapshot = await onLoadLogs();
      if (id === readId.current) setLogs(snapshot);
    } catch {
      if (id === readId.current) setLogs("failed");
    }
  };

  return (
    <>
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
          aria-expanded={logs !== null}
          onClick={() => void toggleLogs()}
        >
          <FileText size={14} />
          <span>{logs !== null ? "收起引擎日志" : "查看引擎日志"}</span>
        </button>
      </div>

      {logs !== null && (
        <div className="mt-1 max-h-[220px] w-full max-w-[540px] overflow-auto rounded-lg bg-subtle p-3 text-left font-mono text-[11px] leading-[1.6] text-fg-muted">
          {logs === "loading" ? (
            <span>正在读取日志...</span>
          ) : logs === "failed" ? (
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
      )}
    </>
  );
}

function startupMessage(detail: ConnectionDetail) {
  if (detail.workspaceRecovery) {
    return { title: "正在恢复任务工作区", hint: "请保持应用打开，工作区恢复完成后会自动继续。" };
  }
  if (detail.memoryMigration) {
    return { title: "正在升级本地记忆索引", hint: "记录较多时需要一些时间。请保持应用打开，升级完成后会自动继续。" };
  }
  const restarting = detail.state === "restarting" && (detail.attempt ?? 0) > 0;
  return {
    title: restarting
      ? `本机引擎异常退出，正在自动重启（第 ${detail.attempt}/${detail.maxAttempts ?? 5} 次）...`
      : "正在启动本机 Agent 引擎...",
    hint: restarting && detail.reason ? detail.reason : "正在等待引擎就绪握手，通常只需几秒钟"
  };
}

/** 本机引擎连接中 / 自动重启中 / 启动失败诊断页 */
export function ConnectingScreen({ offline, detail, onRetry, onLoadLogs }: ConnectingScreenProps) {
  const diagnosis = engineDiagnosticText(detail.diagnostic ?? (detail.reason?.includes("ENGINE_LOCKED") ? "engine_locked" : undefined));
  const startup = startupMessage(detail);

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
          <FailureActions onRetry={onRetry} onLoadLogs={onLoadLogs} />
        </>
      ) : (
        <>
          <div role="status" className="flex items-center gap-2 text-sm text-fg">
            <Loader2 size={16} className="animate-spin text-fg-muted" />
            <span>{startup.title}</span>
          </div>
          <p className="m-0 max-w-[340px] text-xs text-fg-faint">{startup.hint}</p>
        </>
      )}
    </div>
  );
}
