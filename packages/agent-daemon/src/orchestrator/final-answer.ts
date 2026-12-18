/**
 * 面向用户的「最终答案」（对齐 Codex 呈现规范）。
 *
 * 目标：一轮任务只产出**一份**干净 Markdown 答案作为唯一事实源：
 * - 抽取每个节点最后一步的正文（deliverable），而不是把全过程旁白和工具流水拼起来；
 * - 清洗掉编排层自己的元信息（节点 ID / step 序号 / 事件类型名 / 状态横幅 / 验证标记 / emoji 装饰）；
 * - 多节点场景只收口到一份答案，而不是把所有节点输出拼接给用户。
 *
 * 本模块全部是纯函数：daemon 在 `dag-engine` 里生成答案并下发，客户端只消费不再拼接。
 */

/** 参与答案收口的节点视图（RuntimeDagNode 的子集，便于单测与复用） */
export interface FinalAnswerNode {
  id: string;
  title?: string;
  status: string;
  /** 节点最后一步的纯答案正文（已剔除中间过程旁白与工具流水） */
  deliverable?: string;
  /** 节点全过程输出（含过程旁白，仅作兜底） */
  output?: string;
  askedQuestionsText?: string;
  requestedUserInput?: boolean;
  clarification?: boolean;
  isVerificationStep?: boolean;
  dependsOn: readonly string[];
}

export interface FinalAnswerResult {
  /** 唯一的用户可见答案（干净 Markdown，可能为空串表示本轮没有可展示答案） */
  finalAnswer: string;
  /** 产出该答案的节点 ID：内部诊断信息，客户端不得展示 */
  sourceNodeId?: string;
}

/** 系统横幅的状态 emoji 前缀（编排层装饰，不属于答案正文） */
const BANNER_PREFIXES = ["▶", "✅", "❌", "⚠", "⏹", "↪", "🔄", "🛑", "🔧", "🧭", "⏱", "🏁", "⏸", "🛠", "📍", "💡"];

/** 紧跟在被丢弃横幅之后的补充提示行前缀（同一段系统播报的续行） */
const BANNER_CONTINUATION_PREFIXES = ["💡"];

/** 横幅里的内部关键词：命中即说明该行是编排层播报，不是答案正文 */
const INTERNAL_BANNER_KEYWORDS =
  /(?:启动节点|节点完成|节点未完成|节点未结算|节点已结算|节点已取消|节点执行异常|任务执行完毕|本轮未完成|任务已取消|编排器异常|触发自动修复闭环|自愈终止|自动纠错|收到实时引导|步数接近上限|验证未通过|模型通道连接中断|继续执行|编排汇总|等待用户回答|任务被用户终止)/u;

/** 纯事件类型标签行（如 `dag.node_update` / `[ephemeral.task_finished x]`） */
const EVENT_TOKEN_LINE = /^\[?\s*(?:dag|ephemeral|plugin|task|plan|approval|worktree|pty)\.[a-z_][a-z0-9_]*(?:\s[^\]]*)?\]?$/u;

/** 以括号包裹的内部节点 ID 标签（如 `[step_1]` / `【fix_step_2 abcd】`） */
const NODE_ID_TAG =
  /^[\[【][^】\]]*\b(?:\d+_)?(?:step_\d+|fix_|reverify|delivery_retry|planner|summary|orchestrator)\w*[^】\]]*[\]】]/u;

/** 验证节点的结论标记：属于内部证据，不进用户答案 */
const VERIFY_MARKER = /\s*\[VERIFY_(?:PASSED|FAILED)\]\s*/gu;

interface BannerPrefixStrip {
  rest: string;
  sawPrefix: boolean;
  prefixes: string[];
}

function stripBannerPrefixes(line: string): BannerPrefixStrip {
  let rest = line;
  const prefixes: string[] = [];
  for (;;) {
    const prefix = BANNER_PREFIXES.find((candidate) => rest.startsWith(candidate));
    if (!prefix) break;
    prefixes.push(prefix);
    // 去掉变体选择符与零宽连接符，避免 "⚠️" 被误判成 "⚠" 残留
    rest = rest.slice(prefix.length).replace(/^[\uFE0F\u200D\uFE0E\s]+/u, "");
  }
  return { rest, sawPrefix: prefixes.length > 0, prefixes };
}

