"use client";

import Link from "next/link";
import { useState } from "react";
import {
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  History,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Plus,
  Settings,
  Trash2,
  UserRound,
  Wallet,
  X
} from "lucide-react";
import type { CloudConversationSummary } from "@myagent/protocol-sdk";
import type { WorkspaceTab } from "@/lib/workspace-tabs";
import type { useCloudChat } from "@/lib/use-cloud-chat";
import { Button } from "@/components/ui/button";

export const TAB_LABELS: Record<WorkspaceTab, string> = {
  chat: "对话",
  tasks: "任务历史",
  billing: "账单与订阅",
  account: "个人主页",
  settings: "个人设置"
};

const NAV_ITEM_CLASS = (active: boolean) =>
  `flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-body transition-colors ${
    active
      ? "bg-background font-medium text-foreground shadow-sm"
      : "text-muted-foreground hover:bg-background/60 hover:text-foreground"
  }`;

const PERSONAL_NAV = [
  { tab: "billing" as const, icon: Wallet },
  { tab: "account" as const, icon: UserRound },
  { tab: "settings" as const, icon: Settings }
];

interface AppSidebarProps {
  activeTab: WorkspaceTab;
  onSelect: (tab: WorkspaceTab) => void;
  signedIn: boolean;
  onLogin: () => void;
  chat: ReturnType<typeof useCloudChat>;
  /** 移动端抽屉是否展开 */
  mobileOpen: boolean;
  onCloseMobile: () => void;
  /** 桌面端是否收起（收起后侧栏整体隐藏，主区左上角出现展开按钮） */
  collapsed: boolean;
  onCollapse: () => void;
}

