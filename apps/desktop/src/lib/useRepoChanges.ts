import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GitChangesResult, GitDiffScope, GitFileDiffResult, GitPathOperationResult, GitReviewRange } from "@myagent/protocol-sdk";
import { belongsToRoot, createRefreshBatch } from "./editor-refresh";
import { daemonRpc } from "./daemon-rpc";
import { createDiffReader, isLiveReview, pinnedReview } from "./review-data";

export interface ChangesSource {
  kind: "local" | "worktree";
  cwd: string;
  baseRef?: string;
  taskId?: string;
}

interface Listing {
  key: string;
  changes: GitChangesResult | null;
  loading: boolean;
  error: string | null;
  signature: string;
}

function blank(key: string): Listing {
  return { key, changes: null, loading: false, error: null, signature: "" };
}
const inFlight = new Map<string, Promise<GitChangesResult>>();
function requestList(cwd: string, range: GitReviewRange, afterMutation = false) {
  const params = { cwd, ...range };
  // The thread's change count and the open dock often request exactly the same list.
  const key = JSON.stringify(params);
  const existing = inFlight.get(key);
  if (existing && !afterMutation) return existing;
  const promise = daemonRpc.request<GitChangesResult>("git.changes", params).finally(() => {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  });
  inFlight.set(key, promise);
  return promise;
}

