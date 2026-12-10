import React, { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { daemonRpc } from "../../lib/daemon-rpc";

/** 跟随明暗主题：xterm 主题取自现有 CSS 变量 */
function readTheme() {
  const style = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  return {
    background: token("--bg-main", "#ffffff"),
    foreground: token("--text-primary", "#0d0d0d"),
    cursor: token("--text-primary", "#0d0d0d"),
    selectionBackground: token("--bg-active", "#e8e8e8")
  };
}

interface TerminalPaneProps {
  paneId: string;
  cwd?: string;
  /** 标签页是否可见：隐藏时不做 fit，避免按 0 尺寸重排 */
  visible: boolean;
}

/** 一个 pane = 一个真 PTY 会话：输出走 daemon 事件流，输入与尺寸走 RPC */
export function TerminalPane({ paneId, cwd, visible }: TerminalPaneProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const terminalIdRef = useRef<string | null>(null);
  const [status, setStatus] = useState<"connecting" | "open" | "closed" | "error">("connecting");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12.5,
      lineHeight: 1.25,
      fontFamily: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace',
      theme: readTheme(),
      scrollback: 5000
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    fitRef.current = fit;
    termRef.current = term;

    let disposed = false;
    const off = daemonRpc.onEvent((event) => {
      const id = terminalIdRef.current;
      if (!id || event.terminalId !== id) return;
      if (event.type === "terminal.output") {
        term.write(String(event.data ?? ""));
      } else if (event.type === "terminal.exit") {
        setStatus("closed");
        term.writeln("\r\n\x1b[90m[进程已退出]\x1b[0m");
      }
    });

    const input = term.onData((data) => {
      const id = terminalIdRef.current;
      if (id) void daemonRpc.request("terminal.input", { terminalId: id, data });
    });

    const start = async () => {
      if (daemonRpc.getState() !== "open") {
        setStatus("error");
        setError("本机引擎未连接");
        return;
      }
      try {
        fit.fit();
        const info = await daemonRpc.request<{ terminalId: string }>("terminal.create", {
          cwd,
          cols: term.cols,
          rows: term.rows
        });
        if (disposed) {
          void daemonRpc.request("terminal.close", { terminalId: info.terminalId });
          return;
        }
        terminalIdRef.current = info.terminalId;
        setStatus("open");
        term.focus();
      } catch (err) {
        setStatus("error");
        setError(err instanceof Error ? err.message : String(err));
      }
    };
    void start();

    const observer = new ResizeObserver(() => {
      if (!host.offsetWidth || !host.offsetHeight) return;
      try {
        fit.fit();
      } catch {
        /* 容器尺寸异常时跳过 */
      }
      const id = terminalIdRef.current;
      if (id) void daemonRpc.request("terminal.resize", { terminalId: id, cols: term.cols, rows: term.rows });
    });
    observer.observe(host);

    return () => {
      disposed = true;
      observer.disconnect();
      input.dispose();
      off();
      const id = terminalIdRef.current;
      terminalIdRef.current = null;
      if (id) void daemonRpc.request("terminal.close", { terminalId: id });
      term.dispose();
    };
  }, [paneId, cwd]);

  // 标签切回来时补一次 fit（隐藏期间尺寸变化不会触发 ResizeObserver 的有效布局）
  useEffect(() => {
    if (!visible) return;
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit) return;
    try {
      fit.fit();
    } catch {
      /* noop */
    }
    const id = terminalIdRef.current;
    if (id) void daemonRpc.request("terminal.resize", { terminalId: id, cols: term.cols, rows: term.rows });
  }, [visible]);

  return (
    <div className="relative h-full w-full overflow-hidden bg-surface">
      <div ref={hostRef} className="h-full w-full" />
      {status !== "open" && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-fg-muted">
          {status === "connecting" ? "正在启动终端…" : status === "closed" ? "终端已退出" : (error ?? "终端不可用")}
        </div>
      )}
    </div>
  );
}
