import { useCallback, useEffect, useRef, useState } from "react";
import type { GitChangesResult, GitDiffScope, GitFileDiffResult, GitPathOperationResult, GitStatusResult } from "@myagent/protocol-sdk";
import { belongsToRoot, createRefreshBatch } from "./editor-refresh";
import { daemonRpc } from "./daemon-rpc";

export interface ChangesSource {
  /** local = 普通项目仓库；worktree = 任务基线对比（只读，不提供 stage/discard） */
  kind: "local" | "worktree";
  cwd: string;
  /** worktree 模式的基线提交 */
  baseRef?: string;
  taskId?: string;
}

interface RepoChangesState {
  status: GitStatusResult | null;
  changes: GitChangesResult | null;
  loading: boolean;
  error: string | null;
}

interface FileState {
  data: GitFileDiffResult | null;
  loading: boolean;
  error: string | null;
}

const EMPTY_FILE: FileState = { data: null, loading: false, error: null };
const POLL_MS = 4_000;

function sourceKey(source: ChangesSource | null): string {
  return source ? `${source.kind}:${source.cwd}:${source.baseRef ?? ""}:${source.taskId ?? ""}` : "";
}

/**
 * 统一本地仓库 / 任务 worktree 的变更数据：
 * 列表只在面板可见时轮询；选中文件按需读取，避免一次拉取整仓 patch。
 */
