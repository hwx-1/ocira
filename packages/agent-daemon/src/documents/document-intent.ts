import type { DocumentFormat } from "./generate.js";

export interface DocumentPlan {
  formats: DocumentFormat[];
  splitChapters: boolean;
  defaultTitle: string;
}

const FORMATS: [DocumentFormat, RegExp][] = [
  ["pdf", /\bpdf\b/iu],
  ["docx", /\b(?:docx|word)\b/iu],
  ["pptx", /\b(?:pptx?|powerpoint|slides?|slide deck)\b|幻灯片|演示文稿|汇报课件/iu],
  ["md", /\b(?:markdown|md)\b/iu]
];

const CREATE = /生成|制作|创建|整理成|梳理成|撰写|编写|写[一个份篇套好出]|做[一个份套成]|出[一个份套]|给我[一个份套]|给出一|产出|导出|输出|另存|转[换成为]|保存|留存|留[一个份下]|归档|发给我|下载|沉淀为|形成|需要一|来一|画一|绘制|\b(?:create|write|prepare|draft|make|generate|export|convert|save|download|deliver|produce|compile|put together|i need|give me)\b/iu;
const ORGANIZE = /整理|梳理|汇总|给出|帮我写|帮我做|从零(?:开始)?学习|(?:帮|带)我.{0,20}(?:入门|上手)|\b(?:organize|assemble)\b/iu;
const QUESTION = /^(?:请(?:问|告诉我|解释)?\s*)?(?:如何|怎么|怎样|为什么|什么是|能否解释|是否支持|解释|介绍一下|教我|\b(?:how|what|why|explain|does|is it possible)\b)|(?:怎么|如何|怎样)(?:才能|可以)?(?:生成|制作|创建|写|导出|转换|保存)|(?:支持|可以|能)(?:生成|导出|转换).{0,20}(?:吗|么)[？?。]?$/iu;
const FEATURE = /实现[，, ]*(?:可以|能够|自动)*(?:生成|导出|输出)|(?:实现|支持|添加|集成|开发|修复|调试|测试|优化|implement|support|debug|fix|test|build)[^，。\n]{0,45}(?:导出|生成|转换|下载|export|generat|convert|download)|(?:导出|生成|转换|下载).{0,12}(?:功能|接口|代码|组件|按钮|报错|失败|脚本|插件|工具|逻辑)(?!说明|文档|指南|报告|设计)|\b(?:export|generat\w*|convert\w*)\b.{0,28}\b(?:feature|api|button|library|script|function|code)\b/iu;
const PROJECT_EDIT = /(?:修改|更新|编辑|补充|完善|重写|写入|放到|保存到|存到|写到|放在|\b(?:update|edit|modify|save to)\b).{0,40}(?:[\w.-]+\.(?:md|docx|pptx?|pdf)\b|项目目录|仓库|docs\/)/iu;
const INLINE_ONLY = /(?:只|仅)(?:要|需|在|用|返回|输出|提供|给我?)?(?:聊天|对话|回复|纯文本|正文|文字|口头|贴出|在这里)|(?:在聊天|在对话|直接)(?:里|中)?(?:回答|回复|贴出)|\b(?:chat|text|inline)[ -]only\b/iu;
const NO_FILE = /(?:不要|不必|不需要|禁止|无需|不用|先不|暂不|(?<!分)别|不得|取消)[^，。；\n]{0,12}(?:文件|附件|文档|报告|设计稿|下载链接|落盘|导出|生成|保存|写入|PDF|Word|PPTX?|DOCX|Markdown)|\b(?:no (?:files?|attachments?|documents?|downloads?|exports?)\b|(?:do not|don't|never|without) (?:generat|creat|writ|export|sav|attach|download))/iu;

export function declinesDocuments(text: string): boolean {
  return INLINE_ONLY.test(text) || NO_FILE.test(text);
}

const SCENARIOS: [RegExp, DocumentFormat, string][] = [
  [/打印|印刷|分发|对外发布|发给客户|提交给客户|定稿|printable|print.ready|for distribution/iu, "pdf", "交付文档"],
  [/可编辑|会议纪要|会议记录|周报|月报|年报|合同草案|简历|申请书|投标书|formal report|meeting minutes|editable/iu, "docx", "工作文档"],
  [/设计(?:方案|文档|文件|说明|规范|稿)|架构(?:方案|说明|文档|图)|流程图|时序图|技术方案|需求(?:说明|文档|规格)|产品方案|\b(?:prd|rfc|design (?:doc(?:ument)?|spec(?:ification)?|brief)|architecture diagram)\b/iu, "md", "设计文档"],
  [/新人|新同事|入职|入门|上手|从零(?:开始)?学习|指南|手册|教程|学习资料|学习文档|培训材料|操作说明|交接|\b(?:onboarding|handbook|guide|tutorial|handoff|runbook)\b/iu, "md", "项目指南"],
  [/报告|研究综述|可行性分析|\breport\b/iu, "docx", "分析报告"],
  [/文档|留档|留存|归档|备忘录|复盘|知识库|可(?:下载|保存|保留)的?文件|保留文件|\b(?:documentation|document|memo)\b/iu, "md", "整理记录"]
];

/** Only call with the current user's own instruction. Never use retrieved context, past turns or model text. */
export function planDocuments(raw: string): DocumentPlan | undefined {
  const text = raw.replace(/(```|~~~)[\s\S]*?(?:\1|$)|^[ \t]*>.*$/gm, " ").trim();
  if (!text || declinesDocuments(text) || QUESTION.test(text) || FEATURE.test(text) || PROJECT_EDIT.test(text)) return;
  // Input formats and output formats can differ, e.g. "把 PDF 转成 Word".
  const destination = text.split(/(?:另存为?|导出为|转(?:换)?[成为]|整理成|汇总成|梳理成|\b(?:into|as|to)\b(?=\s+(?:a |an )?(?:pdf|word|docx|pptx?|markdown)\b))/iu).at(-1)!;
  // Drop the source description in "参考 README.md，生成 PDF" but keep
  // coordinated output requests such as "生成 PDF 和 Word".
  const target = destination.replace(/^(?:请|帮我|请帮我)?(?:根据|基于|阅读|参考|使用|分析|总结|把|将|对比|检查|结合|读取|用|看完|读完|比较|梳理)[\s\S]*?(?=生成|制作|导出|撰写|编写|整理一|写一|给我一|输出)/u, "");
  const formats = FORMATS.filter(([, pattern]) => pattern.test(target)).map(([format]) => format);
  const scenario = SCENARIOS.find(([pattern]) => pattern.test(target));
  if (!formats.length && !scenario) return;
  if (formats.length && !scenario && /(?:输出|给出)(?:结论|结果|摘要|建议|差异|要点)/u.test(target)) return;
  if (!CREATE.test(text) && !(ORGANIZE.test(text) && (scenario || formats.length && !/\.(?:md|pdf|docx|pptx?)\b/iu.test(target))) &&
      !/^(?:请|麻烦)?(?:给我|我要|需要|帮我做|帮我写)\s*(?:PDF|Word|PPTX?|DOCX|Markdown|一[份套篇个])/iu.test(text)) return;
  // Reading existing materials and asking for inline formatting do not request a new file.
  if (/^(?:请|帮我|请帮我)?\s*(?:(?:用|以|按)\s*(?:Markdown|MD)\s*(?:格式)?(?:回答|回复|输出答案)|(?:提取|解析|阅读|查看|分析|总结|概括|解读|审查|核对|检查|打开|读取|\bread\b|\breview\b|\bsummari[sz]e\b))/iu.test(text)
    && !/(?:生成|制作|另存|导出|整理成|整理一|梳理成|给我一|写一|做一|转[成为]|\b(?:create|write|export|convert)\b)/iu.test(text)) return;
  return {
    formats: formats.length ? formats : [scenario![1]],
    splitChapters: /(?:分篇|分章(?:输出|生成|保存|导出|文件|文档)|每章.{0,8}(?:文件|单独)|按章.{0,8}(?:单独|拆分|分别)|separate (?:chapters|files)|one file per chapter)/iu.test(text),
    defaultTitle: scenario?.[2] ?? "生成文档"
  };
}
