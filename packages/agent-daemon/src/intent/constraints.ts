/**
 * Single source of truth for extracting negative constraints (read-only,
 * no-write, no-terminal, no-delegation) and phased read-then-write semantics
 * from the real user turn text.
 *
 * Replaces duplicate, drifting regex definitions across prompt-intent,
 * tool-policy, tool-profile, and plan-routing.
 */

import { sanitizeUserTurn } from "./sanitize.js";
import { browserRequest } from "./browser.js";
import { terminalFailureTranscript } from "./terminal-request.js";

export interface TurnConstraints {
  browser: ReturnType<typeof browserRequest>;
  /** Explicitly limited to the supplied text, including no read-only tool calls. */
  noTools?: boolean;
  singleLineAnswer?: boolean;
  /** Workspace file mutations are prohibited for this turn. */
  noWrite: boolean;
  /** Shell / terminal / external side-effect commands are prohibited (implies noWrite -> noTerminal). */
  noTerminal: boolean;
  /** Spawning subagents / delegating parallel work is prohibited. */
  noDelegation: boolean;
  /** Request asks to analyze/inspect first and then edit/run in a later phase of the same turn. */
  phasedWrite: boolean;
  /** Global read-only turn (true only when not superseded by phasedWrite). */
  readOnly: boolean;
  /** Request is phrased as a pure informational question without an action clause. */
  questionOnly: boolean;
  /** Request asks only to diagnose/locate an issue and produce a plan/suggestion/repro. */
  diagnosisOnly: boolean;
}

export const READ_ONLY_RE = /(?:只读(?=$|[\s，,。；;！!]|(?:审查|排查|检查|核查|核对|分析|评审|审计|验收|模式))|(?:只|仅)(?:做|进行|给|输出)?(?:分析|定位|审查|审计|评审|核查|核对|排查|解释|讨论|建议|方案|计划|看看|提问)(?=$|[\s，,。；;！!])|\b(?:read[- ]only|(?:review|analy[sz]e|explain|plan)[ -]only)\b)/iu;

