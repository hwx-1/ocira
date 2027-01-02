import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Ellipsis, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import { sortGroupThreads } from "../../lib/group-last-thread";
import {
  GROUP_SEARCH_SCOPE_HINT,
  searchGroupConversations,
  type GroupSearchHit
} from "../../lib/group-search";
import { relativeTime, type BotInfo, type GroupMessageView, type GroupThreadInfo } from "../../lib/workspace-types";
import { useConfirmAction } from "../ConfirmAction";
import { GroupHistorySearch } from "./GroupHistorySearch";

export type ThreadStatusKind = "running" | "attention" | "failed" | "completed" | "idle";

export interface ThreadStatusBadge {
  kind: ThreadStatusKind;
  label: string;
}

export interface GroupThreadSwitcherProps {
  groupId: string;
  threads: readonly GroupThreadInfo[];
  activeThread: GroupThreadInfo | null;
  messagesByThread: Readonly<Record<string, readonly GroupMessageView[]>>;
  bots: ReadonlyMap<string, BotInfo>;
  unreadThreadIds: ReadonlySet<string>;
  statusByThread: Readonly<Record<string, ThreadStatusBadge | undefined>>;
  busyThreadIds: ReadonlySet<string>;
  disabled?: boolean;
  creating?: boolean;
  canManage?: boolean;
  initialOpen?: boolean;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
  onSelectThread: (threadId: string) => void;
  onLocateMessage: (hit: Extract<GroupSearchHit, { kind: "message" }>) => void;
  onReplyMessage?: (reply: { id: number; author: string; snippet: string }) => void;
  onCreateThread: () => Promise<void> | void;
  onRenameThread: (threadId: string, title: string) => Promise<void>;
  onDeleteThread: (threadId: string) => Promise<boolean | void>;
}

const STATUS_DOT_CLASS: Record<ThreadStatusKind, string> = {
  running: "bg-green",
  attention: "bg-amber",
  failed: "bg-red",
  completed: "bg-green",
  idle: ""
};

const STATUS_TAG_CLASS: Record<ThreadStatusKind, string> = {
  running: "gc-thread-tag gc-thread-tag--running",
  attention: "gc-thread-tag gc-thread-tag--attention",
  failed: "gc-thread-tag gc-thread-tag--failed",
  completed: "gc-thread-tag gc-thread-tag--completed",
  idle: ""
};

function isFocusableElement(node: EventTarget | null): boolean {
  if (!(node instanceof HTMLElement)) return false;
  return Boolean(
    node.closest("input, textarea, select, button, a[href], [contenteditable='true'], [tabindex]:not([tabindex='-1'])")
  );
}

function isInsideUpperModal(node: EventTarget | null): boolean {
  if (!(node instanceof HTMLElement)) return false;
  return Boolean(node.closest("[role='alertdialog'], [role='dialog'], .oc-dialog-backdrop"));
}

export function validateThreadTitle(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "对话标题不能为空" };
  if (trimmed.length > 60) return { ok: false, error: "标题不能超过 60 个字符" };
  return { ok: true, value: trimmed };
}

