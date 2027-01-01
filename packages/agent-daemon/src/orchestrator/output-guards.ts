/**
 * 节点产出质量判定：任务节点「跑完了」不等于「交付了」。
 *
 * 典型事故：模型在 maxSteps 内一直在调工具，最后一步仍是 tool-calls（AI SDK 的
 * finishReason = "tool-calls"），流正常结束但没有任何结论文本；旧实现只看是否抛错，
 * 于是把这种节点标成 completed，用户端只看到「✅ 节点完成」却没有任何回答。
 * 这里把「空产出 / 只有开场白 / 被步数或长度截断」显式判定为未完成，交给编排器收尾。
 */

/** 模型只回了一句「我准备开始…」式开场白就停止（未调用工具、无实际结论）的识别 */
export function isIntroOnlyOutput(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 200) return false;
  // A discourse marker ("First", "首先") says nothing about whether the answer
  // is complete. Only continue a short, unambiguous announcement of future work.
  // Never reinterpret a second sentence, code block, link or conclusion as a preface.
  const body = t.replace(/[。.！!…]+$/u, "");
  if (/[\n！？?。；;：:]|\.\s|[，,]\s*(?:结论|建议|原因|已|发现|结果)|(?:完成了|已经|发现了|查到)|\b(?:was|found)\b/iu.test(body)) return false;
  return /^(?:首先[，,]?\s*)?(?:我(?:将|会|需要)?先|我来|让我)(?:先)?(?:看|查|读|检查|分析|了解|梳理|定位|熟悉|摸清|确认|搜索|检索|浏览|处理|开始|修改|修复|实现|跑|运行|测试|验证|对比|核实|探[索查])/u.test(body)
    || /^(?:First,?\s+)?(?:I'll|I will|Let me|Now I(?:'ll| will))\s+(?:first\s+)?(?:start|begin|check|inspect|review|look|read|find|search|explore|analy[sz]e|investigate|implement|fix|run|test|verify|examine|trace)\b/i.test(body);
}

export type NodeOutputProblem = "empty" | "intro-only" | "step-limit" | "length" | "content-filter" | "interrupted";

export interface NodeOutputAssessment {
  ok: boolean;
  problem?: NodeOutputProblem;
}

/**
 * 判定节点本轮产出是否可交付。
 * - finishReason = "tool-calls"：步数耗尽时仍想调工具，没有最终结论；
 * - finishReason = "length"：被输出 token 上限截断；
 * - 文本为空或只有开场白：无论是否调用过工具，都不能算完成。
 */
export function assessNodeOutput(
  text: string,
  options: { finishReason?: string } = {}
): NodeOutputAssessment {
  const trimmed = text.trim();
  const finishReason = options.finishReason;
  if (!trimmed) {
    return { ok: false, problem: finishReason === "tool-calls" ? "step-limit" : "empty" };
  }
  if (finishReason === "tool-calls") return { ok: false, problem: "step-limit" };
  if (finishReason === "length") return { ok: false, problem: "length" };
  if (finishReason === "content-filter") return { ok: false, problem: "content-filter" };
  if (finishReason !== undefined && finishReason !== "stop") return { ok: false, problem: "interrupted" };
  if (isIntroOnlyOutput(trimmed)) return { ok: false, problem: "intro-only" };
  return { ok: true };
}

/** 给用户看的失败原因，明确「不是没跑，而是没跑完」。 */
export function describeNodeOutputProblem(problem: NodeOutputProblem): string {
  switch (problem) {
    case "step-limit":
      return "模型在工具调用步数上限内没有产出最终结论（最后一步仍在调用工具）";
    case "length":
      return "模型输出被长度上限截断，没有产出最终结论";
    case "interrupted":
      return "模型流没有完成信号，任务可能中途断开";
    case "content-filter":
      return "模型输出被内容过滤中断，没有产出完整结论";
    case "intro-only":
      return "模型只输出了开场白就停止，没有产出实际内容";
    case "empty":
      return "模型没有返回任何内容";
  }
}

/**
 * 工具执行记录摘录：收尾阶段把它作为证据交给模型，避免「工具结果丢失后从头再来」。
 * 只保留最近若干条并按字符预算截断，防止上下文爆炸。
 */
export function buildToolTranscript(
  entries: Array<{ toolName: string; output: string }>,
  options: { maxEntryChars?: number; maxTotalChars?: number } = {}
): string {
  const maxEntryChars = options.maxEntryChars ?? 2_000;
  const maxTotalChars = options.maxTotalChars ?? 40_000;
  const lines: string[] = [];
  let used = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    const body = entry.output.length > maxEntryChars
      ? `${entry.output.slice(0, maxEntryChars)}\n…（已截断，原长 ${entry.output.length} 字符）`
      : entry.output;
    const block = `### ${entry.toolName}\n${body}`;
    if (used + block.length > maxTotalChars) break;
    lines.unshift(block);
    used += block.length;
  }
  return lines.join("\n\n");
}

