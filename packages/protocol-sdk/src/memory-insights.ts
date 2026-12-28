/** Public vocabulary only. No source prose or tool output belongs in an insight. */
export const MEMORY_SUMMARY_CHOICES: Readonly<Record<string, readonly string[]>> = {
  "依赖管理": ["pnpm", "npm", "Yarn", "Bun"],
  "前端框架": ["React", "Vue", "Svelte", "Angular"],
  "开发语言": ["TypeScript", "JavaScript", "Python", "Rust", "Swift"],
  "测试工具": ["Vitest", "Jest", "pytest", "Playwright", "Cypress"],
  "代码格式": ["Prettier", "Biome", "两空格缩进", "四空格缩进"],
  "回复语言": ["中文", "英文"],
  "界面布局": ["简约风格"],
  "样式方案": ["Tailwind CSS", "CSS Modules", "Sass"],
  "列表加载": ["分页加载", "全量加载", "懒加载"],
  "消息更新": ["轮询", "WebSocket"],
  "架构方案": ["模块化单体", "微服务", "事件驱动"],
  "数据存储": ["SQLite", "PostgreSQL", "Redis"]
};

export const MEMORY_SUMMARY_RATIONALES: readonly string[] = [
  "节省磁盘空间", "缩短安装时间", "与现有配置兼容", "复用现有代码", "减少重复请求",
  "缩短首屏加载时间", "降低内存占用", "提高类型安全性", "缩短测试时间", "减少样式冲突",
  "降低部署复杂度", "支持独立部署", "减少模块耦合", "支持离线使用"
];
export const MEMORY_SUMMARY_REASONS: readonly string[] = [
  "与现有配置不兼容", "依赖冲突", "锁文件冲突", "首屏卡顿", "内存占用过高",
  "重复请求", "测试不稳定", "样式冲突", "构建失败"
];

export const MEMORY_SUMMARY_CHECKS: Readonly<Record<string, string>> = {
  ...Object.fromEntries(["npm test", "npm run test", "pnpm test", "pnpm run test", "yarn test", "yarn run test",
    "bun test", "go test ./...", "cargo test", "python -m pytest", "python3 -m pytest", "vitest run", "swift test"]
    .map(check => [check, "回归测试"])),
  "npm run lint": "代码检查", "pnpm run lint": "代码检查", "yarn lint": "代码检查", "bun run lint": "代码检查",
  "npm run typecheck": "类型检查", "pnpm run typecheck": "类型检查", "yarn typecheck": "类型检查",
  "bun run typecheck": "类型检查", "tsc --noEmit": "类型检查",
  "npm run build": "构建检查", "pnpm run build": "构建检查", "yarn build": "构建检查", "bun run build": "构建检查",
  "cargo check": "编译检查"
};

/** An incident is a single user-reported observation, not a diagnosis inferred
 * from an error name or tool output. All three fields must be explicitly stated
 * together. Cross-products (e.g. a different cause's fix) are not allowed. */
export const MEMORY_SUMMARY_INCIDENTS: readonly {
  topic: string; symptom: string; cause: string; remedy: string;
}[] = [
  ...["8K 首轮报错", "ContextBudgetError"].flatMap(symptom => [
    { topic: "对话上下文", symptom, cause: "工具定义过大", remedy: "按需加载工具" },
    { topic: "对话上下文", symptom, cause: "历史消息过长", remedy: "压缩对话历史" },
    { topic: "对话上下文", symptom, cause: "模型窗口配置错误", remedy: "校正模型窗口" }
  ]),
  { topic: "列表加载", symptom: "首屏卡顿", cause: "全量加载", remedy: "分页加载" },
  { topic: "列表加载", symptom: "首屏卡顿", cause: "全量加载", remedy: "懒加载" },
  { topic: "消息更新", symptom: "消息重复", cause: "重复订阅", remedy: "取消旧订阅" },
  { topic: "消息更新", symptom: "消息重复", cause: "事件重复投递", remedy: "按消息编号去重" },
  { topic: "依赖管理", symptom: "构建失败", cause: "锁文件冲突", remedy: "统一包管理器" },
  { topic: "依赖管理", symptom: "构建失败", cause: "依赖版本不兼容", remedy: "固定依赖版本" }
];

export const MEMORY_SINGLE_VALUE_TOPICS: readonly string[] = ["依赖管理", "单元测试", "主数据库", "运行时", "格式化"];

