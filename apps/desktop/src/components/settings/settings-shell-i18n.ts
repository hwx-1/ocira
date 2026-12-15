import { en } from "../../locales/en";
import { zh } from "../../locales/zh";
import type { Language } from "../../lib/i18n";

export const settingsChrome = {
  zh: {
    openSections: "打开设置导航", closeSections: "关闭设置导航", results: "设置搜索结果",
    count: "{count} 个结果", shortcut: "⌘ / Ctrl + F", keyboard: "↑↓ 选择 · Enter 打开",
    offline: "本机引擎未连接；仅影响需要引擎的设置。",
    loading: "正在读取本机引擎设置…", applying: "正在保存本机引擎设置…",
    currentSection: "当前设置分区", loadFailed: "暂时无法打开这一页。",
    retrySection: "重新打开此页", reloadSection: "重新加载应用后再试",
    refreshEngine: "重新读取引擎设置"
  },
  en: {
    openSections: "Open settings navigation", closeSections: "Close settings navigation", results: "Settings search results",
    count: "{count} results", shortcut: "⌘ / Ctrl + F", keyboard: "↑↓ Select · Enter Open",
    offline: "The local engine is offline. Only engine settings are affected.",
    loading: "Loading local engine settings…", applying: "Saving local engine settings…",
    currentSection: "Current settings section", loadFailed: "This settings page could not open.",
    retrySection: "Reopen this page", reloadSection: "Try reopening the app if this continues.",
    refreshEngine: "Reload engine settings"
  }
} as const;

export function settingAliases(id: string): readonly string[] {
  const zhDict = zh as Record<string, string>;
  const enDict = en as Record<string, string>;
  const extra: Record<string, string> = {
    "import": "导入导出 聊天归档 项目聊天 备份 恢复 迁移 archive backup project transcripts restore",
    "personalization": "记住 记忆管理 置顶 长期偏好 指令 pinned memory recall",
    "configuration": "引擎配置 JSON 还原默认 安全 审批 sandbox export import reset",
    "appearance": "主题 颜色 字体 暗色 深色 浅色 跟随系统 dark mode appearance theme",
    "connection": "设备配对 移动端 扫码 remote pair mobile QR",
    "account": "个人主页 账号 用户 登出 profile signout",
    "archivedChats": "历史会话 归档 恢复对话 archived conversations",
    "general": "快捷发送 移动端 模型并发 本机 语言 常规 shell language concurrency"
  };
  return [zhDict[`settings.section.${id}`], enDict[`settings.section.${id}`],
    zhDict[`settings.search.${id}`], enDict[`settings.search.${id}`], extra[id]].filter((part): part is string => !!part);
}

export function settingsText(lang: Language, key: keyof typeof settingsChrome.en, vars?: Record<string, string | number>) {
  return settingsChrome[lang][key].replace(/\{(\w+)\}/g, (_, name) => String(vars?.[name] ?? ""));
}
