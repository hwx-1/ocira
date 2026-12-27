/**
 * 将原始用户提示词提炼为简短易读的会话/任务标题（对齐 Codex 侧栏与顶栏体验）：
 * - 剥离代码块、错误前缀、客套开场白与多余尾标点；
 * - 路径折叠为文件名，避免绝对路径撑满标题栏；
 * - 按视觉宽度平滑截断（中文约 22 字 / 英文约 40 字符）。
 */

const LEADING_SCAFFOLD_RE =
  /^(?:【(?:任务指令|初始需求|本轮新指令)】\s*|\[(?:编排器异常|节点执行异常|本轮未完成|验证未通过)[^\]]*\]\s*|(?:AI_[A-Za-z0-9_]+|Error|TypeError|SyntaxError)\s*[:：]\s*|本轮存在未完成节点[（(]\s*\d+\s*个\s*[）)]\s*[:：]\s*|任务执行失败\s*[:：]?\s*)+/iu;

const CONVERSATIONAL_PREFIX_ZH_RE =
  /^(?:你好[，,！!\s]*|请问[，,\s]*|麻烦(?:你|帮我)?|请(?:你|帮我|给我|帮忙)?|帮我(?:先|再)?|给我(?:简单(?:地|的)?|先)?|你现在(?:需要|可以|先)?|现在(?:需要|把|将|请)?|能不能(?:帮我)?|可以(?:帮我|先)?|我(?:想要|想让你|想|希望|需要)(?:你)?|顺便|还有(?:这个)?|以及|最后是)\s*/u;

const CONVERSATIONAL_PREFIX_EN_RE =
  /^(?:hi[,!\s]+|hello[,!\s]+|hey[,!\s]+|please\s+|can you\s+|could you\s+|would you\s+|help me\s+|i(?:'d like| want| need)(?:\s+you)?\s+to\s+|let(?:'s| us)\s+)/i;

const ERROR_APPENDIX_RE = /\s*(?:[。；;]\s*)?(?:原因\s*[:：]|Error executing tool\b|AI_ToolExecutionError\b|at\s+\S+\s*\([^)]+\))[\s\S]*$/iu;

function visualUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += /[\u1100-\u11FF\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFFEF]/u.test(ch) ? 1 : 0.55;
  }
  return units;
}

function truncateByVisualUnits(text: string, maxUnits: number): string {
  if (visualUnits(text) <= maxUnits) return text;
  let units = 0;
  let cut = "";
  for (const ch of text) {
    const w = /[\u1100-\u11FF\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFFEF]/u.test(ch) ? 1 : 0.55;
    if (units + w > maxUnits - 1) break;
    cut += ch;
    units += w;
  }
  // 英文词尾避免截在单词中间
  const trimmed = /[A-Za-z0-9]$/.test(cut) && /\s/.test(cut)
    ? cut.replace(/\s+[A-Za-z0-9_-]{1,10}$/, "")
    : cut;
  const base = (trimmed.trim() || cut.trim()).replace(/[，,、；;：:\-_/\s]+$/u, "");
  return `${base}…`;
}

function shortenPaths(text: string): string {
  return text.replace(
    /(?:\/(?:Users|home|var|tmp|private|opt|etc|Volumes)\/[^\s"'`，,。；;）)]+|[A-Za-z]:\\[^\s"'`，,。；;）)]+)/g,
    (match) => {
      const normalized = match.replace(/\\/g, "/").replace(/\/+$/, "");
      const base = normalized.split("/").filter(Boolean).pop();
      return base || match;
    }
  );
}

/** 清洗模型或用户返回的标题文本（单行、去引号与首尾标点） */
export function sanitizeConciseTitle(raw: string, maxUnits = 24): string {
  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? "";
  const stripped = cleaned
    .replace(/^["'「『《【\[]+/, "")
    .replace(/["'」』》】\]]+$/, "")
    .replace(/^(?:标题\s*[:：]\s*|\d+[.、]\s*|[-*•]\s*)/u, "")
    .replace(/\s+/g, " ")
    .replace(/[。.！!？?；;：:，,]+$/u, "")
    .trim();
  if (!stripped) return "";
  return truncateByVisualUnits(stripped, maxUnits);
}

/** 零延迟确定性标题提炼：用于任务创建瞬间及历史无 title 任务回退 */
export function simplifyTaskTitle(rawPrompt: string, maxUnits = 22): string {
  const original = rawPrompt.replace(/\r\n?/g, "\n").trim();
  if (!original) return "";

  // 去掉围栏代码块，保留行内代码文本
  let text = original
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^\s*(?:\/[a-z0-9_-]+|@[\w\u4e00-\u9fff-]+)\s+/iu, "");

  // 抽取首条有意义的非空行（跳过“任务执行失败”之类纯壳行）
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[-=*_]{3,}$/.test(line));
  text = lines.find((line) => !/^(?:任务执行失败|错误详情|报错信息)[:：]?$/u.test(line)) ?? lines[0] ?? original;

  text = text.replace(LEADING_SCAFFOLD_RE, "").replace(ERROR_APPENDIX_RE, "");
  text = shortenPaths(text).replace(/\s+/g, " ").trim();

  // 循环剥离口语客套前缀（最多 3 层，避免误删正文）
  for (let i = 0; i < 3; i++) {
    const next = text
      .replace(CONVERSATIONAL_PREFIX_ZH_RE, "")
      .replace(CONVERSATIONAL_PREFIX_EN_RE, "")
      .trim();
    if (!next || next === text) break;
    text = next;
  }

  // 多句长输入仅保留首个核心分句
  const clauses = text
    .split(/[。！？!?；;\n]+/u)
    .map((c) => c.trim())
    .filter(Boolean);
  if (clauses.length > 1) {
    text = visualUnits(clauses[0]) >= 6 ? clauses[0] : `${clauses[0]}，${clauses[1]}`;
  }
  // 过长顿号/逗号并列（如“核对现状、修复问题、运行测试”）在超长时取前核心意群
  if (visualUnits(text) > maxUnits) {
    const parts = text.split(/[、，,]/u).map((p) => p.trim()).filter(Boolean);
    if (parts.length > 1 && visualUnits(parts[0]) >= 6) {
      let acc = parts[0];
      for (let i = 1; i < parts.length; i++) {
        const candidate = `${acc}、${parts[i]}`;
        if (visualUnits(candidate) <= maxUnits) acc = candidate;
        else break;
      }
      text = acc;
    }
  }

  text = text
    .replace(/(?:一下|看看|吧|呢|吗|呀|啊)?[，,。.！!？?；;：:\s]+$/u, "")
    .trim();

  const fallback = original.split("\n").map((l) => l.trim()).find(Boolean) ?? original;
  return truncateByVisualUnits(text || fallback, maxUnits);
}

/** 统一展示标题：优先使用已提炼/重命名的 title，历史任务无 title 时自动简化 prompt */
export function displayTaskTitle(task: { title?: string | null; prompt: string }): string {
  const explicit = task.title?.trim();
  if (explicit) return explicit;
  return simplifyTaskTitle(task.prompt) || task.prompt.trim() || "未命名对话";
}