export function useRepoChanges(source: ChangesSource | null, active = true, { listOnly = false } = {}) {
  const key = sourceKey(source);
  // A worktree comparison belongs to exactly one source. Switching tasks must
  // invalidate both the mode and the selected path before effects run.
  const [selection, setSelection] = useState<{ key: string; staged: boolean; path: string | null }>({
    key, staged: false, path: null
  });
  if (selection.key !== key) setSelection({ key, staged: false, path: null });
  const scope: GitDiffScope = source?.kind === "worktree" ? "base" : selection.staged ? "staged" : "working";
  const selectedPath = selection.path;
  const setScope = useCallback((next: "working" | "staged") => {
    setSelection(previous => previous.key === key ? { ...previous, staged: next === "staged", path: null } : previous);
  }, [key]);
  const setSelectedPath = useCallback((path: string | null) => {
    setSelection(previous => previous.key === key ? { ...previous, path } : previous);
  }, [key]);
  const [state, setState] = useState<RepoChangesState>({ status: null, changes: null, loading: false, error: null });
  const [file, setFile] = useState<FileState>(EMPTY_FILE);
  const [revision, setRevision] = useState(0);
  const [fileRetry, setFileRetry] = useState(0);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const listSeq = useRef(0);
  const fileSeq = useRef(0);
  const lastLoaded = useRef(0);
  const lastSignature = useRef("");
  const sourceRef = useRef(source);
  sourceRef.current = source;

  // 切换仓库 / 任务：旧请求结果一律丢弃，选中与文件缓存立即清空。
  useEffect(() => {
    listSeq.current++;
    fileSeq.current++;
    setFile(EMPTY_FILE);
    setState({ status: null, changes: null, loading: false, error: null });
    lastLoaded.current = 0;
    lastSignature.current = "";
    setRevision((n) => n + 1);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = useCallback(async (force = true) => {
    const current = sourceRef.current;
    if (!current?.cwd || !active || sourceKey(current) !== key || (scope === "base" && !current.baseRef)) return;
    const now = Date.now();
    if (!force && now - lastLoaded.current < 1_500) return;
    lastLoaded.current = now;
    const seq = ++listSeq.current;
    setState((prev) => ({ ...prev, loading: !prev.changes, error: null }));
    try {
      const [status, changes] = await Promise.all([
        listOnly ? null : daemonRpc.request<GitStatusResult>("git.status", { cwd: current.cwd }),
        daemonRpc.request<GitChangesResult>("git.changes", {
          cwd: current.cwd,
          scope,
          baseRef: current.baseRef
        })
      ]);
      if (seq !== listSeq.current || sourceKey(sourceRef.current) !== key) return;
      setState({ status, changes, loading: false, error: null });
      const signature = changes.files
        .map((file) => `${file.path}|${file.status}|${file.additions ?? 0}|${file.deletions ?? 0}`)
        .join("\n");
      if (force || signature !== lastSignature.current) {
        lastSignature.current = signature;
        setRevision((n) => n + 1);
      }
      if (listOnly) return;
      setSelection((previous) => {
        if (previous.key !== key || changes.files.some(item => item.path === previous.path)) return previous;
        const path = changes.files[0]?.path ?? null;
        return path === previous.path ? previous : { ...previous, path };
      });
    } catch (err) {
      if (seq !== listSeq.current || sourceKey(sourceRef.current) !== key) return;
      setState((prev) => ({
        ...prev,
        loading: false,
        error: err instanceof Error ? err.message : String(err)
      }));
    }
  }, [active, scope, key, listOnly]);

  useEffect(() => {
    void refresh(true);
    return () => { listSeq.current++; };
  }, [refresh]);

  // 可见时低频轮询 + 窗口聚焦/引擎事件即时刷新。
  useEffect(() => {
    if (!active || !source?.cwd) return;
    let force = false;
    const batch = createRefreshBatch(async () => {
      const forced = force;
      force = false;
      await refresh(forced);
    });
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") batch.request();
    }, POLL_MS);
    const onFocus = () => {
      force = true;
      batch.request();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") onFocus();
    };
    const unsub = daemonRpc.onEvent((ev) => {
      const type = String(ev.type ?? "");
      if (type === "git.changed" || type === "fs.changed" || type === "worktree.committed" || type === "task.finished") {
        if (type === "fs.changed" && !belongsToRoot(String(ev.path ?? ""), source.cwd)) return;
        onFocus();
      }
    });
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      batch.dispose();
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      unsub();
    };
  }, [active, source?.cwd, refresh]);

  // 按需读取选中文件；列表刷新后 revision 变化会重新读取，保证 Agent 写入后 diff 不陈旧。
  useEffect(() => {
    const current = sourceRef.current;
    if (!active || listOnly) return;
    if (!current?.cwd || !selectedPath) {
      setFile(EMPTY_FILE);
      return;
    }
    const seq = ++fileSeq.current;
    setFile((prev) => ({ data: prev.data?.path === selectedPath ? prev.data : null, loading: true, error: null }));
    const method = current.kind === "worktree" && current.taskId ? "worktree.fileDiff" : "git.fileDiff";
    const params = current.kind === "worktree" && current.taskId
      ? { taskId: current.taskId, path: selectedPath }
      : { cwd: current.cwd, path: selectedPath, scope, baseRef: current.baseRef };
    daemonRpc
      .request<GitFileDiffResult>(method, params)
      .then((data) => {
        if (seq !== fileSeq.current || sourceKey(sourceRef.current) !== key) return;
        setFile({ data, loading: false, error: null });
      })
      .catch((err: unknown) => {
        if (seq !== fileSeq.current || sourceKey(sourceRef.current) !== key) return;
        setFile({ data: null, loading: false, error: err instanceof Error ? err.message : String(err) });
      });
    return () => {
      fileSeq.current++;
    };
  }, [selectedPath, scope, revision, key, fileRetry, active, listOnly]);

  const operate = useCallback(async (method: "git.stage" | "git.unstage" | "git.discard", input: { paths?: string[]; all?: boolean }) => {
    const current = sourceRef.current;
    if (!current?.cwd || current.kind !== "local") throw new Error("任务工作树不支持直接暂存或丢弃，请使用应用/丢弃操作");
    setActionBusy(method);
    try {
      const result = await daemonRpc.request<GitPathOperationResult>(method, { cwd: current.cwd, ...input });
      await refresh(true);
      return result;
    } finally {
      setActionBusy(null);
    }
  }, [refresh]);

  return {
    ...state,
    ...file,
    /** 列表/文件读取分别暴露，避免两个 loading 字段互相覆盖 */
    listLoading: state.loading,
    fileLoading: file.loading,
    fileError: file.error,
    scope,
    setScope,
    selectedPath,
    setSelectedPath,
    refresh,
    revision,
    retryFile: () => setFileRetry((n) => n + 1),
    actionBusy,
    operate,
    isWorktree: source?.kind === "worktree",
    cwd: source?.cwd ?? ""
  };
}

export type RepoChangesController = ReturnType<typeof useRepoChanges>;