export interface NoChangeCandidateNode {
  id?: string;
  status: string;
  output?: string;
  deliverable?: string;
  /** 该节点实际是否具备工作区写入能力；只读专家/只读沙箱/noWrite 节点为 false。 */
  canWriteWorkspace?: boolean;
  toolEventsObservable?: boolean;
  toolLedger?: Array<{
    toolName: string;
    status: string;
    workspaceWriteApplied?: boolean;
  }>;
}

export type NoChangeDeliveryDecision = "allow" | "retry" | "reject";

export interface NoChangeDeliveryVerdict {
  decision: NoChangeDeliveryDecision;
  reason:
    | "empty-nodes"
    | "incomplete-node"
    | "read-only-scope"
    | "coordination-yield"
    | "grounded-inspection"
    | "opaque-tool-events"
    | "write-failed"
    | "no-observed-inspection"
    | "shell-only-no-change"
    | "unexecuted-plan"
    | "false-edit-claim"
    | "stalling-question"
    | "hollow-completion";
}

const SOURCE_INSPECTION_TOOL_NAMES = new Set([
  "fs.readFile",
  "fs.readFiles",
  "fs.listDir",
  "fs.searchCode",
  "fs.glob",
  "git.status",
  "git.diff",
  "git.fileDiff",
  "git.log",
  "git.show",
  "group.readSource",
  "group.boardStatus",
  "history.readRound",
  "agent.readHandoff",
  "workflow.readHandoff",
  "attachment.read",
  "web.fetch",
  "web.search",
  "browser.fetch",
  "browser.search",
  "skill.host.read",
  "skill.host.readResource",
  "collab.listBots",
  "collab.listHosts"
]);

const WRITE_TOOL_NAMES = new Set([
  "fs.editFile",
  "fs.writeFile",
  "fs.writeAsset"
]);

const COORDINATION_TOOL_NAMES = new Set([
  "collab.createGate",
  "collab.askBot",
  "collab.replyMail",
  "collab.postStatus",
  "group.publishTask",
  "group.createTask",
  "group.report",
  "group.completeTask",
  "agent.publishTask"
]);

function isSourceInspectionToolName(normalized: string): boolean {
  return SOURCE_INSPECTION_TOOL_NAMES.has(normalized) || normalized.startsWith("mcp.");
}

const FALSE_EDIT_CLAIM_RE =
  /(?<![未没有并未尚未不曾无需不需要])(?:已完成(?:全部|本轮)?(?:代码)?(?:修改|修复|重构|改动|改造)|已(?:修改|重写|新增|更新)了?(?:以下|相关)?文件)|\b(?:modified|updated|edited) the following files\b|\bmodified files?:/i;

const STALLING_CONFIRMATION_RE =
  /(?:(?:是否|要(?:不要)?|需要|可以|能否)我?(?:按|根据|继续|现在|直接)?[^。\n]{0,28}(?:修改|改动|执行|实现|修复|继续|开始|动手|推进|应用|重构|改代码|写代码)[吗嘛]?[？?]|(?:should i|shall i|would you like me to|do you want me to)\s+[^.\n]{0,60}(?:proceed|apply|edit|modify|fix|implement|make (?:the |these )?changes?)\??)\s*$/i;

const HOLLOW_COMPLETION_RE =
  /^(?:已(?:经)?(?:完成|处理|解决|搞定|结束|修改|修复)(?:了)?|完成了?|搞定了?|好的|ok|done|completed|finished|all set)[。！!.~\s]*$/i;

const GROUNDED_NO_CHANGE_JUSTIFICATION_RE =
  /(?:无需修改|不需要修改|无需改动|已满足需求|已经满足|没有修改文件|只读核查|只读沙箱|权限不足|缺少权限|无法写入|被阻塞|blocked by|already (?:satisfied|implemented|fixed|up to date)|no (?:code )?changes? (?:needed|required)|\[VERIFY_PASSED\])/i;

// A concrete file edit cannot be attested by a read, a plan, or a marker.
// The only no-diff exception is an inspected, already-satisfied target.
const ALREADY_SATISFIED = /(?:原本|本来|原先|修改前|此前|当前|现有|原文件|文件中).{0,48}(?:已(?:经)?(?:是|为|有|包含|实现|满足|符合)|就(?:是|有)|无需(?:再)?(?:修改|改动))|(?:无需(?:再)?(?:修改|改动)|不需要(?:再)?修改|已(?:经)?满足需求|already (?:satisfied|implemented|fixed|up to date|matches)|no (?:code )?changes? (?:needed|required))/iu;