export const NO_WRITE_RE = /(?:(?:(?:不要|不许|不能|不需要|禁止|无需|先不|先别|暂不|不用|(?<!分)别|不得)(?:分别)?|部分别)(?:动手)?(?:修改|改动|更改|写入|编辑|实现|动手|改|写)(?:任何(?:文件|代码|项目)|文件|代码|项目)?(?=$|[\s，,。；;！!])|(?:仅供|只需|只做|仅做).{0,8}(?:修改|改动|更改|写入|实现|代码|执行|动手)?(?:参考|查看)|(?:不要|不许|不能|无需|不需要|禁止|不得|先不|先别|暂不|不用|(?<!分)别).{0,10}(?:动手)?(?:修改|改动|更改|写入|实现|动手|改|写)(?:任何)?(?:文件|代码|项目)|\b(?:do not|don't|without|never)\s+(?:modify|edit|write|change|implement)(?:\s+(?:any\s+)?(?:files?|code))?(?=$|[.!;,?\s]))/iu;

export const NO_TERMINAL_RE = /(?:(?:(?:不要|不需要|禁止|无需|先不|暂不|(?<!分)别|不得)(?:分别)?|部分别)(?:运行|执行|使用终端|调用命令)(?:任何(?:命令|脚本)|命令|终端命令)?(?=$|[\s，,。；;！!])|\b(?:do not|don't|without|never)\s+(?:run|execute|use (?:the )?(?:terminal|shell))(?:\s+(?:any\s+)?commands?)?(?=$|[.!;,?\s]))/iu;

export const NO_DELEGATION_RE = /(?:不(?:要|用|得|能)|禁止|无需|(?<!分)别)[^，。；！？,.;!?\n]{0,20}(?:并行|分工|派发|子智能体|子\s*agent)|\b(?:do not|don't|never|without)\s+(?:delegate|spawn)\b/iu;

// A named tool, a quoted example or a setup question is not a blanket veto.
const NO_TOOLS_RE = /(?:^|[，,。；;！!\n]\s*)(?:请)?(?:不要|禁止|不得|不许|无需|别)(?:使用|调用|执行|运行)(?:(?:任何|所有)?(?:终端)?(?:命令|脚本)(?:或|和|及|、))?(?:任何|所有)?工具(?=\s*(?:$|[，,。；;！!、\n]))|(?:^|[.,;!\n]\s*)(?:please\s+)?(?:do not|don't|never)\s+(?:use|call)\s+(?:any\s+)?tools\b(?=$|[.,;!\n])/iu;

/** Phased tasks like "先只读分析审批逻辑，随后修复代码并运行验证" are NOT global read-only bans. */
export const PHASED_EDIT_OR_RUN_RE = /(?:随后|然后|之后|接着|最后|顺便|再)\s*[,，]?\s*(?:(?!(?:不要|不许|不能|不需要|禁止|无需|不用|不得|不再|勿))[^，,。；;！？!?\n]){0,24}?(?:修改|修复|修好|实现|重构|改写|落实|改动|写入|运行|执行|验证|测试|typecheck|vitest|pytest|build)/iu;

/** Narrow scoping exclusions ("不要修改无关文件", "不要执行全量测试") restrict scope rather than banning all edits/commands. */
const SCOPED_EXCLUSION_RE = /(?:不要|不得|禁止|(?<!分)别|无需|不用)(?:修改|改动|更改|动|重构|运行|执行)(?:任何)?(?:无关|不相关|其他|其它|全量|全部|完整)的?(?:文件|代码|模块|功能|目录|测试|回归|套件|用例)/giu;

export const PURE_QUESTION_RE = /^(?:(?:请(?:问|帮我)?\s*)?(?:如何|怎么|为什么|能否解释|什么是)|(?:what|how|why)\b)/iu;

export const DIAGNOSIS_ONLY_RE = /^(?:请(?:先|你)?\s*)?(?:定位|排查).{0,60}(?:方案|建议|复现步骤)(?:\s|[。！!]|$)/u;

/** Strip narrow scope exclusions so "修复设置页，不要修改无关文件，不要执行全量测试" does not trigger global bans. */
function stripScopedExclusions(text: string): string {
  return text.replace(SCOPED_EXCLUSION_RE, " ");
}

/**
 * Derive immutable negative constraints strictly from the sanitized real user input.
 * Quoted logs, code blocks, and narrow scope exclusions never trigger global read-only locks.
 */
export function analyzeConstraints(raw: string): TurnConstraints {
  const sanitized = sanitizeUserTurn(raw);
  const text = sanitized.text;
  const browser = browserRequest(text);
  if (!text) {
    return {
      browser,
      noWrite: false,
      noTerminal: false,
      noDelegation: false,
      phasedWrite: false,
      readOnly: false,
      questionOnly: false,
      diagnosisOnly: false
    };
  }
  const effective = stripScopedExclusions(text);
  const diagnosticLog = !sanitized.isInlineEdit && terminalFailureTranscript(raw);
  const noTools = diagnosticLog || NO_TOOLS_RE.test(effective);
  if (noTools) {
    browser.intent = "none";
    browser.blocked = browser.noSearch = true;
    browser.lookup = false;
  }
  // A sequencing adverb only qualifies a positive action in its own clause.
  // "最后写上编号。不要修改文件" must never grant an edit or a command.
  const phasedWrite = !noTools && PHASED_EDIT_OR_RUN_RE.test(effective.replace(/(?:不要|不能|禁止|不得|不再|勿)再?/gu, "禁止"));
  const readOnly = READ_ONLY_RE.test(effective) && !phasedWrite;
  const noWrite = noTools || readOnly || (NO_WRITE_RE.test(effective) && !phasedWrite);
  const noTerminal = noWrite || NO_TERMINAL_RE.test(effective);
  const noDelegation = noTools || NO_DELEGATION_RE.test(effective);
  const questionOnly = diagnosticLog || PURE_QUESTION_RE.test(effective) && !phasedWrite;
  const diagnosisOnly = diagnosticLog || DIAGNOSIS_ONLY_RE.test(effective) && !phasedWrite;
  const singleLineAnswer = noTools && /(?:只|仅|就)(?:需|要)?(?:用|写|输出|回答|回复|返回)?(?:一|1)行|(?:答复|回复|答案|输出)(?:只需|仅限|限定为|限制在|用)(?:一|1)行|\b(?:in (?:a )?(?:single|one) line|one line only)\b/iu.test(effective);
  return { browser, ...(noTools && { noTools }), ...(singleLineAnswer && { singleLineAnswer }), noWrite, noTerminal, noDelegation, phasedWrite, readOnly, questionOnly, diagnosisOnly };
}

/** Narrow negative limits tuple matching ToolPolicy's historical shape. */
export function taskToolRestrictions(request: string): { noWrite: boolean; noTerminal: boolean } {
  const { noWrite, noTerminal } = analyzeConstraints(request);
  return { noWrite, noTerminal };
}

export interface NodeCapabilityNeeds {
  needsWrite: boolean;
  needsTerminal: boolean;
  explicitReadOnly: boolean;
}

const NODE_WRITE_RE = /(?:修改|修复|实现|编写|重构|新增|写入|落地|生成.{0,8}(?:文件|代码|文档)|\b(?:fix|implement|refactor|write|create|patch)\b)/iu;
const NODE_COMMAND_RE = /(?:运行|执行.{0,6}(?:命令|脚本|测试|构建|检查)|测试|构建|类型检查|安装依赖|跑一下|\b(?:run|test|build|typecheck|pnpm|npm|cargo)\b)/iu;
const NODE_REVIEW_ONLY_RE = /(?:代码评审|代码审查|评审|审阅|审查|审计|只读节点)/u;

/**
 * Unified node-level capability analyzer used by plan-routing to validate
 * planned nodes against expert capabilities and strip erroneous `writePaths: []`.
 */
export function analyzeNodeConstraints(nodeInstruction: string): NodeCapabilityNeeds {
  const sanitized = sanitizeUserTurn(nodeInstruction).text;
  const constraints = analyzeConstraints(sanitized);
  const explicitReadOnly = constraints.noWrite || constraints.noTerminal || /只读节点/u.test(sanitized);
  const reviewOnly = explicitReadOnly || (NODE_REVIEW_ONLY_RE.test(sanitized) && !constraints.phasedWrite);
  const hasWriteVerb = NODE_WRITE_RE.test(sanitized);
  const hasCommandVerb = NODE_COMMAND_RE.test(sanitized);
  return {
    needsWrite: hasWriteVerb && !reviewOnly,
    needsTerminal: hasCommandVerb && !reviewOnly,
    explicitReadOnly
  };
}
