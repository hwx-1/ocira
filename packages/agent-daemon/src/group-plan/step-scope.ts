import { assignmentText } from "./instruction.js";
import { withoutNegatedWrites } from "../delivery/contract.js";
import { analyzeConstraints, NO_TERMINAL_RE } from "../intent/constraints.js";
import { environmentStep } from "./environment.js";

/** Resolve the work requested by a step rather than action words in a title
 * like "前端实现规范盘点". Callers must check explicit file outputs first.
 * Use the same classification when a legacy failed step is resumed. */
export function readOnlyAssignment(title: string, instruction: string) {
  const work = assignmentText(instruction);
  const source = title + "\n" + work;
  const { noWrite, noTools, phasedWrite } = analyzeConstraints(source);
  const terminalForbidden = noTools || NO_TERMINAL_RE.test(source);
  if (!terminalForbidden && environmentStep(title, instruction)) return { kind: "verify", recovery: "environment" } as const;
  const affirmative = withoutNegatedWrites(source);
  const noFiles = /(?:不|勿)(?:再|直接|实际)?(?:修改|更改|改动|写入|编辑|变更|改|写)(?:任何|现有|项目|仓库|业务|源|本地|配置)*(?:文件|代码|源码|项目|仓库)(?=$|[\s，,。；;！!、])|不落盘|只读(?:盘点|阅读|查看|调研|梳理|复核)|仅(?:需|作)?(?:文字|口头)(?:交付|回复|报告)/iu.test(source);
  const inspection = /(?:盘点|审查|复核|梳理|阅读|调研|评审|核查|审计|检查|研读|总结|分析|解读|核对|说明|排查|诊断|验收|汇总|确认|审阅|建议|索引|只读|read[- ]only|\b(?:review|audit|analy[sz]e|inspect|summari[sz]e)\b)/iu;
  if (!(noWrite || noFiles)) return;
  // A read-only *phase*, a narrow exclusion, or an additional artifact must
  // never remove the commit requirement from an implementation task.
  if (/(?:新建|新增|修改|编辑|改动|调整|更新|创建|编写|删除|生成|补充|添加|保存|写入|落盘|改写)[^，。；\n]{0,32}(?:\.[a-z0-9]{1,10}\b|文件|代码|源码|组件|脚本|配置|文档|测试|补丁|布局|页面|功能|接口|设计稿|原型|规范|变量|令牌)|(?:交付|产出|输出|绘制|制作)[^，。；\n]{0,24}(?:设计稿|交互原型|原型|线框图|设计规范|规范文档|设计包|交付包|PRD|RFC|架构文档|接口契约|SVG|Tokens|设计变量)|(?:^|[，,。；;\n]|随后|之后|接着|然后|并|再)\s*(?:请)?(?:修复|重构|实现|开发|改造)(?!方案|建议|规范|思路|计划|依据|说明|约束|方式|路径)|必交文件：|提交到仓库|git\s+commit|\b(?:edit|create|modify|write|update|add|commit|implement|fix|refactor)\b/iu.test(affirmative)) return;
  const command = !terminalForbidden && /(?:执行|运行|启动|跑一下|跑一遍)\s*(?:现有|已有|本地|项目|验证)?\s*(?:检查|测试|命令|程序|构建|脚本|终端|[a-z./])|\b(?:run|execute)\s+(?:the\s+)?(?:tests?|commands?|[.\/]|pnpm|npm|cargo|python|node)\b/iu.test(affirmative);
  if (!command && (phasedWrite || !inspection.test(source))) return;
  return { kind: command ? "verify" : "analysis", recovery: "delivery" } as const;
}