const UNEXECUTED_PLAN_RE =
  /(?:建议(?:按以下|通过以下|先)?(?:步骤)?(?:修改|修复|重构|改造|调整|处理)|(?:修复|修改|改造|实现)方案(?:如下|建议)|下一步(?:需要|建议)(?:修改|修复|实现|写入|生成)|可以(?:通过)?(?:修改|编辑|新增)以下文件|\b(?:recommended fix|proposed changes?|suggested next steps?|plan to modify)\b)/i;

/**
 * Codex 对齐的无改动交付判定（结构化 verdict）：
 * 1) 只读执行域（read-only-scope）：本轮所有节点均无工作区写入能力，天然不要求文件改动；
 * 2) 协作挂起（coordination-yield）：已成功调用决策门/跨 Bot 协作/任务板派发工具且无失败写入；
 * 3) 有据核查结案（grounded-inspection）：工具事件可观测、存在源码/结构化核查回执（而非仅空转 Shell 命令）、
 *    无失败写入、未虚报修改、未以未执行的方案/停滞反问收尾；
 * 4) 仅运行终端命令却无改动，或输出未执行的修改方案时，交由调用方重试一次或显式拒收，绝不假完成。
 */
export function assessNoChangeDelivery(nodes: NoChangeCandidateNode[], explicitEdit = false): NoChangeDeliveryVerdict {
  if (nodes.length === 0) return { decision: "reject", reason: "empty-nodes" };
  if (nodes.some((node) => node.status !== "completed")) {
    return { decision: "reject", reason: "incomplete-node" };
  }
  if (!explicitEdit && nodes.every((node) => node.canWriteWorkspace === false)) {
    return { decision: "allow", reason: "read-only-scope" };
  }

  let hasObservedSourceInspection = false;
  let hasContentRead = false;
  let hasObservedShellCommand = false;
  let hasCoordinationYield = false;
  let hasFailedWrite = false;
  for (const node of nodes) {
    if (node.toolEventsObservable === false) {
      return { decision: "reject", reason: "opaque-tool-events" };
    }
    for (const entry of node.toolLedger ?? []) {
      const normalized = entry.toolName.replaceAll("_", ".");
      if (WRITE_TOOL_NAMES.has(normalized) && entry.status !== "ok") {
        hasFailedWrite = true;
      }
      if (isSourceInspectionToolName(normalized) && entry.status === "ok") {
        hasObservedSourceInspection = true;
        if (/^(?:fs\.readFiles?|git\.(?:diff|fileDiff))$/u.test(normalized)) hasContentRead = true;
      }
      if (normalized === "pty.execCommand" && entry.status === "ok") {
        hasObservedShellCommand = true;
      }
      if (COORDINATION_TOOL_NAMES.has(normalized) && entry.status === "ok") {
        hasCoordinationYield = true;
      }
    }
  }
  if (hasFailedWrite) return { decision: "reject", reason: "write-failed" };
  if (hasCoordinationYield) return { decision: "allow", reason: "coordination-yield" };

  const lastNode = nodes[nodes.length - 1];
  const verdictNodes = lastNode?.id?.includes("delivery_retry") ? [lastNode] : nodes;
  const combined = verdictNodes
    .map((n) => (n.deliverable ?? n.output ?? "").trim())
    .filter(Boolean)
    .join("\n");

  if (!combined || HOLLOW_COMPLETION_RE.test(combined)) {
    return { decision: "retry", reason: "hollow-completion" };
  }
  if (FALSE_EDIT_CLAIM_RE.test(combined)) {
    return { decision: "retry", reason: "false-edit-claim" };
  }
  if (explicitEdit && (!hasContentRead || !ALREADY_SATISFIED.test(combined))) {
    return { decision: "retry", reason: "false-edit-claim" };
  }
  if (!hasObservedSourceInspection && !hasObservedShellCommand) {
    return { decision: "retry", reason: "no-observed-inspection" };
  }
  if (STALLING_CONFIRMATION_RE.test(combined)) {
    return { decision: "retry", reason: "stalling-question" };
  }
  const hasJustification = GROUNDED_NO_CHANGE_JUSTIFICATION_RE.test(combined);
  if (!hasJustification && UNEXECUTED_PLAN_RE.test(combined)) {
    return { decision: "retry", reason: "unexecuted-plan" };
  }
  if (!hasObservedSourceInspection && hasObservedShellCommand && !hasJustification) {
    return { decision: "retry", reason: "shell-only-no-change" };
  }
  return { decision: "allow", reason: "grounded-inspection" };
}

/** 兼容入口：返回本轮 0 文件改动是否满足 Codex 对齐的核验放行条件。 */
export function isVerifiedNoChangeCompletion(nodes: NoChangeCandidateNode[]): boolean {
  return assessNoChangeDelivery(nodes).decision === "allow";
}