export function useRepoChanges(source: ChangesSource | null, active = true, { listOnly = false, startRange }: { listOnly?: boolean; startRange?: GitReviewRange } = {}) {
  const { kind, cwd = "", taskId, baseRef } = source ?? {};
  const sourceKey = JSON.stringify([kind, cwd, taskId, baseRef, startRange]);
  const initialRange = useMemo<GitReviewRange>(() => startRange ?? (kind === "worktree" && baseRef ?
    { scope: "base", baseRef } : { scope: "working" }), [kind, baseRef, startRange]);
  const [choice, setChoice] = useState({ sourceKey, range: initialRange });
  if (choice.sourceKey !== sourceKey) setChoice({ sourceKey, range: initialRange });
  const range = choice.sourceKey === sourceKey ? choice.range : initialRange;
  const { scope } = range;
  const key = JSON.stringify([sourceKey, range]);
  const [selection, setSelection] = useState<{ key: string; path: string | null }>({ key, path: null });
  const [result, setResult] = useState(() => blank(key));
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const live = useRef({ key, active });
  live.current = { key, active };
  const requestId = useRef(0);
  const operating = useRef(false);
  const lastRead = useRef(0);
  const state = result.key === key ? result : blank(key);
  const selectedPath = selection.key === key ? selection.path : null;

  const setRange = useCallback((next: GitReviewRange) => {
    if (live.current.key !== key) return;
    setChoice({ sourceKey, range: next.scope === "turn" ? { scope: "turn", taskId } :
      next.scope === "base" ? { scope: "base", baseRef } : next });
  }, [key, sourceKey, taskId, baseRef]);
  const setScope = useCallback((next: GitDiffScope) => setRange({ scope: next }), [setRange]);
  const setSelectedPath = useCallback((path: string | null) => {
    if (live.current.key === key) setSelection({ key, path });
  }, [key]);

  const refresh = useCallback(async (reason: "manual" | "mutation" | "event" | "poll" = "manual") => {
    if (!cwd || !active || live.current.key !== key || !live.current.active) return;
    if (reason === "poll" && Date.now() - lastRead.current < 1500) return;
    lastRead.current = Date.now();
    const id = ++requestId.current;
    const current = () => id === requestId.current && live.current.key === key && live.current.active;
    setResult(prev => ({ ...(prev.key === key ? prev : blank(key)), loading: true }));
    try {
      const changes = await requestList(cwd, range, reason === "mutation");
      if (!current()) return;
      pinnedReview(range, changes);
      const signature = JSON.stringify([changes.repoRoot, changes.turnId, changes.headRef, changes.baseRef,
        changes.branch, changes.truncated, changes.totalAdditions, changes.totalDeletions, changes.files]);
      // Preserve the file reader, editor and scroll position on unchanged focus events.
      // An older engine has no version hints, so reload it on each explicit event.
      const reload = reason === "manual" || reason === "mutation" ||
        (reason === "event" && !changes.turnId && changes.files.some(file => !file.reviewVersion));
      setResult(prev => {
        const changed = reload || prev.key !== key || signature !== prev.signature;
        return { key, changes: changed ? changes : prev.changes, signature, loading: false, error: null };
      });
      if (!listOnly) setSelection(prev => {
        if (prev.key === key && changes.files.some(file => file.path === prev.path)) return prev;
        return { key, path: changes.files[0]?.path ?? null };
      });
    } catch (err) {
      if (current()) setResult({ ...blank(key), error: err instanceof Error ? err.message : String(err) });
    }
  }, [active, cwd, key, listOnly, range]);

  useEffect(() => {
    void refresh("event");
    return () => { requestId.current++; };
  }, [refresh]);

  useEffect(() => {
    if (!active || !cwd || scope === "commit") return;
    let force = false;
    const batch = createRefreshBatch(async () => {
      const forced = force;
      force = false;
      await refresh(forced ? "event" : "poll");
    });
    const onFocus = () => { force = true; batch.request(); };
    const onVisibility = () => { if (document.visibilityState === "visible") onFocus(); };
    const timer = scope === "turn" || scope === "branch" ? undefined : window.setInterval(() => {
      if (document.visibilityState !== "hidden") batch.request();
    }, listOnly ? 12_000 : 6_000);
    const unsub = daemonRpc.onEvent(ev => {
      const type = String(ev.type ?? "");
      if (type === "task.finished") {
        if (!taskId || ev.taskId === taskId) onFocus();
      } else if (scope !== "turn" && (type === "git.changed" || type === "worktree.committed" ||
            (type === "fs.changed" && scope !== "branch"))) {
        if (belongsToRoot(String(ev.path ?? ev.cwd ?? ""), cwd)) onFocus();
      }
    });
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      batch.dispose();
      if (timer !== undefined) window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      unsub();
    };
  }, [active, cwd, scope, refresh, taskId, listOnly]);

  const { changes } = state;
  const reader = useMemo(() => createDiffReader(async path => {
    if (!changes || !live.current.active || live.current.key !== key || !changes.files.some(f => f.path === path)) {
      throw Error("当前列表中没有此文件");
    }
    const pinned = pinnedReview(range, changes);
    const data = kind === "worktree" && taskId && range.scope === "base" ?
      await daemonRpc.request<GitFileDiffResult>("worktree.fileDiff", { taskId, path }) :
      await daemonRpc.request<GitFileDiffResult>("git.fileDiff", { cwd, path, ...pinned });
    if (data.scope !== range.scope) throw Error("变更范围已变化，请刷新");
    return data;
  }), [changes, key, cwd, taskId, kind, range]);
  useEffect(() => () => reader.reset(), [reader]);

  const operate = useCallback(async (method: "git.stage" | "git.unstage" | "git.discard", input: { paths: string[]; expectedVersion?: string }) => {
    if (method === "git.discard" && (scope !== "working" || input.paths.length !== 1 || !input.expectedVersion)) {
      throw Error("无法核对文件版本，请刷新后重试");
    }
    if (operating.current || !live.current.active || live.current.key !== key || !cwd || !changes ||
        kind !== "local" || !isLiveReview(scope) || !input.paths.length || input.paths.some(path =>
          !changes.files.some(file => file.path === path && !file.conflict))) {
      throw Error("当前范围或文件状态已变更，请刷新后重试");
    }
    operating.current = true;
    setActionBusy(method);
    try {
      const result = await daemonRpc.request<GitPathOperationResult>(method, { cwd, ...input });
      if (!result.ok) throw Error("操作未完成，请重新检查文件状态");
      return result;
    } finally {
      // A previously requested list may have been read before the mutation.
      await refresh("mutation");
      operating.current = false;
      setActionBusy(null);
    }
  }, [refresh, key, kind, cwd, changes, scope]);

  return {
    ...state, listLoading: state.loading, active, scope, range, setRange, setScope, selectedPath,
    setSelectedPath, refresh, actionBusy, operate, readFile: reader.read, sourceKey, initialRange,
    isWorktree: kind === "worktree", cwd
  };
}

export type RepoChangesController = ReturnType<typeof useRepoChanges>;
