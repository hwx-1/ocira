"use client";

import Link from "next/link";
import {
  Activity,
  FolderTree,
  Layers,
  ListChecks,
  MessageSquare,
  PanelLeftClose,
  Settings,
  Terminal,
  UserRound,
  Users,
  Wallet
} from "lucide-react";
import type { CloudDevice } from "@myagent/protocol-sdk";
import type { WorkspaceTab } from "@/lib/workspace-tabs";
import { Button } from "@/components/ui/button";

export const TAB_LABELS: Record<WorkspaceTab, string> = {
  threads: "任务线程",
  chat: "对话台",
  group: "群聊协作",
  files: "云端文件",
  "remote-daemon": "控制台与审批",
  jobs: "后台任务",
  "model-pool": "模型池",
  billing: "账单与订阅",
  account: "账号与设备",
  settings: "个人设置"
};

const NAV_GROUPS: { title: string; items: { tab: WorkspaceTab; icon: typeof ListChecks }[] }[] = [
  {
    title: "工作区",
    items: [
      { tab: "threads", icon: ListChecks },
      { tab: "chat", icon: MessageSquare },
      { tab: "group", icon: Users },
      { tab: "files", icon: FolderTree }
    ]
  },
  {
    title: "运维",
    items: [
      { tab: "remote-daemon", icon: Terminal },
      { tab: "jobs", icon: Activity },
      { tab: "model-pool", icon: Layers }
    ]
  },
  {
    title: "账号",
    items: [
      { tab: "billing", icon: Wallet },
      { tab: "account", icon: UserRound },
      { tab: "settings", icon: Settings }
    ]
  }
];

interface AppSidebarProps {
  activeTab: WorkspaceTab;
  daemonConnected: boolean;
  approvalCount: number;
  devices: CloudDevice[];
  selectedDeviceId: string | null;
  onSelectDevice: (deviceId: string) => void;
  onSelect: (tab: WorkspaceTab) => void;
  signedIn: boolean;
  onLogin: () => void;
  /** 移动端抽屉是否展开 */
  mobileOpen: boolean;
  onCloseMobile: () => void;
  /** 桌面端是否收起（收起后侧栏整体隐藏，主区左上角出现展开按钮） */
  collapsed: boolean;
  onCollapse: () => void;
}

export function AppSidebar({
  activeTab,
  daemonConnected,
  approvalCount,
  devices,
  selectedDeviceId,
  onSelectDevice,
  onSelect,
  signedIn,
  onLogin,
  mobileOpen,
  onCloseMobile,
  collapsed,
  onCollapse
}: AppSidebarProps) {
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
        <div className="flex h-full w-[260px] flex-col border-r border-border bg-surface">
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
            {NAV_GROUPS.map((group) => (
              <div key={group.title}>
                <p className="px-2.5 pb-1 text-[11px] font-medium text-muted-foreground">{group.title}</p>
                <div className="space-y-0.5">
                  {group.items.map(({ tab, icon: Icon }) => {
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
                        className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-body transition-colors ${
                          active
                            ? "bg-background font-medium text-foreground shadow-sm"
                            : "text-muted-foreground hover:bg-background/60 hover:text-foreground"
                        }`}
                      >
                        <Icon className="h-4 w-4 shrink-0" />
                        <span className="truncate">{TAB_LABELS[tab]}</span>
                        {tab === "remote-daemon" && (
                          <span className="ml-auto flex shrink-0 items-center gap-1.5">
                            <span
                              role="status"
                              aria-label={daemonConnected ? "云端引擎已连接" : "云端引擎未连接"}
                              title={daemonConnected ? "云端引擎已连接" : "云端引擎未连接"}
                              className={`h-1.5 w-1.5 rounded-full ${daemonConnected ? "bg-emerald-500" : "bg-red-500"}`}
                            />
                            {approvalCount > 0 && (
                              <span className="rounded-full bg-destructive px-1.5 py-0.5 text-[11px] font-medium leading-none text-destructive-foreground">
                                {approvalCount}
                              </span>
                            )}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>

          <div className="space-y-2 border-t border-border p-3">
            {devices.length > 0 && (
              <div>
                <p className="pb-1 text-[11px] text-muted-foreground">远控设备</p>
                <select
                  value={selectedDeviceId ?? ""}
                  onChange={(e) => onSelectDevice(e.target.value)}
                  aria-label="选择云端设备"
                  title="切换远控的云端设备"
                  className="h-8 w-full rounded-lg border border-input bg-background px-2 text-caption text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                >
                  {devices.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.online ? "● " : "○ "}
                      {d.deviceName}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {!signedIn && (
              <Button size="sm" onClick={onLogin} className="h-8 w-full rounded-lg text-caption">
                登录 / 注册
              </Button>
            )}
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
