"use client";

import { Activity, Globe, Layers, MessageSquare, ShieldAlert, Terminal, UserRound, Wallet } from "lucide-react";
import { webConfig } from "@/lib/app-config";
import type { WorkspaceTab } from "@/lib/workspace-tabs";
import { Button } from "@/components/ui/button";

interface AppHeaderProps {
  activeTab: WorkspaceTab;
  daemonConnected: boolean;
  approvalCount: number;
  onSelect: (tab: WorkspaceTab) => void;
}

interface NavTabsProps extends Omit<AppHeaderProps, "approvalCount"> {
  variant: "desktop" | "mobile";
}

function NavTabs({ activeTab, daemonConnected, onSelect, variant }: NavTabsProps) {
  const items = [
    { tab: "landing" as const, label: "产品官网", icon: Globe },
    { tab: "chat" as const, label: "对话台", icon: MessageSquare },
    {
      tab: "remote-daemon" as const,
      label: variant === "mobile" ? "云端控制" : "云端控制与审批",
      icon: Terminal
    },
    { tab: "jobs" as const, label: variant === "mobile" ? "后台任务" : "后台任务", icon: Activity },
    { tab: "model-pool" as const, label: variant === "mobile" ? "模型池" : "模型池", icon: Layers },
    { tab: "billing" as const, label: variant === "mobile" ? "账单" : "账单与订阅", icon: Wallet },
    { tab: "account" as const, label: variant === "mobile" ? "账号" : "账号与设备", icon: UserRound }
  ];

  return (
    <nav
      aria-label="主导航"
      className={`items-center gap-0.5 rounded-full bg-muted p-1 ${
        variant === "desktop" ? "hidden md:flex mx-auto" : "flex md:hidden w-full"
      }`}
    >
      {items.map(({ tab, label, icon: Icon }) => {
        const active = activeTab === tab;
        return (
          <button
            key={tab}
            type="button"
            aria-current={active ? "page" : undefined}
            onClick={() => onSelect(tab)}
            className={`flex items-center justify-center gap-1.5 rounded-full px-3 py-1.5 text-caption font-medium transition-colors shrink-0 ${
              variant === "mobile" ? "flex-1 px-2" : ""
            } ${
              active
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Icon className="h-3.5 w-3.5 shrink-0" />
            <span className="whitespace-nowrap">{label}</span>
            {tab === "remote-daemon" && (
              <span
                role="status"
                aria-label={daemonConnected ? "云端引擎已连接" : "云端引擎未连接"}
                title={daemonConnected ? "云端引擎已连接" : "云端引擎未连接"}
                className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                  daemonConnected ? "bg-emerald-500" : "bg-red-500"
                }`}
              />
            )}
          </button>
        );
      })}
    </nav>
  );
}

export function AppHeader({ activeTab, daemonConnected, approvalCount, onSelect }: AppHeaderProps) {
  return (
    <header className="sticky top-0 z-50 border-b border-border bg-background/90 backdrop-blur-sm">
      <div className="max-w-7xl mx-auto flex items-center gap-3 px-4 py-3">
        <button
          type="button"
          onClick={() => onSelect("landing")}
          className="flex items-center gap-2.5 text-left"
          aria-label="返回首页"
        >
          <div className="grid h-7 w-7 place-items-center rounded-lg bg-primary text-primary-foreground">
            <Terminal className="h-3.5 w-3.5" />
          </div>
          <div className="leading-tight">
            <div className="text-sm font-semibold tracking-tight">MyAgent</div>
            <div className="text-[10px] text-muted-foreground">
              {webConfig.mode === "personal" ? "Personal Dev" : "Cloud Edition"}
            </div>
          </div>
        </button>

        <NavTabs activeTab={activeTab} daemonConnected={daemonConnected} onSelect={onSelect} variant="desktop" />

        <div className="ml-auto flex items-center gap-2">
          {approvalCount > 0 && (
            <Button
              size="sm"
              variant="destructive"
              onClick={() => onSelect("remote-daemon")}
              className="h-8 rounded-full gap-1.5 text-caption"
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              {approvalCount} 项待审批
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => onSelect(activeTab === "landing" ? "chat" : "landing")}
            className="h-8 rounded-full text-caption"
          >
            {activeTab === "landing" ? "进入工作台" : "返回首页"}
          </Button>
        </div>
      </div>
      {/* 移动端导航 */}
      <div className="max-w-7xl mx-auto px-4 pb-2 md:hidden">
        <NavTabs activeTab={activeTab} daemonConnected={daemonConnected} onSelect={onSelect} variant="mobile" />
      </div>
    </header>
  );
}