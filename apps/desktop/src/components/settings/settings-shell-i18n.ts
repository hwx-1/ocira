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
    "configuration": "构成 Configuration 引擎配置 JSON 还原默认 安全 审批 sandbox export import reset",
    "appearance": "主题 颜色 字体 暗色 深色 浅色 跟随系统 dark mode appearance theme",
    "browser": "网站权限 网站访问权限 site permissions 历史记录 history",
    "profile": "使用简介 usage profile",
    "computerUse": "辅助功能与录屏权限 屏幕录制 screen recording",
    "connection": "远程权限 设备配对 移动端 扫码 remote pair mobile QR",
    "account": "个人主页 账号 用户 登出 profile signout",
    "archivedChats": "历史会话 归档 恢复对话 archived conversations",
    "general": "一般 执行权限 快捷发送 移动端 模型并发 本机 语言 常规 shell language concurrency"
  };
  return [zhDict[`settings.section.${id}`], enDict[`settings.section.${id}`],
    zhDict[`settings.search.${id}`], enDict[`settings.search.${id}`], extra[id], ...(destinations[id] ?? []).map(([, , words]) => words)].filter((part): part is string => !!part);
}

export function settingsText(lang: Language, key: keyof typeof settingsChrome.en, vars?: Record<string, string | number>) {
  return settingsChrome[lang][key].replace(/\{(\w+)\}/g, (_, name) => String(vars?.[name] ?? ""));
}

/** Search by the setting inside a tab as well as by its parent route. */
const destinations: Record<string, Array<[string, string, string]>> = {
  general: [
    ["permissions", "general.permission", "执行权限 权限预设 完全访问 只读 permissions access"],
    ["execution", "general.execution", "任务与执行 沙箱 网络 代理 并发 速度 沙箱隔离 sandbox network concurrency speed"],
    ["files", "general.inputFiles", "终端 文件 工作目录 输入 隔离 发送 休眠 追问 素材 terminal shell files workspace isolation send follow-up sleep input"],
    ["interface", "general.interface", "语言 更新 界面 language update"]
  ],
  appearance: [
    ["colors", "appearance.customize", "自定义配色 背景色 文字颜色 对比度 光标 减少动态效果 复制主题 colors background contrast cursor motion copy"],
    ["theme", "appearance.theme", "主题 字体 字号 强调色 深色 浅色 theme dark light font accent"]
  ],
  voice: [
    ["dictionary", "voice.dictionary", "词典 dictionary"],
    ["recent", "voice.recent", "最近录音 recordings"],
    ["record", "voice.recording", "麦克风 录音热键 识别 microphone hotkey recognition"]
  ],
  browser: [
    ["permissions", "browser.permissions", "网站访问权限 网站权限 域名 弹窗 javascript site permissions domains popups"],
    ["history", "browser.history", "历史记录 history"],
    ["general", "browser.general", "下载 书签 缓存 downloads bookmarks cache"]
  ],
  plugins: [["mcp", "plugins.mcp", "mcp MCP 连接服务器"]],
  computerUse: [
    ["system", "computerUse.permissions", "辅助功能 录屏 屏幕录制 截图测试 系统权限 screen recording accessibility"],
    ["apps", "computerUse.apps", "应用 授权应用 Bundle ID app allowlist"]
  ],
  configuration: [
    ["models", "configuration.models", "模型筛选 模型过滤 模型可见性 models visibility"],
    ["diagnostics", "configuration.advanced", "引擎配置 诊断 重置 json diagnostics reset"],
    ["approval", "configuration.approval", "审批 免审 风险 白名单 guardian approval risk"]
  ],
  connection: [
    ["permissions", "connection.permissions", "远程权限 同步范围 远程审批 remote permissions"],
    ["power", "connection.power", "休眠 电源 sleep power"],
    ["pair", "connection.pairing", "配对 扫码 pair QR"]
  ],
  archivedChats: [
    ["tasks", "archived.tasks", "归档任务 tasks"],
    ["chats", "archived.chats", "归档对话 chats"]
  ],
  usage: [
    ["bySource", "usage.bySource", "按入口 来源 source"],
    ["tools", "usage.tools", "工具活动 tools"],
    ["byModel", "usage.byModel", "模型 model"]
  ]
};

export function settingDestination(id: string, query: string) {
  const keyword = query.normalize("NFKC").trim().toLowerCase();
  if (!keyword) return;
  const match = destinations[id]?.find(([, , words]) => words.toLowerCase().includes(keyword));
  return match && { tab: match[0], label: match[1] };
}