function ConversationRow({
  conversation,
  active,
  archived = false,
  onOpen,
  onRename,
  onArchive,
  onRestore,
  onDelete
}: {
  conversation: CloudConversationSummary;
  active: boolean;
  archived?: boolean;
  onOpen: () => void;
  onRename: (title: string) => Promise<void>;
  onArchive: () => Promise<void>;
  onRestore: () => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(conversation.title);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const title = conversation.title || "新对话";

  const runAction = async (action: () => Promise<void>, after?: () => void) => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await action();
      setMenuOpen(false);
      setConfirmDelete(false);
      after?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "操作失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  };

  if (editing) {
    return (
      <li className="rounded-lg bg-background p-1.5 shadow-sm">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const next = draft.trim();
            if (!next) {
              setActionError("标题不能为空");
              return;
            }
            void runAction(() => onRename(next), () => setEditing(false));
          }}
        >
          <label htmlFor={`rename-${conversation.id}`} className="sr-only">
            重命名会话“{title}”
          </label>
          <input
            id={`rename-${conversation.id}`}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            maxLength={120}
            autoFocus
            disabled={busy}
            className="h-8 w-full rounded-md border border-input bg-background px-2 text-caption text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          />
          <div className="mt-1 flex items-center gap-1">
            <Button type="submit" size="sm" variant="ghost" disabled={busy || !draft.trim()} className="h-7 flex-1 gap-1 px-2">
              <Check className="h-3.5 w-3.5" />
              保存
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setDraft(title);
                setActionError(null);
              }}
              className="h-7 flex-1 gap-1 px-2"
            >
              <X className="h-3.5 w-3.5" />
              取消
            </Button>
          </div>
          {actionError && <p role="alert" className="px-1 pb-1 text-[11px] leading-4 text-[color:var(--danger-fg)]">{actionError}</p>}
        </form>
      </li>
    );
  }

  return (
    <li
      className={`rounded-lg transition-colors ${
        active ? "bg-background shadow-sm" : "hover:bg-background/60"
      }`}
    >
      <div className="group flex items-center gap-0.5 pr-1">
        <button
          type="button"
          onClick={onOpen}
          disabled={busy}
          aria-current={active ? "page" : undefined}
          title={`${title}${conversation.deviceName ? ` · ${conversation.deviceName}` : " · 云端"}`}
          className={`flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-2 text-left text-caption transition-colors ${
            active ? "font-medium text-foreground" : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <MessageSquare className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{title}</span>
        </button>
        <button
          type="button"
          aria-label={`${menuOpen ? "收起" : "展开"}会话“${title}”的更多操作`}
          aria-expanded={menuOpen}
          onClick={() => {
            setMenuOpen((open) => !open);
            setConfirmDelete(false);
            setActionError(null);
          }}
          className={`rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-surface hover:text-foreground focus-visible:opacity-100 ${
            menuOpen ? "opacity-100" : "opacity-60 lg:opacity-0 lg:group-hover:opacity-100 lg:focus-visible:opacity-100"
          }`}
        >
          <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      {menuOpen && (
        <div className="space-y-1 px-1.5 pb-1.5">
          {confirmDelete ? (
            <div className="rounded-md border border-[color:var(--danger-border)] bg-[color:var(--danger-bg)] p-1.5">
              <p className="px-1 py-1 text-[11px] leading-4 text-[color:var(--danger-fg)]">删除后无法恢复，确认删除？</p>
              <div className="flex gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void runAction(onDelete)}
                  className="h-7 flex-1 gap-1 px-2 text-[color:var(--danger-fg)] hover:bg-transparent hover:text-current"
                >
                  {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
                  确认删除
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setConfirmDelete(false)}
                  className="h-7 flex-1 px-2"
                >
                  取消
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-0.5" role="group" aria-label={`管理会话“${title}”`}>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setDraft(title);
                  setEditing(true);
                  setMenuOpen(false);
                }}
                className="flex h-7 flex-1 items-center justify-center gap-1 rounded-md px-1 text-[11px] text-muted-foreground hover:bg-surface hover:text-foreground"
              >
                <Pencil className="h-3 w-3" />
                重命名
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void runAction(archived ? onRestore : onArchive)}
                className="flex h-7 flex-1 items-center justify-center gap-1 rounded-md px-1 text-[11px] text-muted-foreground hover:bg-surface hover:text-foreground"
              >
                {archived ? <ArchiveRestore className="h-3 w-3" /> : <Archive className="h-3 w-3" />}
                {archived ? "恢复" : "归档"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmDelete(true)}
                className="flex h-7 flex-1 items-center justify-center gap-1 rounded-md px-1 text-[11px] text-muted-foreground hover:bg-[color:var(--danger-bg)] hover:text-[color:var(--danger-fg)]"
              >
                <Trash2 className="h-3 w-3" />
                删除
              </button>
            </div>
          )}
          {actionError && <p role="alert" className="px-1 py-0.5 text-[11px] leading-4 text-[color:var(--danger-fg)]">{actionError}</p>}
        </div>
      )}
    </li>
  );
}

export function AppSidebar({
  activeTab,
  onSelect,
  signedIn,
  onLogin,
  chat,
  mobileOpen,
  onCloseMobile,
  collapsed,
  onCollapse
}: AppSidebarProps) {
  const [archivedOpen, setArchivedOpen] = useState(false);
  const {
    conversations,
    archivedConversations,
    activeConversationId,
    loadingConversations,
    loadingMoreConversations,
    hasMoreConversations,
    loadingArchived,
    conversationsError,
    refreshConversations,
    refreshArchivedConversations,
    loadMoreConversations,
    selectConversation,
    newConversation,
    renameConversation,
    archiveConversation,
    deleteConversation
  } = chat;

  const openConversation = (conversationId: string) => {
    void selectConversation(conversationId);
    onSelect("chat");
    onCloseMobile();
  };

  const showArchived = () => {
    const next = !archivedOpen;
    setArchivedOpen(next);
    if (next) void refreshArchivedConversations();
  };

  return (
    <>
      {mobileOpen && (
        <div className="fixed inset-0 z-40 bg-black/35 lg:hidden" onClick={onCloseMobile} aria-hidden="true" />
      )}

      <aside
        className={`fixed inset-y-0 left-0 z-50 transition-transform duration-200 lg:static lg:z-auto lg:translate-x-0 ${
          mobileOpen ? "translate-x-0" : "-translate-x-full"
        } ${collapsed ? "lg:hidden" : ""}`}
      >
        <div className="flex h-full w-[272px] flex-col border-r border-border bg-surface">
          <div className="flex items-center gap-2 px-3 py-3">
            <Link href="/" className="flex min-w-0 items-center gap-2" aria-label="返回 Ocira 官网">
              <img src="/icon.png" alt="Ocira" className="h-6 w-6 rounded-md" />
              <span className="truncate text-sm font-semibold tracking-tight">Ocira</span>
            </Link>
            <button
              type="button"
              onClick={onCollapse}
              aria-label="收起侧边栏"
              title="收起侧边栏"
              className="ml-auto rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
            >
              <PanelLeftClose className="h-4 w-4" />
            </button>
          </div>

          <nav aria-label="工作台导航" className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2 py-2">
            <section aria-labelledby="sidebar-chats-title">
              <div className="flex items-center justify-between px-2.5 pb-1">
                <h2 id="sidebar-chats-title" className="text-[11px] font-medium text-muted-foreground">对话</h2>
                {loadingConversations && signedIn && (
                  <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" aria-label="正在加载会话" />
                )}
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  newConversation();
                  onSelect("chat");
                  onCloseMobile();
                }}
                className="mb-1.5 h-8 w-full justify-start gap-2 rounded-lg border-border bg-background/70 px-2.5 text-caption font-normal"
              >
                <Plus className="h-3.5 w-3.5" />
                新对话
              </Button>

              {!signedIn ? (
                <div className="rounded-lg px-2.5 py-2 text-caption leading-5 text-muted-foreground">
                  登录后查看云端会话与历史消息。
                  <button type="button" onClick={onLogin} className="mt-1 block text-foreground-secondary underline underline-offset-2 hover:text-foreground">
                    登录 / 注册
                  </button>
                </div>
              ) : (
                <>
                  {conversationsError && conversations.length === 0 ? (
                    <div role="alert" className="space-y-1.5 px-2.5 py-2 text-[11px] leading-4 text-[color:var(--danger-fg)]">
                      <p>{conversationsError}</p>
                      <button type="button" onClick={() => void refreshConversations()} className="underline underline-offset-2">
                        重新加载
                      </button>
                    </div>
                  ) : conversations.length === 0 && !loadingConversations ? (
                    <p className="px-2.5 py-2 text-caption leading-5 text-muted-foreground">还没有云端会话。</p>
                  ) : (
                    <ul className="max-h-[36vh] space-y-0.5 overflow-y-auto overscroll-contain pr-0.5" aria-label="最近会话">
                      {conversations.map((conversation) => (
                        <ConversationRow
                          key={conversation.id}
                          conversation={conversation}
                          active={activeConversationId === conversation.id}
                          onOpen={() => openConversation(conversation.id)}
                          onRename={(title) => renameConversation(conversation.id, title)}
                          onArchive={() => archiveConversation(conversation.id, true)}
                          onRestore={() => archiveConversation(conversation.id, false)}
                          onDelete={() => deleteConversation(conversation.id)}
                        />
                      ))}
                    </ul>
                  )}
                  {hasMoreConversations && (
                    <button
                      type="button"
                      disabled={loadingMoreConversations}
                      onClick={() => void loadMoreConversations()}
                      className="mt-1 flex h-7 w-full items-center justify-center gap-1 rounded-md text-[11px] text-muted-foreground hover:bg-background hover:text-foreground disabled:opacity-60"
                    >
                      {loadingMoreConversations && <Loader2 className="h-3 w-3 animate-spin" />}
                      加载更早会话
                    </button>
                  )}
                </>
              )}

              {signedIn && (
                <div className="mt-1 border-t border-border/70 pt-1">
                  <button
                    type="button"
                    aria-expanded={archivedOpen}
                    onClick={showArchived}
                    className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-[11px] text-muted-foreground hover:bg-background/70 hover:text-foreground"
                  >
                    {archivedOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                    <Archive className="h-3 w-3" />
                    已归档
                    {archivedConversations.length > 0 && <span className="ml-auto tabular-nums">{archivedConversations.length}</span>}
                  </button>
                  {archivedOpen && (
                    <div className="mt-1">
                      {loadingArchived ? (
                        <p className="flex items-center gap-1.5 px-2.5 py-2 text-[11px] text-muted-foreground">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          正在加载归档
                        </p>
                      ) : archivedConversations.length === 0 ? (
                        <p className="px-2.5 py-2 text-[11px] text-muted-foreground">暂无归档会话。</p>
                      ) : (
                        <ul className="max-h-52 space-y-0.5 overflow-y-auto" aria-label="已归档会话">
                          {archivedConversations.map((conversation) => (
                            <ConversationRow
                              key={conversation.id}
                              conversation={conversation}
                              active={activeConversationId === conversation.id}
                              archived
                              onOpen={() => openConversation(conversation.id)}
                              onRename={(title) => renameConversation(conversation.id, title)}
                              onArchive={() => archiveConversation(conversation.id, true)}
                              onRestore={() => archiveConversation(conversation.id, false)}
                              onDelete={() => deleteConversation(conversation.id)}
                            />
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )}
            </section>

            <div>
              <p className="px-2.5 pb-1 text-[11px] font-medium text-muted-foreground">桌面同步</p>
              <button
                type="button"
                aria-current={activeTab === "tasks" ? "page" : undefined}
                onClick={() => {
                  onSelect("tasks");
                  onCloseMobile();
                }}
                title="浏览桌面端同步到云端的任务历史（只读）"
                className={NAV_ITEM_CLASS(activeTab === "tasks")}
              >
                <History className="h-4 w-4 shrink-0" />
                <span className="truncate">{TAB_LABELS.tasks}</span>
              </button>
            </div>

            <div>
              <p className="px-2.5 pb-1 text-[11px] font-medium text-muted-foreground">个人</p>
              <div className="space-y-0.5">
                {PERSONAL_NAV.map(({ tab, icon: Icon }) => {
                  const active = activeTab === tab;
                  return (
                    <button
                      key={tab}
                      type="button"
                      aria-current={active ? "page" : undefined}
                      onClick={() => {
                        onSelect(tab);
                        onCloseMobile();
                      }}
                      className={NAV_ITEM_CLASS(active)}
                    >
                      <Icon className="h-4 w-4 shrink-0" />
                      <span className="truncate">{TAB_LABELS[tab]}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </nav>

          <div className="space-y-2 border-t border-border p-3">
            {!signedIn && (
              <Button size="sm" onClick={onLogin} className="h-8 w-full rounded-lg text-caption">
                登录 / 注册
              </Button>
            )}
            <Link
              href="/download"
              className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-caption text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
            >
              <Download className="h-3.5 w-3.5 shrink-0" />
              下载桌面端（读写本地文件）
            </Link>
            <Link
              href="/"
              className="block rounded-lg px-2.5 py-1.5 text-caption text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
            >
              返回官网
            </Link>
          </div>
        </div>
      </aside>
    </>
  );
}
