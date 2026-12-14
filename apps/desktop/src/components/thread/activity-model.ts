import type { NodeStep } from "../../lib/workspace-types";

/**
 * 过程流展示模型（参考 Claude Code / Codex 的进度呈现）：
 * - 步骤按时间顺序平铺：思考 → 工具调用 → 正文，交错出现；
 * - 连续的「读文件 / 浏览目录 / 检索」合并成一条「已探索」分组（Codex 的 Explored）；
 * - 命令单独成行、等宽展示；编辑类操作突出文件名；
 * - 最后一次工具调用之后的正文视为「最终回答」，其余正文属于过程中的阶段性说明。
 */

export type ToolStep = Extract<NodeStep, { kind: "tool" }>;
export type ToolCategory = "read" | "list" | "search" | "edit" | "command" | "git" | "skill" | "other";

export interface ToolInfo {
  category: ToolCategory;
  /** 已完成时的动词（如「读取」），进行中时的动词（如「正在读取」） */
  doneVerb: string;
  activeVerb: string;
  /** 操作对象：文件路径 / 命令 / 检索词 */
  target: string;
}

const LABEL_RULES: Array<{ re: RegExp; category: ToolCategory; doneVerb: string; activeVerb: string }> = [
  { re: /^读取文件\s*(.*)$/, category: "read", doneVerb: "读取", activeVerb: "正在读取" },
  { re: /^浏览目录\s*(.*)$/, category: "list", doneVerb: "浏览", activeVerb: "正在浏览" },
  { re: /^检索(?:内容|代码与文件)\s*(.*)$/, category: "search", doneVerb: "检索", activeVerb: "正在检索" },
  { re: /^修改文件\s*(.*)$/, category: "edit", doneVerb: "编辑", activeVerb: "正在编辑" },
  { re: /^执行(?:命令|终端命令)\s*(.*)$/, category: "command", doneVerb: "运行", activeVerb: "正在运行" },
  { re: /^(?:检查 Git 状态|执行 Git 操作)\s*\(?([^)]*)\)?$/, category: "git", doneVerb: "Git", activeVerb: "正在执行 Git" },
  { re: /^加载技能(?:说明)?\s*(.*)$/, category: "skill", doneVerb: "加载技能", activeVerb: "正在加载技能" }
];

/** 把引擎下发的中文工具描述（describeToolCall）解析成结构化信息 */
export function classifyToolLabel(label: string): ToolInfo {
  const text = label.trim();
  for (const rule of LABEL_RULES) {
    const m = text.match(rule.re);
    if (m) return { category: rule.category, doneVerb: rule.doneVerb, activeVerb: rule.activeVerb, target: (m[1] ?? "").trim() };
  }
  const generic = text.match(/^调用工具\s+(\S+?)(?:（(.*)）)?$/);
  if (generic) {
    return { category: "other", doneVerb: `调用 ${generic[1]}`, activeVerb: `正在调用 ${generic[1]}`, target: (generic[2] ?? "").trim() };
  }
  return { category: "other", doneVerb: text, activeVerb: text, target: "" };
}

const EXPLORE_CATEGORIES = new Set<ToolCategory>(["read", "list", "search"]);

export type ActivityEntry =
  | { kind: "thinking"; key: string; step: Extract<NodeStep, { kind: "thinking" }> }
  | { kind: "text"; key: string; step: Extract<NodeStep, { kind: "text" }> }
  | { kind: "explore"; key: string; tools: ToolStep[] }
  | { kind: "tool"; key: string; step: ToolStep; info: ToolInfo };

export type CodexActivityEntry =
  | { kind: "thinking"; key: string; step: Extract<NodeStep, { kind: "thinking" }> }
  | { kind: "text"; key: string; step: Extract<NodeStep, { kind: "text" }> }
  | { kind: "action-group"; key: string; tools: ToolStep[]; primaryCategory: ToolCategory; summary: string };