export function GroupThreadSwitcher({
  groupId,
  threads,
  activeThread,
  messagesByThread,
  bots,
  unreadThreadIds,
  statusByThread,
  busyThreadIds,
  disabled = false,
  creating = false,
  canManage = true,
  initialOpen = false,
  triggerRef: externalTriggerRef,
  onSelectThread,
  onLocateMessage,
  onReplyMessage,
  onCreateThread,
  onRenameThread,
  onDeleteThread
}: GroupThreadSwitcherProps) {
  const confirmAction = useConfirmAction(groupId);
  const panelId = useId();
  const renameErrorId = useId();

  const internalTriggerRef = useRef<HTMLButtonElement>(null);
  const triggerRef = externalTriggerRef ?? internalTriggerRef;
  const panelRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const manageBtnRefs = useRef(new Map<string, HTMLButtonElement | null>());

  const [open, setOpen] = useState(initialOpen);
  const [query, setQuery] = useState("");
  const [searchRetryTick, setSearchRetryTick] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [menuThreadId, setMenuThreadId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ threadId: string; draft: string; original: string } | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renamingBusy, setRenamingBusy] = useState(false);
  const [deletingThreadId, setDeletingThreadId] = useState<string | null>(null);
  const [panelAlert, setPanelAlert] = useState<string | null>(null);

  const composingRef = useRef(false);
  const cancelRenameRef = useRef(false);
  const submittingRenameRef = useRef(false);

  const sortedThreads = useMemo(() => sortGroupThreads(threads), [threads]);
  const hasQuery = query.trim().length > 0;

  const { searchHits, searchError } = useMemo<{ searchHits: GroupSearchHit[]; searchError: string | null }>(() => {
    void searchRetryTick;
    if (!hasQuery) return { searchHits: [], searchError: null };
    try {
      return {
        searchHits: searchGroupConversations({
          groupId,
          query,
          threads: sortedThreads,
          messagesByThread,
          bots
        }),
        searchError: null
      };
    } catch (err) {
      return {
        searchHits: [],
        searchError: err instanceof Error ? err.message : String(err)
      };
    }
  }, [hasQuery, groupId, query, sortedThreads, messagesByThread, bots, searchRetryTick]);

  const closeDropdown = useCallback(
    (restoreFocus: boolean) => {
      setOpen(false);
      setQuery("");
      setMenuThreadId(null);
      setEditing(null);
      setRenameError(null);
      setPanelAlert(null);
      if (restoreFocus) {
        requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
      }
    },
    [triggerRef]
  );

  // Reset when switching group
  useEffect(() => {
    setOpen(false);
    setQuery("");
    setMenuThreadId(null);
    setEditing(null);
    setRenameError(null);
    setPanelAlert(null);
  }, [groupId]);

  // Focus search input when opening dropdown (GC-V04)
  useEffect(() => {
    if (!open) return;
    setActiveIndex(0);
    setPanelAlert(null);
    requestAnimationFrame(() => {
      searchInputRef.current?.focus({ preventScroll: true });
    });
  }, [open]);

  // Clamp keyboard activeIndex
  useEffect(() => {
    const count = hasQuery ? searchHits.length : sortedThreads.length;
    setActiveIndex((prev) => (count === 0 ? 0 : Math.min(prev, count - 1)));
  }, [hasQuery, searchHits.length, sortedThreads.length]);

  // Outside click closes dropdown without stealing focus from clicked inputs (GC-V04)
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      if (isInsideUpperModal(target)) return;
      const keepClickedFocus = isFocusableElement(target);
      closeDropdown(!keepClickedFocus);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open, closeDropdown, triggerRef]);

  const commitRename = async () => {
    if (cancelRenameRef.current) {
      cancelRenameRef.current = false;
      return;
    }
    if (!editing || submittingRenameRef.current) return;
    const verdict = validateThreadTitle(editing.draft);
    if (!verdict.ok) {
      setRenameError(verdict.error);
      return;
    }
    if (verdict.value === editing.original) {
      const tid = editing.threadId;
      setEditing(null);
      setRenameError(null);
      requestAnimationFrame(() => manageBtnRefs.current.get(tid)?.focus({ preventScroll: true }));
      return;
    }
    submittingRenameRef.current = true;
    setRenamingBusy(true);
    setRenameError(null);
    const { threadId } = editing;
    try {
      await onRenameThread(threadId, verdict.value);
      setEditing(null);
      requestAnimationFrame(() => manageBtnRefs.current.get(threadId)?.focus({ preventScroll: true }));
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : String(err));
    } finally {
      submittingRenameRef.current = false;
      setRenamingBusy(false);
    }
  };

  const handleRequestDelete = async (thread: GroupThreadInfo) => {
    if (thread.isDefault || deletingThreadId) return;
    setMenuThreadId(null);
    setPanelAlert(null);

    if (!canManage) {
      setPanelAlert("需要群管理权限");
      return;
    }
    if (busyThreadIds.has(thread.id)) {
      setPanelAlert("请先停止任务或等待任务完成。");
      requestAnimationFrame(() => manageBtnRefs.current.get(thread.id)?.focus({ preventScroll: true }));
      return;
    }

    const confirmed = await confirmAction({
      title: `删除对话「${thread.title}」？`,
      description: "将删除该对话的消息和计划。群成员、群交接和任务板会保留。",
      confirmLabel: "确认删除",
      cancelLabel: "取消",
      tone: "danger"
    });
    if (!confirmed) {
      requestAnimationFrame(() => {
        const btn = manageBtnRefs.current.get(thread.id);
        if (btn && btn.isConnected) btn.focus({ preventScroll: true });
        else triggerRef.current?.focus({ preventScroll: true });
      });
      return;
    }

    setDeletingThreadId(thread.id);
    try {
      const deleted = await onDeleteThread(thread.id);
      if (deleted !== false && activeThread?.id === thread.id) {
        closeDropdown(true);
      } else {
        requestAnimationFrame(() => {
          const btn = manageBtnRefs.current.get(thread.id);
          if (btn && btn.isConnected) btn.focus({ preventScroll: true });
          else searchInputRef.current?.focus({ preventScroll: true });
        });
      }
    } catch (err) {
      setPanelAlert(err instanceof Error ? err.message : String(err));
      requestAnimationFrame(() => manageBtnRefs.current.get(thread.id)?.focus({ preventScroll: true }));
    } finally {
      setDeletingThreadId(null);
    }
  };

  const handleSelectSearchHit = (hit: GroupSearchHit) => {
    if (hit.kind === "thread") {
      onSelectThread(hit.threadId);
      closeDropdown(false);
    } else {
      onLocateMessage(hit);
      closeDropdown(false);
    }
  };

  const handlePanelKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      // Layer-by-layer Escape (GC-V04)
      if (editing) {
        const tid = editing.threadId;
        cancelRenameRef.current = true;
        setEditing(null);
        setRenameError(null);
        requestAnimationFrame(() => manageBtnRefs.current.get(tid)?.focus({ preventScroll: true }));
        return;
      }
      if (menuThreadId) {
        const tid = menuThreadId;
        setMenuThreadId(null);
        requestAnimationFrame(() => manageBtnRefs.current.get(tid)?.focus({ preventScroll: true }));
        return;
      }
      closeDropdown(true);
      return;
    }

    if (editing || menuThreadId) return;

    const listLength = hasQuery ? searchHits.length : sortedThreads.length;
    if (listLength === 0) return;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % listLength);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + listLength) % listLength);
      return;
    }
    if (event.key === "Enter" && event.target === searchInputRef.current) {
      event.preventDefault();
      if (hasQuery) {
        const hit = searchHits[activeIndex];
        if (hit) handleSelectSearchHit(hit);
      } else {
        const target = sortedThreads[activeIndex];
        if (target) {
          onSelectThread(target.id);
          closeDropdown(false);
        }
      }
    }
  };

  const activeStatus = activeThread ? statusByThread[activeThread.id] : undefined;
  const activeTitle = activeThread?.title ?? "主对话";
  const showTriggerDot = Boolean(activeStatus && activeStatus.kind !== "idle" && activeStatus.kind !== "completed");
  const triggerAriaLabel = [
    `当前对话：${activeTitle}`,
    showTriggerDot && activeStatus ? activeStatus.label : null,
    "切换群内对话"
  ]
    .filter(Boolean)
    .join("，");

  return (
    <div className="gc-switcher">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        className="gc-switcher-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={triggerAriaLabel}
        title={`切换群内对话 · ${activeTitle}`}
        onClick={() => {
          if (open) closeDropdown(false);
          else setOpen(true);
        }}
      >
        {showTriggerDot && activeStatus && (
          <span
            className={`gc-status-dot ${STATUS_DOT_CLASS[activeStatus.kind]}`}
            aria-hidden="true"
          />
        )}
        <span className="gc-switcher-title">{activeTitle}</span>
        <ChevronDown
          size={15}
          aria-hidden
          className={`shrink-0 text-fg-faint transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>

      {open && (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label="群内对话列表与搜索"
          data-thread-switcher-panel
          className="oc-popover gc-switcher-panel"
          onMouseDown={(event) => {
            if (!menuThreadId) return;
            const target = event.target as HTMLElement | null;
            if (!target?.closest(".gc-row-menu, .gc-switcher-more")) {
              setMenuThreadId(null);
            }
          }}
          onKeyDown={handlePanelKeyDown}
        >
          <div className="gc-switcher-search-wrap">
            <label className="gc-find">
              <Search size={15} aria-hidden />
              <input
                ref={searchInputRef}
                value={query}
                placeholder="搜索本群对话与消息"
                aria-label="搜索本群对话与消息"
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActiveIndex(0);
                  setMenuThreadId(null);
                }}
              />
              {query && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => {
                    setQuery("");
                    searchInputRef.current?.focus({ preventScroll: true });
                  }}
                >
                  <X size={14} aria-hidden />
                </button>
              )}
            </label>
            <div className="gc-switcher-scope">{GROUP_SEARCH_SCOPE_HINT}</div>
          </div>

          {panelAlert && (
            <div role="alert" className="mx-2 mb-1.5 flex items-center justify-between gap-2 rounded-lg bg-red-bg/75 px-2.5 py-1.5 text-xs text-red">
              <span>{panelAlert}</span>
              <button
                type="button"
                aria-label="关闭提示"
                className="shrink-0 rounded p-0.5 hover:bg-hover"
                onClick={() => setPanelAlert(null)}
              >
                <X size={12} aria-hidden />
              </button>
            </div>
          )}

          <div className="gc-switcher-list" data-thread-list-scroll>
            {hasQuery ? (
              <GroupHistorySearch
                query={query}
                hits={searchHits}
                activeIndex={activeIndex}
                error={searchError}
                onRetry={() => setSearchRetryTick((v) => v + 1)}
                onHoverIndex={setActiveIndex}
                onSelectHit={handleSelectSearchHit}
                onReplyHit={
                  onReplyMessage
                    ? (hit) => {
                        onReplyMessage({ id: hit.messageId, author: hit.author, snippet: hit.snippet });
                        closeDropdown(false);
                      }
                    : undefined
                }
              />
            ) : sortedThreads.length === 0 ? (
              <p className="px-3 py-6 text-center text-xs text-fg-muted">还没有对话，点击下方新对话开始</p>
            ) : (
              <div role="listbox" aria-label="群内对话">
                {sortedThreads.map((thread, index) => {
                  const isCurrent = activeThread?.id === thread.id;
                  const isUnread = !isCurrent && unreadThreadIds.has(thread.id);
                  const badge = statusByThread[thread.id];
                  const isEditing = editing?.threadId === thread.id;
                  const isMenuOpen = menuThreadId === thread.id;
                  const isHighlighted = index === activeIndex;
                  const isDeleting = deletingThreadId === thread.id;

                  return (
                    <div
                      key={thread.id}
                      className="gc-switcher-item"
                      data-active={isCurrent ? "true" : undefined}
                      data-highlighted={isHighlighted ? "true" : undefined}
                      onMouseEnter={() => setActiveIndex(index)}
                    >
                      {isEditing ? (
                        <div className="min-w-0 flex-1 px-2.5 py-2">
                          <input
                            aria-label="重命名对话"
                            aria-invalid={Boolean(renameError)}
                            aria-describedby={renameError ? renameErrorId : undefined}
                            className="oc-field w-full rounded-lg px-2.5 py-1.5 text-xs text-fg"
                            autoFocus
                            disabled={renamingBusy}
                            value={editing.draft}
                            onChange={(e) => {
                              setEditing({ ...editing, draft: e.target.value });
                              if (renameError) setRenameError(null);
                            }}
                            onCompositionStart={() => { composingRef.current = true; }}
                            onCompositionEnd={() => { composingRef.current = false; }}
                            onBlur={() => void commitRename()}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") {
                                e.preventDefault();
                                e.stopPropagation();
                                cancelRenameRef.current = true;
                                setEditing(null);
                                setRenameError(null);
                                requestAnimationFrame(() =>
                                  manageBtnRefs.current.get(thread.id)?.focus({ preventScroll: true })
                                );
                                return;
                              }
                              if (
                                e.key === "Enter" &&
                                !composingRef.current &&
                                !e.nativeEvent.isComposing &&
                                e.keyCode !== 229
                              ) {
                                e.preventDefault();
                                e.stopPropagation();
                                void commitRename();
                              }
                            }}
                          />
                          {renameError && (
                            <p id={renameErrorId} role="alert" className="mt-1 text-[11px] text-red">
                              {renameError}
                            </p>
                          )}
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            role="option"
                            aria-selected={isCurrent}
                            aria-current={isCurrent ? "true" : undefined}
                            disabled={isDeleting}
                            className="gc-switcher-row-btn"
                            title={thread.lastMessagePreview ? `${thread.title} · ${thread.lastMessagePreview}` : thread.title}
                            onClick={() => {
                              onSelectThread(thread.id);
                              closeDropdown(false);
                            }}
                          >
                            <span className="flex items-center gap-1.5">
                              {isCurrent ? (
                                <Check size={13} className="shrink-0 text-accent" aria-hidden />
                              ) : isUnread ? (
                                <>
                                  <span className="gc-unread-dot" aria-hidden="true" />
                                  <span className="sr-only">未读</span>
                                </>
                              ) : (
                                <span className="w-[13px] shrink-0" aria-hidden="true" />
                              )}
                              <span className="min-w-0 flex-1 truncate font-medium text-fg">{thread.title}</span>
                              <time className="shrink-0 text-[11px] text-fg-faint">
                                {relativeTime(thread.lastMessageAt ?? thread.updatedAt)}
                              </time>
                            </span>
                            <span className="mt-0.5 flex items-center gap-1.5 pl-[19px]">
                              <span className="min-w-0 flex-1 truncate text-[11.5px] text-fg-faint">
                                {thread.lastMessagePreview || "暂无消息"}
                              </span>
                              {badge && badge.kind !== "idle" && (
                                <span className={STATUS_TAG_CLASS[badge.kind]}>{badge.label}</span>
                              )}
                            </span>
                          </button>

                          <div className="relative flex shrink-0 items-center">
                            <button
                              ref={(el) => {
                                manageBtnRefs.current.set(thread.id, el);
                              }}
                              type="button"
                              disabled={disabled || isDeleting}
                              className="gc-touch-btn gc-switcher-more"
                              aria-label={`管理对话 ${thread.title}`}
                              aria-haspopup="menu"
                              aria-expanded={isMenuOpen}
                              title="管理对话"
                              onClick={(e) => {
                                e.stopPropagation();
                                setPanelAlert(null);
                                setMenuThreadId((cur) => (cur === thread.id ? null : thread.id));
                              }}
                            >
                              <Ellipsis size={16} aria-hidden />
                            </button>

                            {isMenuOpen && (
                              <div
                                role="menu"
                                aria-label={`对话 ${thread.title} 操作`}
                                className="oc-popover gc-row-menu"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="gc-row-menu-item"
                                  onClick={() => {
                                    setMenuThreadId(null);
                                    setRenameError(null);
                                    setEditing({ threadId: thread.id, draft: thread.title, original: thread.title });
                                  }}
                                >
                                  <Pencil size={13} aria-hidden />
                                  <span>重命名</span>
                                </button>
                                {!thread.isDefault && (
                                  <button
                                    type="button"
                                    role="menuitem"
                                    disabled={!canManage || isDeleting}
                                    title={!canManage ? "需要群管理权限" : undefined}
                                    className="gc-row-menu-item text-red"
                                    onClick={() => void handleRequestDelete(thread)}
                                  >
                                    <Trash2 size={13} aria-hidden />
                                    <span>{!canManage ? "删除对话（需要群管理权限）" : "删除对话"}</span>
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="gc-switcher-footer">
            <button
              type="button"
              disabled={disabled || creating}
              className="gc-switcher-create-btn"
              onClick={() => {
                closeDropdown(false);
                void onCreateThread();
              }}
            >
              <Plus size={15} aria-hidden />
              <span>新对话</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
