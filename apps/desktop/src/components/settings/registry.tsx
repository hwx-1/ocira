import React from "react";
import {
  Activity,
  Archive,
  BarChart3,
  Bell,
  CircleUser,
  CreditCard,
  Download,
  FolderGit2,
  GitBranch,
  Globe,
  Keyboard,
  Mic,
  Monitor,
  Package,
  Palette,
  Plug,
  Settings2,
  Sliders,
  Smile,
  Sparkles,
  Terminal,
  Webhook,
  type LucideIcon
} from "lucide-react";
import { AccountSection } from "./sections/AccountSection";
import { AppearanceSection } from "./sections/AppearanceSection";
import { ArchivedSection } from "./sections/ArchivedSection";
import { BillingSection } from "./sections/BillingSection";
import { BrowserSection } from "./sections/BrowserSection";
import { ConfigurationSection } from "./sections/ConfigurationSection";
import { ComputerUseSection } from "./sections/ComputerUseSection";
import { ConnectionSection } from "./sections/ConnectionSection";
import { EnvironmentSection } from "./sections/EnvironmentSection";
import { GeneralSection } from "./sections/GeneralSection";
import { GitSection } from "./sections/GitSection";
import { HooksSection } from "./sections/HooksSection";
import { ImportSection } from "./sections/ImportSection";
import { NotificationsSection } from "./sections/NotificationsSection";
import { PersonalizationSection } from "./sections/PersonalizationSection";
import { PetsSection } from "./sections/PetsSection";
import { PluginsSection } from "./sections/PluginsSection";
import { ProfileSection } from "./sections/ProfileSection";
import { ShortcutsSection } from "./sections/ShortcutsSection";
import { UsageSection } from "./sections/UsageSection";
import { VoiceSection } from "./sections/VoiceSection";
import { WorktreesSection } from "./sections/WorktreesSection";

export type GroupId = "personal" | "integrations" | "coding" | "archived";

export type SectionId =
  | "general"
  | "import"
  | "profile"
  | "appearance"
  | "voice"
  | "configuration"
  | "personalization"
  | "pets"
  | "shortcuts"
  | "notifications"
  | "billing"
  | "usage"
  | "account"
  | "computerUse"
  | "plugins"
  | "browser"
  | "hooks"
  | "connection"
  | "git"
  | "environment"
  | "worktrees"
  | "archivedChats";

export interface SectionDef {
  id: SectionId;
  group: GroupId;
  icon: LucideIcon;
  Component: React.ComponentType;
}

export const GROUPS: Array<{ id: GroupId; labelKey: string }> = [
  { id: "personal", labelKey: "settings.group.personal" },
  { id: "integrations", labelKey: "settings.group.integrations" },
  { id: "coding", labelKey: "settings.group.coding" },
  { id: "archived", labelKey: "settings.group.archived" }
];

export const SECTIONS: SectionDef[] = [
  // 个人设置：个人主页固定在第一位，其余按使用频率排序
  { id: "account", group: "personal", icon: CircleUser, Component: AccountSection },
  { id: "general", group: "personal", icon: Settings2, Component: GeneralSection },
  { id: "appearance", group: "personal", icon: Palette, Component: AppearanceSection },
  { id: "profile", group: "personal", icon: Activity, Component: ProfileSection },
  { id: "import", group: "personal", icon: Download, Component: ImportSection },
  { id: "voice", group: "personal", icon: Mic, Component: VoiceSection },
  { id: "configuration", group: "personal", icon: Sliders, Component: ConfigurationSection },
  { id: "personalization", group: "personal", icon: Sparkles, Component: PersonalizationSection },
  { id: "pets", group: "personal", icon: Smile, Component: PetsSection },
  { id: "shortcuts", group: "personal", icon: Keyboard, Component: ShortcutsSection },
  { id: "notifications", group: "personal", icon: Bell, Component: NotificationsSection },
  { id: "billing", group: "personal", icon: CreditCard, Component: BillingSection },
  { id: "usage", group: "personal", icon: BarChart3, Component: UsageSection },
  // 集成
  { id: "computerUse", group: "integrations", icon: Monitor, Component: ComputerUseSection },
  { id: "plugins", group: "integrations", icon: Package, Component: PluginsSection },
  { id: "browser", group: "integrations", icon: Globe, Component: BrowserSection },
  // 编码
  { id: "hooks", group: "coding", icon: Webhook, Component: HooksSection },
  { id: "connection", group: "coding", icon: Plug, Component: ConnectionSection },
  { id: "git", group: "coding", icon: GitBranch, Component: GitSection },
  { id: "environment", group: "coding", icon: Terminal, Component: EnvironmentSection },
  { id: "worktrees", group: "coding", icon: FolderGit2, Component: WorktreesSection },
  // 已归档
  { id: "archivedChats", group: "archived", icon: Archive, Component: ArchivedSection }
];