/**
 * 把节点产出清洗成可直接展示的答案正文。
 * 保留 Markdown 结构（代码块内不做任何清洗），只剔除编排元信息与装饰。
 */
export function sanitizeFinalAnswer(raw: string | undefined | null): string {
  if (!raw) return "";
  const source = String(raw).replace(/\r\n?/gu, "\n");
  const kept: string[] = [];
  let fenced = false;
  let droppedPrev = false;
  for (const line of source.split("\n")) {
    const trimmed = line.trim();
    if (/^```/u.test(trimmed)) {
      fenced = !fenced;
      droppedPrev = false;
      kept.push(line.replace(/\s+$/u, ""));
      continue;
    }
    if (fenced) {
      kept.push(line.replace(/\s+$/u, ""));
      continue;
    }
    if (!trimmed) {
      droppedPrev = false;
      kept.push("");
      continue;
    }
    const cleaned = trimmed.replace(VERIFY_MARKER, " ").trim();
    const { rest, sawPrefix, prefixes } = stripBannerPrefixes(cleaned);
    const bracketed = /^[\[【]/u.test(rest);
    const isBanner =
      (INTERNAL_BANNER_KEYWORDS.test(rest) && (bracketed || sawPrefix)) ||
      EVENT_TOKEN_LINE.test(rest) ||
      (NODE_ID_TAG.test(rest) && (bracketed || sawPrefix)) ||
      (droppedPrev && prefixes.some((prefix) => BANNER_CONTINUATION_PREFIXES.includes(prefix)));
    if (isBanner) {
      droppedPrev = true;
      continue;
    }
    droppedPrev = false;
    // 去掉行首装饰 emoji 后，答案里不再出现 H1（Codex 答案层级从 ## 起）
    const body = (sawPrefix ? rest : cleaned).replace(/^#\s+\S/u, (match) => `#${match}`).replace(/\s+$/u, "");
    kept.push(body);
  }
  return kept
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function completedNodes(nodes: readonly FinalAnswerNode[]): FinalAnswerNode[] {
  return nodes.filter((node) => node.status === "completed");
}

/** 节点是否是本轮「收口」候选：优先非验证节点，再优先没有下游依赖的叶子节点 */
function terminalCandidates<T extends { node: FinalAnswerNode }>(
  entries: readonly T[],
  completed: readonly FinalAnswerNode[]
): readonly T[] {
  const work: readonly T[] = entries.filter((entry) => !entry.node.isVerificationStep);
  const pool: readonly T[] = work.length > 0 ? work : entries;
  const leaves = pool.filter(
    (entry) => !completed.some((other) => other.id !== entry.node.id && other.dependsOn.includes(entry.node.id))
  );
  return leaves.length > 0 ? leaves : pool;
}

/**
 * 收口本轮唯一一份最终答案。
 * - 单节点：就是该节点最后一步的正文；
 * - 多节点：取「收口节点」（非验证、无下游依赖、最后完成的那个）的正文，不拼接全部节点输出；
 * - 全部节点都没有干净正文时，才回退到最后一个节点输出的清洗结果。
 */
export function composeFinalAnswer(nodes: readonly FinalAnswerNode[]): FinalAnswerResult {
  const completed = completedNodes(nodes);
  const answerText = (node: FinalAnswerNode): string =>
    sanitizeFinalAnswer(
      (node.requestedUserInput || node.clarification ? node.askedQuestionsText : undefined) ?? node.deliverable ?? ""
    );
  const withAnswer = completed
    .map((node) => ({ node, text: answerText(node) }))
    .filter((entry) => entry.text.length > 0);
  const chosenAnswer = terminalCandidates(withAnswer, completed).at(-1);
  if (chosenAnswer) return { finalAnswer: chosenAnswer.text, sourceNodeId: chosenAnswer.node.id };

  const withOutput = completed
    .map((node) => ({ node, text: sanitizeFinalAnswer(node.output ?? "") }))
    .filter((entry) => entry.text.length > 0);
  const chosenOutput = terminalCandidates(withOutput, completed).at(-1);
  if (chosenOutput) return { finalAnswer: chosenOutput.text, sourceNodeId: chosenOutput.node.id };

  return { finalAnswer: "" };
}
