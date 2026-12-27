import React, { lazy } from "react";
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
  SlidersHorizontal,
  Smile,
  Sparkles,
  Terminal,
  Webhook,
  type LucideIcon
} from "lucide-react";
const AccountSection = lazy(() => import("./sections/AccountSection").then(module => ({ default: module.AccountSection })));
const AppearanceSection = lazy(() => import("./sections/AppearanceSection").then(module => ({ default: module.AppearanceSection })));
const ArchivedSection = lazy(() => import("./sections/ArchivedSection").then(module => ({ default: module.ArchivedSection })));
const BillingSection = lazy(() => import("./sections/BillingSection").then(module => ({ default: module.BillingSection })));
const BrowserSection = lazy(() => import("./sections/BrowserSection").then(module => ({ default: module.BrowserSection })));
const ConfigurationSection = lazy(() => import("./sections/ConfigurationSection").then(module => ({ default: module.ConfigurationSection })));
const ComputerUseSection = lazy(() => import("./sections/ComputerUseSection").then(module => ({ default: module.ComputerUseSection })));
const ConnectionSection = lazy(() => import("./sections/ConnectionSection").then(module => ({ default: module.ConnectionSection })));
const EnvironmentSection = lazy(() => import("./sections/EnvironmentSection").then(module => ({ default: module.EnvironmentSection })));
const GeneralSection = lazy(() => import("./sections/GeneralSection").then(module => ({ default: module.GeneralSection })));
const GitSection = lazy(() => import("./sections/GitSection").then(module => ({ default: module.GitSection })));
const HooksSection = lazy(() => import("./sections/HooksSection").then(module => ({ default: module.HooksSection })));
const ImportSection = lazy(() => import("./sections/ImportSection").then(module => ({ default: module.ImportSection })));
const NotificationsSection = lazy(() => import("./sections/NotificationsSection").then(module => ({ default: module.NotificationsSection })));
const PersonalizationSection = lazy(() => import("./sections/PersonalizationSection").then(module => ({ default: module.PersonalizationSection })));
const PetsSection = lazy(() => import("./sections/PetsSection").then(module => ({ default: module.PetsSection })));
const PluginsSection = lazy(() => import("./sections/PluginsSection").then(module => ({ default: module.PluginsSection })));
const ProfileSection = lazy(() => import("./sections/ProfileSection").then(module => ({ default: module.ProfileSection })));
const ShortcutsSection = lazy(() => import("./sections/ShortcutsSection").then(module => ({ default: module.ShortcutsSection })));
const UsageSection = lazy(() => import("./sections/UsageSection").then(module => ({ default: module.UsageSection })));
const VoiceSection = lazy(() => import("./sections/VoiceSection").then(module => ({ default: module.VoiceSection })));
const WorktreesSection = lazy(() => import("./sections/WorktreesSection").then(module => ({ default: module.WorktreesSection })));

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
  Component: React.ComponentType | React.LazyExoticComponent<React.ComponentType>;
}

export const GROUPS: Array<{ id: GroupId; labelKey: string }> = [
  { id: "personal", labelKey: "settings.group.personal" },
  { id: "integrations", labelKey: "settings.group.integrations" },
  { id: "coding", labelKey: "settings.group.coding" },
  { id: "archived", labelKey: "settings.group.archived" }
];

export const SECTIONS: SectionDef[] = [
  { id: "general", group: "personal", icon: Settings2, Component: GeneralSection },
  { id: "appearance", group: "personal", icon: Palette, Component: AppearanceSection },
  { id: "personalization", group: "personal", icon: Sparkles, Component: PersonalizationSection },
  { id: "voice", group: "personal", icon: Mic, Component: VoiceSection },
  { id: "notifications", group: "personal", icon: Bell, Component: NotificationsSection },
  { id: "shortcuts", group: "personal", icon: Keyboard, Component: ShortcutsSection },
  { id: "pets", group: "personal", icon: Smile, Component: PetsSection },
  { id: "configuration", group: "integrations", icon: SlidersHorizontal, Component: ConfigurationSection },
  { id: "computerUse", group: "integrations", icon: Monitor, Component: ComputerUseSection },
  { id: "browser", group: "integrations", icon: Globe, Component: BrowserSection },
  { id: "plugins", group: "integrations", icon: Package, Component: PluginsSection },
  { id: "connection", group: "integrations", icon: Plug, Component: ConnectionSection },
  { id: "git", group: "coding", icon: GitBranch, Component: GitSection },
  { id: "worktrees", group: "coding", icon: FolderGit2, Component: WorktreesSection },
  { id: "environment", group: "coding", icon: Terminal, Component: EnvironmentSection },
  { id: "hooks", group: "coding", icon: Webhook, Component: HooksSection },
  { id: "profile", group: "archived", icon: Activity, Component: ProfileSection },
  { id: "usage", group: "archived", icon: BarChart3, Component: UsageSection },
  { id: "billing", group: "archived", icon: CreditCard, Component: BillingSection },
  { id: "import", group: "archived", icon: Download, Component: ImportSection },
  { id: "archivedChats", group: "archived", icon: Archive, Component: ArchivedSection },
  { id: "account", group: "archived", icon: CircleUser, Component: AccountSection }
];
