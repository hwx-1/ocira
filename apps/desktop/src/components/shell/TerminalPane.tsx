import React, { useEffect, useRef, useState } from "react";
import { Eraser, RotateCcw } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { daemonRpc, type ConnectionState } from "../../lib/daemon-rpc";
import { codeTypography, loadPrefs } from "../../lib/prefs";
import { useShell } from "../../store/shell";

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

interface TerminalInfo {
  terminalId: string;
  cwd: string;
  shell: string;
  pid: number;
  cols: number;
  rows: number;
}

interface AttachResult {
  terminalId: string;
  info: TerminalInfo;
  snapshot: string;
  snapshotOffset?: number;
  totalChars?: number;
}

interface OutputChunk {
  data: string;
  offset?: number;
}

type TerminalStatus = "connecting" | "open" | "closed" | "error" | "reconnecting";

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
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const [status, setStatus] = useState<TerminalStatus>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<TerminalInfo | null>(null);
  const [sessionVersion, setSessionVersion] = useState(0);
  const [daemonState, setDaemonState] = useState<ConnectionState>(() => daemonRpc.getState());
  const visibleRef = useRef(visible);
  // 右侧 Dock 是独立容器，不参与中央分屏的 focusedPaneId；中央 pane 则只在聚焦时抢键盘。
  const dockPane = paneId === "right-dock-terminal";
  const focused = useShell((state) => state.focusedPaneId === paneId);
  const active = dockPane || focused;
  const activeRef = useRef(active);
  visibleRef.current = visible;
  activeRef.current = active;

  useEffect(() => daemonRpc.onState(setDaemonState), []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      cursorBlink: true,
      ...codeTypography(loadPrefs(), 12.5),
      lineHeight: 1.25,
      theme: readTheme(),
      scrollback: 8000,
      allowProposedApi: true
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    fitRef.current = fit;
    termRef.current = term;

    let disposed = false;
    let restoring = false;
    let ready = false;
    let expectedOffset = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let queue: OutputChunk[] = [];
    let previousConn = daemonRpc.getState();

    const fitNow = () => {
      if (!host.offsetWidth || !host.offsetHeight) return;
      try {
        fit.fit();
      } catch {
        return;
      }
      const id = terminalIdRef.current;
      if (id) {
        void daemonRpc
          .request("terminal.resize", { terminalId: id, cols: term.cols, rows: term.rows })
          .catch(() => undefined);
      }
    };

    const markClosed = (message = "进程已退出") => {
      if (disposed) return;
      const id = terminalIdRef.current;
      terminalIdRef.current = null;
      ready = false;
      setStatus("closed");
      setError(null);
      if (id) term.writeln(`\r\n\x1b[90m[${message}]\x1b[0m`);
    };

    const writeChunk = (chunk: OutputChunk) => {
      if (disposed) return;
      const data = String(chunk.data ?? "");
      if (!data) return;
      if (typeof chunk.offset !== "number" || !Number.isFinite(chunk.offset)) {
        term.write(data);
        expectedOffset += data.length;
        return;
      }
      const offset = Math.max(0, Math.round(chunk.offset));
      const end = offset + data.length;
      if (end <= expectedOffset) return;
      if (offset > expectedOffset) {
        // 事件流出现缺口（例如 WebSocket 断线期间）：暂停实时写入，重新拉快照后按 offset 续传。
        queue = [chunk];
        ready = false;
        void restoreSession();
        return;
      }
      const visibleData = offset < expectedOffset ? data.slice(expectedOffset - offset) : data;
      expectedOffset = end;
      term.write(visibleData);
    };

    const flushQueue = () => {
      const pending = queue;
      queue = [];
      for (const chunk of pending) {
        if (!ready) break;
        writeChunk(chunk);
      }
    };

    async function restoreSession() {
      const id = terminalIdRef.current;
      if (!id || disposed || restoring) return;
      restoring = true;
      ready = false;
      setStatus((current) => (current === "open" ? "reconnecting" : "connecting"));
      try {
        const result = await daemonRpc.request<AttachResult>("terminal.attach", { terminalId: id });
        if (disposed || terminalIdRef.current !== id) return;
        const snapshot = String(result.snapshot ?? "");
        const snapshotOffset = Math.max(0, Number(result.snapshotOffset ?? 0));
        const totalChars = Math.max(snapshotOffset + snapshot.length, Number(result.totalChars ?? 0));
        term.reset();
        term.write(snapshot);
        expectedOffset = totalChars;
        setInfo(result.info);
        setStatus("open");
        setError(null);
        ready = true;
        restoring = false;
        flushQueue();
        if (visibleRef.current && activeRef.current) term.focus();
      } catch (err) {
        restoring = false;
        if (disposed || terminalIdRef.current !== id) return;
        const message = err instanceof Error ? err.message : String(err);
        if (/终端不存在|not found|unknown terminal/i.test(message)) {
          markClosed("终端会话已结束，请新建终端");
          return;
        }
        // 引擎重启 / IPC 暂时不可用：保留 pane，退避重试，而不是把终端判死刑。
        setStatus("reconnecting");
        setError(`暂时无法恢复终端：${message}`);
        if (!retryTimer) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            void restoreSession();
          }, 2000);
        }
      }
    }

    const offEvent = daemonRpc.onEvent((event) => {
      const id = terminalIdRef.current;
      if (!id || event.terminalId !== id) return;
      if (event.type === "terminal.output") {
        const chunk = { data: String(event.data ?? ""), offset: event.offset as number | undefined };
        if (!ready) queue.push(chunk);
        else writeChunk(chunk);
      } else if (event.type === "terminal.exit") {
        markClosed(event.closedByClient ? "终端已关闭" : "进程已退出");
      }
    });

    const input = term.onData((data) => {
      const id = terminalIdRef.current;
      if (!id || !ready) return;
      void daemonRpc.request("terminal.input", { terminalId: id, data }).catch((err) => {
        if (disposed) return;
        const message = err instanceof Error ? err.message : String(err);
        if (/终端不存在|not found/i.test(message)) markClosed("终端会话已结束，请新建终端");
        else setError(message);
      });
    });

    // macOS：有选区时 ⌘C 复制，否则把 ⌘C 留给 PTY 发送 SIGINT。
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "c" && term.hasSelection()) {
        try {
          void navigator.clipboard.writeText(term.getSelection());
        } catch {
          /* 剪贴板权限不可用时不阻断终端 */
        }
        event.preventDefault();
        event.stopPropagation();
        return false;
      }
      return true;
    };
    term.attachCustomKeyEventHandler(onKey);

    async function createSession() {
      if (disposed) return;
      if (daemonRpc.getState() !== "open") {
        setStatus("reconnecting");
        setError(null);
        return;
      }
      setStatus("connecting");
      setError(null);
      try {
        fitNow();
        const created = await daemonRpc.request<TerminalInfo>("terminal.create", {
          cwd: cwdRef.current || undefined,
          cols: term.cols,
          rows: term.rows
        });
        if (disposed) {
          void daemonRpc.request("terminal.close", { terminalId: created.terminalId }).catch(() => undefined);
          return;
        }
        terminalIdRef.current = created.terminalId;
        setInfo(created);
        await restoreSession();
      } catch (err) {
        if (disposed) return;
        setStatus("error");
        setError(err instanceof Error ? err.message : String(err));
      }
    }

    const offState = daemonRpc.onState((next) => {
      if (next === "open") {
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
      }
      if (next === "open" && previousConn !== "open") {
        if (terminalIdRef.current) void restoreSession();
        else void createSession();
      } else if (next === "closed" && terminalIdRef.current) {
        setStatus("reconnecting");
      }
      previousConn = next;
    });

    if (daemonRpc.getState() === "open") void createSession();
    else setStatus("reconnecting");

    const observer = new ResizeObserver(() => fitNow());
    observer.observe(host);
    const themeObserver = new MutationObserver(() => {
      term.options.theme = readTheme();
      const { fontFamily, fontSize } = codeTypography(loadPrefs(), 12.5);
      if (term.options.fontFamily !== fontFamily || term.options.fontSize !== fontSize) {
        term.options = { fontFamily, fontSize };
        fitNow();
      }
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style"] });

    return () => {
      disposed = true;
      observer.disconnect();
      themeObserver.disconnect();
      input.dispose();
      offEvent();
      offState();
      if (retryTimer) clearTimeout(retryTimer);
      const id = terminalIdRef.current;
      terminalIdRef.current = null;
      if (id) void daemonRpc.request("terminal.close", { terminalId: id }).catch(() => undefined);
      term.dispose();
      fitRef.current = null;
      termRef.current = null;
    };
    // cwd 只在创建 / 重启时读取；外部默认目录变化不应杀掉正在运行的 shell。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId, sessionVersion]);

  // 标签切回来时补一次 fit（隐藏期间尺寸变化不会触发 ResizeObserver 的有效布局）
  useEffect(() => {
    if (!visible || !active) return;
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit || !hostRef.current?.offsetWidth) return;
    try {
      fit.fit();
    } catch {
      /* noop */
    }
    const id = terminalIdRef.current;
    if (id) {
      void daemonRpc
        .request("terminal.resize", { terminalId: id, cols: term.cols, rows: term.rows })
        .catch(() => undefined);
    }
    term.focus();
  }, [visible, active]);

  const restart = () => {
    setInfo(null);
    setError(null);
    setSessionVersion((version) => version + 1);
  };

  const statusLabel =
    status === "connecting"
      ? "正在启动终端…"
      : status === "reconnecting"
        ? daemonState === "open"
          ? "正在恢复终端输出…"
          : "等待本机引擎重连…"
        : status === "closed"
          ? "终端已退出"
          : status === "error"
            ? "终端不可用"
            : info?.shell || "终端";

  return (
    <div className="flex h-full w-full min-h-0 flex-col bg-surface">
      <div className="relative min-h-0 flex-1">
        <div ref={hostRef} className="h-full w-full" />
        {status !== "open" && (
          <div className="absolute inset-0 flex items-center justify-center bg-surface/85 px-6">
            <div className="max-w-[440px] text-center">
              <div className="text-xs text-fg-muted">{statusLabel}</div>
              {error && <div className="mt-2 whitespace-pre-wrap break-words text-[11px] leading-5 text-red">{error}</div>}
              {(status === "error" || status === "closed") && (
                <button
                  type="button"
                  className="mt-3 inline-flex items-center gap-1 rounded-md border border-line bg-subtle px-2.5 py-1 text-xs text-fg hover:bg-hover"
                  onClick={restart}
                >
                  <RotateCcw size={12} />
                  新建 Shell
                </button>
              )}
            </div>
          </div>
        )}
      </div>
      <div className="flex h-6 shrink-0 items-center gap-2 border-t border-line bg-subtle px-2 text-[10px] text-fg-faint">
        <span
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
            status === "open" ? "bg-green" : status === "error" ? "bg-red" : "bg-fg-faint"
          }`}
        />
        <span className="min-w-0 flex-1 truncate" title={info?.cwd ?? cwd}>
          {statusLabel}
          {info?.cwd ? ` · ${info.cwd}` : ""}
        </span>
        <button
          type="button"
          className="rounded p-0.5 hover:bg-hover hover:text-fg"
          title="清空回滚缓冲"
          onClick={() => termRef.current?.clear()}
        >
          <Eraser size={11} />
        </button>
        <button
          type="button"
          className="rounded p-0.5 hover:bg-hover hover:text-fg"
          title="重启终端（当前进程会结束）"
          onClick={restart}
        >
          <RotateCcw size={11} />
        </button>
      </div>
    </div>
  );
}
