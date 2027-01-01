import type { PlannedDagNode } from "@myagent/protocol-sdk";
import { stripQuotedAndCode } from "./sanitize.js";
import { READ_ONLY_RE } from "./constraints.js";
import { isValidationCommand } from "../terminal/validation-command.js";
import { operationVerification, sessionProbeStep, singleTerminalCommand } from "./terminal-request.js";

/** Choose the evidence required by a step before exposing tools. The title
 * often carries the entire objective. Explicit execution takes precedence
 * over a review or summary mentioned in the same step. */
const REVIEW = /(?:只读|仅|只做|只进行|静态)(?:做|进行|通过|只读|静态|代码|源码|人工|阅读|\s)*(?:核[查验对]|检查|审[核查计阅]|评审|分析|复核|查看|比对)|(?:源码|代码|差异|变更|改动)(?:审[查阅计]|评审|走查|复核)|(?:审查|审核|评审|审阅|复核|核对|检查)(?:代码|源码|差异|改动|实现|文档格式|文件内容)|\b(?:static[- ](?:only|review|analysis|audit)|read[- ]only (?:audit|review)|code review|review (?:the )?(?:code|diff|changes))\b/iu;
// In "review the npm test script" the command is the subject of the
// review. Require an action before changing an explicit read-only objective.
const EXECUTE = /(?:运行|执行|跑|实测|启动|安装|部署)(?!静态|只读|代码审|源码审|结果|记录|情况|日志|状态|报告|摘要|输出)|(?:并且?|再|然后|需要|实际|同时|进行|完成)(?:单元测试|集成测试|回归测试|类型检查|编译|构建)|\b(?:run|execute|retest|and (?:test|compile|build|lint))\b/iu;
const CHECK = /(?:单元|集成|端到端|回归|自动化|功能)测试|类型检查|编译|构建|命令行|终端|\b(?:tests?|compile|build|type-?check|lint|pytest|tsc|vitest|jest|eslint|pnpm|npm|cargo|xcodebuild|shell|cli)\b/iu;
const STATIC_SCOPE = /静态|\b(?:static|review only)\b/iu;
const NEGATED_EXECUTION = /(?:不(?:再|要|得)?|无需|禁止|勿|避免)(?:实际|重新|重复)?(?:运行|执行|跑|调用|使用)?\s*(?:任何|额外|新的|项目|单元|集成|回归|自动化|终端|测试)*(?:测试|命令|终端|脚本|构建|编译|类型检查|运行|执行)|\b(?:without|do not|don't|no)\s+(?:(?:run(?:ning)?|execut(?:e|ing))\s+)?(?:the\s+)?(?:tests?|build|commands?|shell|terminal)\b/giu;
const REPORT = /^(?:最终|最后|综合|交叉|交付|整理并)?(?:汇总|汇报|归纳|总结|输出结论|整理结论|核对内容|内容核对|核算|计算|生成报告|撰写报告|整理报告|整合结果|交付报告)|\b(?:summari[sz]e|synthesis|final report|consolidate|calculate)\b/iu;
const ACTION = /(?:修改|修复|更新|重构|实现|写入|创建|落盘|提交|推送|联网|浏览器|调用|验证版本|端口|连通性|健康检查|\b(?:commit|push|deploy|install|write|edit|create|implement|browser|mcp)\b)/iu;

function positiveRequirements(text: string) {
  return text.replace(NEGATED_EXECUTION, "")
    .replace(/\b(?:pnpm|npm|bun|yarn)\s+run\s+[\w:.-]+(?=\s*(?:的?(?:脚本|配置|定义)|script\b))/giu, "")
    .replace(/不(?:得)?声称(?:已)?(?:执行|运行)过?(?:命令|测试)/gu, "");
}

const WORKSPACE_DIFF = /未暂存的?\s*(?:git\s*)?(?:修改|改动|差异|变更|变化|diff)|(?:工作[树区]|git)\s*(?:的\s*)?(?:差异|修改前后|变更对比)|\bunstaged (?:changes|diff)\b|\bgit[ _.-]+diff\b/iu;
const OTHER_REVISION = /已暂存|暂存区的|历史提交|--(?:cached|staged|no-index)\b|\bstaged (?:changes|diff)\b|\bgit\s+diff\s+(?:HEAD\b|[a-f\d]{7,40}\b|\S+\.\.\.?)/iu;
const DIFF_HELP_OR_EXCLUSION = /(?:不(?:要|用|必|得)?|禁止|无需|如何|怎么|什么是|解释(?:一下)?|do not|how to|what is)\s*(?:查看|检查|读取|调用|使用|执行|运行|use|run)?\s*(?:项目的?)?(?:未暂存|工作[树区]|git\b|git_diff)|\bgit\s+diff\s*(?:的?用法|怎么用|是什么)/iu;

/** git.diff compares the working tree to the index. Share its scope across
 * routing, tool selection and instructions without granting any permissions. */
export function needsWorkspaceDiff(raw: string) {
  const text = stripQuotedAndCode(raw);
  return WORKSPACE_DIFF.test(text) && !OTHER_REVISION.test(text) && !DIFF_HELP_OR_EXCLUSION.test(text);
}

export function staticVerificationOnly(text: string, kind?: PlannedDagNode["verificationKind"]) {
  if (kind === "operation") return false;
  const requirements = positiveRequirements(text);
  if (EXECUTE.test(requirements)) return false;
  if (kind !== "static" && !REVIEW.test(text)) return !CHECK.test(requirements) && needsWorkspaceDiff(text);
  return kind === "static" || STATIC_SCOPE.test(text) || READ_ONLY_RE.test(text) || !CHECK.test(requirements);
}

// Existing outputs can name the actions that produced them. Remove only
// the noun describing an outcome, leaving any fresh instruction intact.
const RESULT_NOUN = /(?:(?:静态|源码|代码)?(?:审查|审计|核查)|修改|修复|更新|变更|(?:单元|集成|回归)?测试|构建|编译|类型检查)(?:内容|清单|情况|记录|结果|报告|日志|输出)|\b(?:test|build|lint|review) (?:results?|logs?|output|report)\b/giu;
const PAST_CHANGE = /(?:上游|本轮|本次|上一?步|已完成|之前|此前)(?:的)?(?:修改|修复|更新|变更)(?=的|[，,、。；;\s]|$)/gu;

function contentOnlyStep(title: string, instruction: string, original?: string) {
  if (!REPORT.test(title.trim())) return false;
  const text = positiveRequirements([title, instruction, original].filter(Boolean).join("\n"));
  if (EXECUTE.test(text)) return false;
  const remaining = text.replace(RESULT_NOUN, "").replace(PAST_CHANGE, "");
  return !REVIEW.test(remaining) && !ACTION.test(remaining) && !CHECK.test(remaining);
}

const VERSION = /(?:默认版本|版本号|(?:检查|确认|核对|验证|查询|实测|查看).{0,20}版本|(?:^|\s)(?:-v|--version)\b|\b(?:check|verify|show) .{0,24}version\b)/iu;
const TEST_REQUEST = /(?:运行|执行|跑|实际验证|进行|完成).{0,12}(?:测试|构建|编译|类型检查|回归|检查命令)|\b(?:pnpm|npm|yarn|bun|cargo|go|node|run)\s+(?:run\s+)?(?:--)?(?:tests?|build|lint|typecheck|check)\b/iu;

/** A single verifier must honor a requested real check even when the
 * planner proposed only reading code. Never add that obligation to every
 * stage of a multi-step task or derive it from unrelated project context. */
export function verificationObjective(node: PlannedDagNode, request?: string) {
  if (!node.isVerificationStep) return;
  const original = request && stripQuotedAndCode(request);
  const command = original && singleTerminalCommand(original);
  const text = node.title + "\n" + node.instruction;
  if (!node.writePaths?.length) {
    const review = staticVerificationOnly(text, node.verificationKind);
    const report = contentOnlyStep(node.title, node.instruction);
    if (original) {
      const userReview = staticVerificationOnly(original);
      const mustExecute = command && isValidationCommand(command) ||
        !userReview && TEST_REQUEST.test(positiveRequirements(original));
      if (mustExecute && (review || report)) return "requested";
      if (userReview && (READ_ONLY_RE.test(original) || STATIC_SCOPE.test(original)) &&
          !review && !operationVerification(text)) return "requestedReview";
    }
    if (report && (!original || contentOnlyStep(node.title, node.instruction, original))) return "report";
    if (review) return "static";
  }
  const runtime = sessionProbeStep(text) || VERSION.test(text) && operationVerification(text);
  if (runtime || (node.verificationKind !== "static" && operationVerification(text, node.verificationKind))) return "operation";
  return "command";
}