/** Codex 风格合并动作标签：「编辑了文件、运行了命令」「已读取文件、运行了命令」「运行了命令」 */
export function describeActionGroup(tools: ToolStep[]): { primaryCategory: ToolCategory; summary: string } {
  const seenCats = new Set<ToolCategory>();
  const order: ToolCategory[] = [];
  for (const tool of tools) {
    const { category } = classifyToolLabel(tool.label);
    const normalized: ToolCategory = category === "list" || category === "search" ? "read" : category === "git" ? "command" : category;
    if (!seenCats.has(normalized)) {
      seenCats.add(normalized);
      order.push(normalized);
    }
  }
  const hasRunning = tools.some((t) => t.status === "running");
  const primaryCategory: ToolCategory = seenCats.has("edit")
    ? "edit"
    : seenCats.has("read")
      ? "read"
      : seenCats.has("command")
        ? "command"
        : order[0] ?? "other";

  const labelFor = (cat: ToolCategory, idx: number): string => {
    if (cat === "edit") return hasRunning && idx === order.length - 1 ? "正在编辑文件" : "编辑了文件";
    if (cat === "read") return hasRunning && idx === order.length - 1 ? "正在读取文件" : idx === 0 ? "已读取文件" : "读取文件";
    if (cat === "command") return hasRunning && idx === order.length - 1 ? "正在运行命令" : "运行了命令";
    if (cat === "skill") return "加载了技能";
    return "调用了工具";
  };

  if (order.length === 1 && tools.length === 1) {
    const info = classifyToolLabel(tools[0].label);
    if (info.category === "command" || info.category === "git") {
      return { primaryCategory: "command", summary: hasRunning ? "正在运行命令" : "运行了命令" };
    }
    if (info.category === "edit") {
      return { primaryCategory: "edit", summary: hasRunning ? "正在编辑文件" : "编辑了文件" };
    }
  }

  return {
    primaryCategory,
    summary: order.map((cat, idx) => labelFor(cat, idx)).join("")
  };
}

/** Codex 风格过程流：相邻所有工具调用折叠为一条清爽动作行，与阶段性文字说明自然交错 */
export function buildCodexEntries(steps: NodeStep[], keyPrefix = "c"): CodexActivityEntry[] {
  const entries: CodexActivityEntry[] = [];
  let pendingTools: ToolStep[] = [];
  let pendingKey = "";

  const flushTools = () => {
    if (pendingTools.length === 0) return;
    const { primaryCategory, summary } = describeActionGroup(pendingTools);
    entries.push({
      kind: "action-group",
      key: pendingKey,
      tools: pendingTools,
      primaryCategory,
      summary
    });
    pendingTools = [];
    pendingKey = "";
  };

  steps.forEach((step, idx) => {
    const key = `${keyPrefix}_${idx}`;
    if (step.kind === "tool") {
      if (pendingTools.length === 0) pendingKey = key;
      pendingTools.push(step);
      return;
    }
    flushTools();
    if (step.kind === "thinking") {
      if (step.text.trim()) entries.push({ kind: "thinking", key, step });
      return;
    }
    if (step.kind === "text") {
      if (step.text.trim()) entries.push({ kind: "text", key, step });
    }
  });
  flushTools();
  return entries;
}

/** 从思考正文提取 Codex 风格精简标题（如 "Reviewing bot SVG requirements"） */
export function extractThinkingHeadline(text: string, max = 52): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^[#>*\-•\s`*_]+/, "").replace(/[*`_]+$/g, "").trim())
    .filter((l) => l.length >= 2);
  if (lines.length === 0) return "";
  // 优先找最后一个像小标题的短行（思考过程里最新在思考的主题）
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.length <= max && !/[。！？.!?]$/.test(line)) return line;
  }
  const first = lines[0].split(/[。！？.!?\n]/)[0].trim();
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

