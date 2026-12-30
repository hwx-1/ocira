import { stripQuotedAndCode } from "./sanitize.js";

/** Only route a short, explicit shell action directly. Quoted logs, extra goals,
 * approvals, role selection and execution constraints are handled by the caller. */
export function singleTerminalCommand(raw: string): string | undefined {
  const text = raw.trim();
  if (text.length > 200 || /[\n\r;&|]|\b(?:then|and|afterwards)\b/iu.test(text)) return;
  const match = /^(?:(?:请|帮我|直接|只需|只要|只|麻烦)\s*)*(?:执行|运行|跑一下|run\b|execute\b)\s*(?:下|一下)?\s*(?:命令|command\b)?\s*[：:]?\s*\x60?([a-zA-Z_./][\w./+-]*(?:\s+[\w./:@=+-]+)*)\x60?(?:[，,]\s*(?:让|使|并确认|并查看|并报告|并返回|并给出|并告诉我)[^。！？?，,]{1,72})?[。.!！]?$/iu.exec(text);
  if (!match || /^(?:mcp|workflow|test suite|tests|command|script|the|all|a|an)\b/iu.test(match[1])) return;
  return match[1].trim();
}

/** Configuring a default and observing it from a fresh session are separate
 * operations. Store the independent check so a retry never re-runs the setter. */
export function freshSessionCondition(raw: string): string | undefined {
  const condition = raw.split(/[，,]/u)[1]?.trim();
  if (condition && /(?:新(?:开|的|建|开一个)?\s*(?:终端|会话|shell)|(?:fresh|new)\s+(?:terminal|session|shell))/iu.test(condition)) {
    return condition;
  }
}

/** Bind only an explicit action to its own step, never the report about it.
 * The user's text and the step must agree on a single unambiguous invocation. */
export function commandForStep(request: string, title: string, instruction: string): string | undefined {
  if (!/^(?:在.{0,14}?(?:中|下))?(?:仅|只|直接)?(?:执行|运行|调用|核验|验证|检查|run\b|execute\b|verify\b)/iu.test(title.trim())) return;
  const candidates = new Set<string>();
  const actions = /(?:执行|运行|调用|\brun\b|\bexecute\b)\s*(?:命令|脚本)?\s*[:：]?\s*\x60?([a-zA-Z_./][\w./+-]*(?:[ \t]+(?!and\b|then\b|after\b)[\w./:@=+-]+)*)/giu;
  const text = stripQuotedAndCode(request);
  for (const match of text.matchAll(actions)) {
    const lead = text.slice(Math.max(0, match.index - 22), match.index);
    if (/(?:不要|禁止|不|勿|无需|避免|不得|\b(?:not|never|avoid|don't))[^。！？,，\n]*$/iu.test(lead)) continue;
    const command = singleTerminalCommand("执行 " + match[1]);
    if (!command || !instruction.includes(command) && !title.includes(command)) continue;
    const bin = command.split(/\s+/u)[0].replace(/^\.\//u, "");
    if (title.includes(bin) || instruction.trim().startsWith(match[0]) || singleTerminalCommand(instruction) === command) {
      candidates.add(command);
    }
  }
  if (candidates.size === 1) return [...candidates][0];
}

/** A pasted terminal session ending at an empty prompt is diagnostic input.
 * Commands printed in the transcript do not constitute a new execution request. */
export function terminalFailureTranscript(raw: string): boolean {
  const lines = raw.trim().split(/\r?\n/u);
  if (lines.length < 3) return false;
  const prompt = /^(?:[➜❯]\s+|(?:\S+@\S+[: ]\S*\s*)?[$%]\s*|PS [^>\r\n]+>\s*)/u;
  if (!prompt.test(lines[0])) return false;
  const last = lines.at(-1)!.trim();
  const bare = /^(?:[➜❯]\s+\S+(?:\s+git:\([^)]+\)(?:\s+✗)?)?|[➜❯]|(?:\S+@\S+[: ]\S*\s*)?[$%]|PS [^>\r\n]+>)$/u;
  return bare.test(last) && /(?:\b(?:error|failed|unauthorized|forbidden|not found)\b|ERR_[A-Z_]+|错误|失败)/iu.test(raw);
}

const CODE_CHECK = /(?:单元测试|集成测试|回归(?:测试|验证)?|类型检查|构建|编译|静态(?:审|核|分析)|代码(?:检查|验证|审查|审计)|运行测试|跑测试|\b(?:tests?|build|type-?check|lint|pytest|tsc|vitest|jest|compile|audit|checkstyle)\b)/iu;
const OPERATION = /(?:终端|环境变量|环境配置|运行环境|安装|依赖包|可执行文件|默认版本|登录状态|服务状态|连通性|健康检查|服务可用|端口|退出码|版本号|命令行|命令输出|命令结果|(?:验证|核对|检查|确认).{0,24}版本|\b(?:shell|cli|version|install|environment|runtime|endpoint|connectivity|health|login|status code|exit code)\b)/iu;

/** An ambiguous verifier remains a code check. A runtime receipt must never
 * satisfy code acceptance, even when the planner incorrectly labels the step. */
export function operationVerification(instruction: string, requested?: "operation" | "code"): boolean {
  return requested !== "code" && !CODE_CHECK.test(instruction) &&
    (requested === "operation" || OPERATION.test(instruction) || /(?:^|\s)(?:-v|--version)(?=\s|$|[。；;，,])/iu.test(instruction));
}