export const MEMORY_SUMMARY_LABELS: Readonly<Record<string, string>> = {
  "单元测试": "Unit test framework", "主数据库": "Primary database", "运行时": "Runtime", "格式化": "Formatter",
  "依赖管理": "Package manager", "前端框架": "Frontend framework", "开发语言": "Language",
  "测试工具": "Test framework", "代码格式": "Formatting", "回复语言": "Reply language",
  "界面布局": "Interface layout", "样式方案": "Styling", "列表加载": "List loading", "消息更新": "Message updates",
  "两空格缩进": "Two-space indentation", "四空格缩进": "Four-space indentation", "中文": "Chinese", "英文": "English",
  "简约风格": "Minimal design", "分页加载": "Pagination", "全量加载": "Loading all items", "懒加载": "Lazy loading", "轮询": "Polling",
  "节省磁盘空间": "Saves disk space", "缩短安装时间": "Faster installs", "与现有配置兼容": "Compatible with existing configuration",
  "复用现有代码": "Reuses existing code", "减少重复请求": "Fewer duplicate requests", "缩短首屏加载时间": "Faster initial load",
  "降低内存占用": "Lower memory use", "提高类型安全性": "Better type safety", "缩短测试时间": "Faster tests",
  "减少样式冲突": "Fewer style conflicts", "与现有配置不兼容": "Incompatible with existing configuration",
  "依赖冲突": "Dependency conflicts", "锁文件冲突": "Lockfile conflicts", "首屏卡顿": "Sluggish initial load",
  "内存占用过高": "Excessive memory use", "重复请求": "Duplicate requests", "测试不稳定": "Flaky tests",
  "样式冲突": "Style conflicts", "构建失败": "Build failure",
  "回归测试": "Regression tests", "代码检查": "Lint check", "类型检查": "Type check", "构建检查": "Build check", "编译检查": "Compilation check",
  "架构方案": "Architecture", "数据存储": "Data storage", "模块化单体": "Modular monolith", "微服务": "Microservices",
  "事件驱动": "Event-driven architecture", "降低部署复杂度": "Simpler deployment", "支持独立部署": "Independent deployment",
  "减少模块耦合": "Looser module coupling", "支持离线使用": "Offline use",
  "对话上下文": "Chat context", "8K 首轮报错": "First-turn error with an 8K context window",
  "工具定义过大": "Oversized tool definitions", "按需加载工具": "Load tools on demand",
  "历史消息过长": "Excessive chat history", "压缩对话历史": "Compact chat history",
  "模型窗口配置错误": "Incorrect context window setting", "校正模型窗口": "Correct the context window setting",
  "消息重复": "Duplicate messages", "重复订阅": "Duplicate subscriptions", "取消旧订阅": "Unsubscribe previous listeners",
  "事件重复投递": "Duplicate event delivery", "按消息编号去重": "Deduplicate by message ID",
  "统一包管理器": "Standardize on one package manager", "依赖版本不兼容": "Incompatible dependency versions",
  "固定依赖版本": "Pin dependency versions"
};

export type MemorySummaryInsight =
  | { kind: "decision"; topic: string; choice: string; rationale: string; confirmed?: true }
  | { kind: "incident"; topic: string; symptom: string; cause: string; remedy: string }
  | { kind: "ruled-out"; topic: string; choice: string; reason: string }
  | { kind: "verification"; check: string; purpose: string };

/** Treat extra fields, unknown vocabulary, or mismatched topic/choice as malformed. */
export function isMemorySummaryInsight(value: unknown): value is MemorySummaryInsight {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const has = (name: string) => keys.includes(name) && typeof record[name] === "string";
  if (!has("kind")) return false;
  if (record.kind === "verification") {
    return keys.length === 3 && has("check") && has("purpose") && Object.hasOwn(MEMORY_SUMMARY_CHECKS, record.check as string)
      && MEMORY_SUMMARY_CHECKS[record.check as string] === record.purpose;
  }
  if (record.kind === "incident") {
    return keys.length === 5 && has("topic") && has("symptom") && has("cause") && has("remedy")
      && MEMORY_SUMMARY_INCIDENTS.some(item => item.topic === record.topic && item.symptom === record.symptom
        && item.cause === record.cause && item.remedy === record.remedy);
  }
  const confirmed = record.kind === "decision" && keys.includes("confirmed") && record.confirmed === true;
  if (keys.length !== (confirmed ? 5 : 4) || !has("topic") || !has("choice") || !Object.hasOwn(MEMORY_SUMMARY_CHOICES, record.topic as string)
    || !MEMORY_SUMMARY_CHOICES[record.topic as string].includes(record.choice as string)) return false;
  return record.kind === "decision" ? has("rationale") && MEMORY_SUMMARY_RATIONALES.includes(record.rationale as string)
    : record.kind === "ruled-out" && has("reason") && MEMORY_SUMMARY_REASONS.includes(record.reason as string);
}

/** Only a complete incident or an expressly settled choice + rationale can be
 * suggested from one owner-authored turn. Neither bypasses human review. */
export function isSingleSourceInsight(value: unknown): boolean {
  return isMemorySummaryInsight(value) && (value.kind === "incident" || (value.kind === "decision" && value.confirmed === true));
}

export function formatMemorySummaryInsight(insight: MemorySummaryInsight): string {
  if (!isMemorySummaryInsight(insight)) throw new Error("无效的记忆摘要");
  switch (insight.kind) {
    case "decision": return `项目决策（${insight.topic}）：用户${insight.confirmed ? "明确" : "多次说明"}选择 ${insight.choice}，理由是${insight.rationale}。`;
    case "incident": return `历史故障（${insight.topic}）：用户说明${insight.symptom}的根因是${insight.cause}，当时的处理方式是${insight.remedy}。仅供排查，当前版本需重新验证。`;
    case "ruled-out": return `项目经验（${insight.topic}）：用户多次说明曾放弃 ${insight.choice}，当时的原因是${insight.reason}。不代表当前仍然不可用。`;
    case "verification": return `历史验证（${insight.purpose}）：${insight.check} 在多个独立任务中通过。仅供复核，需重新核对工作目录、依赖、脚本和当前改动。`;
  }
}

/** Stable deduplication text only, never use as copy. An explicit confirmation
 * and subsequent corroboration represent one choice, including v1 dismissals. */
export function memorySummaryFactText(insight: MemorySummaryInsight): string {
  if (insight.kind === "incident" && insight.topic === "对话上下文" && isMemorySummaryInsight(insight)) {
    // Equivalent evidence for dismissal only. Preserve the actual symptom in
    // the displayed memory: an 8K report alone does not prove the error name.
    return JSON.stringify([insight.kind, insight.topic, insight.cause, insight.remedy]);
  }
  if (insight.kind === "decision" && insight.confirmed) {
    const { confirmed: _, ...original } = insight;
    return formatMemorySummaryInsight(original);
  }
  return formatMemorySummaryInsight(insight);
}