/** 视觉分析摘要的一行预览：优先取首个 Markdown 标题，去掉标记并截断。 */
export function visionSummaryPreview(summary: string, max = 120): string {
  const lines = summary
    .replace(/^【附件图片分析[^\n]*】\s*/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const chosen =
    lines.find((line) => /^#{1,6}\s+\S/.test(line)) ?? lines.find((line) => !line.startsWith("```")) ?? "";
  const plain = chosen
    .replace(/^#{1,6}\s+/, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}

/** 步骤 → 展示条目：合并连续探索类工具调用，过滤空白思考 / 正文 */
export function buildActivityEntries(steps: NodeStep[], keyPrefix = "s"): ActivityEntry[] {
  const entries: ActivityEntry[] = [];
  steps.forEach((step, idx) => {
    const key = `${keyPrefix}_${idx}`;
    if (step.kind === "thinking") {
      if (step.text.trim()) entries.push({ kind: "thinking", key, step });
      return;
    }
    if (step.kind === "text") {
      if (step.text.trim()) entries.push({ kind: "text", key, step });
      return;
    }
    const info = classifyToolLabel(step.label);
    if (EXPLORE_CATEGORIES.has(info.category)) {
      const last = entries[entries.length - 1];
      if (last?.kind === "explore") {
        last.tools.push(step);
        return;
      }
      entries.push({ kind: "explore", key, tools: [step] });
      return;
    }
    entries.push({ kind: "tool", key, step, info });
  });
  return entries;
}

/** 探索分组摘要：「3 个文件 · 1 个目录 · 2 次检索」 */
export function describeExplore(tools: ToolStep[]): string {
  let files = 0;
  let dirs = 0;
  let searches = 0;
  const seenFiles = new Set<string>();
  for (const tool of tools) {
    const info = classifyToolLabel(tool.label);
    if (info.category === "read") {
      const k = info.target || `#${files}`;
      if (!seenFiles.has(k)) {
        seenFiles.add(k);
        files += 1;
      }
    } else if (info.category === "list") dirs += 1;
    else if (info.category === "search") searches += 1;
  }
  const parts: string[] = [];
  if (files) parts.push(`${files} 个文件`);
  if (dirs) parts.push(`${dirs} 个目录`);
  if (searches) parts.push(`${searches} 次检索`);
  return parts.join(" · ");
}

/** 整轮工作量摘要（折叠条上展示）：「读取 5 个文件 · 编辑 2 个文件 · 运行 3 条命令」 */
export function summarizeSteps(steps: NodeStep[]): string {
  const read = new Set<string>();
  const edited = new Set<string>();
  let commands = 0;
  let searches = 0;
  let others = 0;
  for (const step of steps) {
    if (step.kind !== "tool") continue;
    const info = classifyToolLabel(step.label);
    switch (info.category) {
      case "read":
        read.add(info.target || step.label);
        break;
      case "edit":
        edited.add(info.target || step.label);
        break;
      case "command":
      case "git":
        commands += 1;
        break;
      case "search":
      case "list":
        searches += 1;
        break;
      default:
        others += 1;
    }
  }
  const parts: string[] = [];
  if (read.size) parts.push(`读取 ${read.size} 个文件`);
  if (searches) parts.push(`检索 ${searches} 次`);
  if (edited.size) parts.push(`编辑 ${edited.size} 个文件`);
  if (commands) parts.push(`运行 ${commands} 条命令`);
  if (others) parts.push(`调用 ${others} 个工具`);
  return parts.join(" · ");
}

/**
 * 拆分「过程」与「最终回答」：最后一次工具调用之后的正文即最终回答（Claude Code 的最后一条消息）。
 * 没有任何工具调用时，全部正文都是回答；回答为空时（以工具调用收尾）由调用方回退到完整正文。
 */
export function splitFinalAnswer(steps: NodeStep[]): { processSteps: NodeStep[]; finalText: string } {
  let lastTool = -1;
  steps.forEach((step, idx) => {
    if (step.kind === "tool") lastTool = idx;
  });
  const tail = steps.slice(lastTool + 1);
  const finalText = tail
    .filter((s): s is Extract<NodeStep, { kind: "text" }> => s.kind === "text")
    .map((s) => s.text)
    .join("")
    .trim();
  if (!finalText) return { processSteps: steps, finalText: "" };
  return { processSteps: [...steps.slice(0, lastTool + 1), ...tail.filter((s) => s.kind !== "text")], finalText };
}

/** 当前正在做什么（Claude Code 底部状态行）：取运行中节点最后一个步骤 */
export function describeCurrentActivity(steps: NodeStep[] | undefined): string {
  const last = steps?.[steps.length - 1];
  if (!last) return "正在准备";
  if (last.kind === "thinking") return "正在思考";
  if (last.kind === "text") return last.endedAt === undefined ? "正在撰写回复" : "正在思考";
  if (last.status !== "running") return "正在思考";
  const info = classifyToolLabel(last.label);
  return info.target ? `${info.activeVerb} ${shortenTarget(info.target)}` : info.activeVerb;
}

/** 长路径只保留末尾两段，长命令截断 */
export function shortenTarget(target: string, max = 56): string {
  const t = target.trim();
  if (/^[\w.~-]*\//.test(t) && !/\s/.test(t)) {
    const parts = t.split("/").filter(Boolean);
    const tail = parts.slice(-2).join("/");
    const short = parts.length > 2 ? `…/${tail}` : t;
    return short.length > max ? `…${short.slice(-(max - 1))}` : short;
  }
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** 耗时格式化：12s / 2m 13s / 1h 4m */
export function formatDuration(ms: number): string {
  if (ms < 1000) return "<1s";
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return s ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return mm ? `${h}h ${mm}m` : `${h}h`;
}

/** 步骤时间跨度（用于「思考了 8s」「已处理 2m 13s」） */
export function stepsSpan(steps: NodeStep[]): { start?: number; end?: number } {
  let start: number | undefined;
  let end: number | undefined;
  for (const step of steps) {
    if (start === undefined || step.startedAt < start) start = step.startedAt;
    const e = step.endedAt;
    if (e !== undefined && (end === undefined || e > end)) end = e;
  }
  return { start, end };
}
