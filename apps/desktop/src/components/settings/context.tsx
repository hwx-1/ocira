import React, { createContext, useContext } from "react";
import type { DesktopCloudAccount } from "@myagent/protocol-sdk";
import type { DaemonSettingsState } from "../../hooks/useDaemonSettings";
import type { DesktopPrefs } from "../../lib/prefs";
import type { MemoryManagerProps } from "../MemoryManager";
import type { AccountOverview } from "../../lib/workspace-types";

export interface SettingsContextValue {
  /** 引擎设置（settings.* RPC） */
  daemon: DaemonSettingsState;
  /** 本机设备级偏好（localStorage） */
  prefs: DesktopPrefs;
  updatePrefs: (patch: Partial<DesktopPrefs>) => void;
  /** 引擎是否已连接：未连接时引擎设置只读 */
  connected: boolean;
  memoryManager?: MemoryManagerProps;
  onOpenProjectArchive?: () => void;
  onMigrationChanged?: () => void;
  onOpenMigratedProject?: (path: string) => void;
  overview: AccountOverview | null;
  session: DesktopCloudAccount | null;
  onRefreshLocal: () => void;
  onManageModels: () => void;
  onLogout: () => void;
  onOpenWeb: () => void;
  /** 个人主页的快捷入口：在设置分区之间跳转 */
  onNavigate: (section: string, tab?: string) => void;
  headingActions?: HTMLElement | null;
  tabRequest?: { value: string; from?: string; presetId?: string };
}

const SettingsContext = createContext<SettingsContextValue | null>(null);

export function SettingsProvider({ value, children }: { value: SettingsContextValue; children: React.ReactNode }) {
  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettings(): SettingsContextValue {
  const value = useContext(SettingsContext);
  if (!value) throw new Error("useSettings 只能在设置页内使用");
  return value;
}
