import {
  ARTIFACT_FORMATS,
  PROPRIETARY_INTERCHANGE_SPECS,
  getArtifactFormat,
  type DocumentFormat
} from "./formats.js";
import { hasExplicitWorkspaceFileTarget, isFeatureImplementationRequest, stripQuotedAndCode } from "../orchestrator/delivery-contract.js";

export interface DocumentPlan {
  formats: DocumentFormat[];
  splitChapters: boolean;
  defaultTitle: string;
  /** Optional guidance note surfaced in the turn's document delivery rule (e.g. proprietary interchange). */
  note?: string;
}

const CREATE = /生成|制作|创建|整理成|梳理成|撰写|编写|写[一个份篇套好出]|做[一个份套成张]|出[一个份套张]|给我[一个份套张]|给出一|产出|导出|输出|另存|转[换成为]|保存|留存|留[一个份下]|归档|发给我|下载|沉淀为|形成|需要一|来一|画[一个张套]|绘制|建[一个座套]|建模|打包|\b(?:create|write|prepare|draft|make|generate|export|convert|save|download|deliver|produce|compile|put together|build a|draw a|model a|pack|bundle|i need|give me)\b/iu;
const ORGANIZE = /整理|梳理|汇总|给出|帮我写|帮我做|从零(?:开始)?学习|(?:帮|带)我.{0,20}(?:入门|上手)|\b(?:organize|assemble)\b/iu;
const RESEARCH = /(?:(?:深度|全面|系统|帮我|请(?:帮我)?|去|做一[次份个]?|开展)?(?:调研|竞品分析|市场分析|技术选型|方案对比|可行性研究|行业研究)|调研(?:一下|对比|梳理|分析|评估)|\b(?:deep research|competitive analysis|market research|landscape analysis|research (?:and )?(?:compare|analy[sz]e|evaluate|report|summari[sz]e))\b)/iu;
const QUESTION = /^(?:请(?:问|告诉我|解释)?\s*)?(?:如何|怎么|怎样|为什么|什么是|能否解释|是否支持|解释|介绍一下|教我|\b(?:how|what|why|explain|does|is it possible)\b)|(?:怎么|如何|怎样)(?:才能|可以)?(?:生成|制作|创建|写|导出|转换|保存)|(?:支持|可以|能)(?:生成|导出|转换).{0,20}(?:吗|么)[？?。]?$/iu;
const INLINE_ONLY = /(?:只|仅)(?:要|需|在|用|返回|输出|提供|给我?)?(?:聊天|对话|回复|纯文本|正文|文字|口头|贴出|在这里)|(?:在聊天|在对话|直接)(?:里|中)?(?:回答|回复|贴出)|\b(?:chat|text|inline)[ -]only\b/iu;
const NO_FILE = /(?:不要|不必|不需要|禁止|无需|不用|先不|暂不|(?<!分)别|不得|取消)[^，。；\n]{0,12}(?:文件|附件|文档|报告|设计稿|下载链接|落盘|导出|生成|保存|写入|PDF|Word|PPTX?|DOCX|XLSX?|Excel|Markdown|RTF|EPUB|HTML|SVG|GLB|GLTF|OBJ|STL|SCAD|DXF|DRAWIO|EXCALIDRAW|XMIND|ICS|VCF|SRT|VTT|ZIP)|\b(?:no (?:files?|attachments?|documents?|downloads?|exports?)\b|(?:do not|don't|never|without) (?:generat|creat|writ|export|sav|attach|download))/iu;

/** External visual/canvas tools (e.g. Figma) whose live canvas request targets MCP/Desktop, not an offline doc. */
const EXTERNAL_CANVAS_TOOL = /(?:(?:用|在|通过|打开|启动|调用|连接)\s*(?:Figma|Sketch|Photoshop|Illustrator|Blender|AutoCAD|MasterGo|Pixso)\b|(?:Figma|Sketch|MasterGo|Pixso)\s*(?:MCP|桌面端|客户端|画布))/iu;
const EXPLICIT_TEXT_DOC_NOUN = /(?:文档|报告|手册|指南|纪要|表格|幻灯片|演示文稿|\b(?:document|report|handbook|guide|spreadsheet|slides?)\b)/iu;
const SPLIT_CHAPTERS_RE = /(?:分篇|分章(?:输出|生成|保存|导出|文件|文档)|每章.{0,8}(?:文件|单独)|按章.{0,8}(?:单独|拆分|分别)|separate (?:chapters|files)|one file per chapter)/iu;
const DESTINATION_SPLIT_RE = /(?:另存为?|导出为|转(?:换)?[成为]|整理成|汇总成|梳理成|\b(?:into|as|to)\b(?=\s+(?:a |an )?(?:pdf|word|docx|pptx?|xlsx?|excel|markdown|md|rtf|epub|html|txt|csv|tsv|json|yaml|yml|xml|toml|sql|svg|draw\.?io|excalidraw|mermaid|mmd|plantuml|puml|graphviz|dot|freemind|mm|xmind|glb|gltf|obj|stl|scad|openscad|dxf|ics|vcf|srt|vtt|zip)\b))/iu;

export function declinesDocuments(text: string): boolean {
  return INLINE_ONLY.test(text) || NO_FILE.test(text);
}

const SCENARIOS: [RegExp, DocumentFormat, string][] = [
  // Specialized non-office artifact scenarios (checked before generic design/doc catch-alls)
  [/3D\s*模型|立体模型|三维模型|3D\s*物体|3D\s*场景|\b3d\s*(?:model|mesh|object|scene|asset)\b/iu, "glb", "3D 模型"],
  [/2D\s*图纸|平面图|施工图|工程图纸|CAD\s*图|\bcad\s*drawing\b/iu, "dxf", "CAD 图纸"],
  [/思维导图|脑图|\bmind\s*map\b/iu, "xmind", "思维导图"],
  [/矢量图标|矢量插画|\bvector\s*(?:icon|graphic|illustration|logo)\b/iu, "svg", "矢量设计图"],
  [/电子书|\be-?book\b/iu, "epub", "电子书"],
  [/字幕(?:文件)?|\b(?:subtitles?|captions?)\b/iu, "srt", "字幕文件"],
  [/日程(?:邀请|安排文件)|会议邀请文件|\bcalendar\s*(?:event|invite|file)\b/iu, "ics", "日程安排"],
  [/电子名片|联系人名片|\bcontact\s*card\b/iu, "vcf", "联系人名片"],
  // Office & technical documentation scenarios
  [/打印|印刷|分发|对外发布|发给客户|提交给客户|定稿|printable|print.ready|for distribution/iu, "pdf", "交付文档"],
  [/表格(?:文件)?|报价单|排期表|预算表|对比表|统计表|明细表|清单表|账单|台账|花名册|考勤表/iu, "xlsx", "数据表格"],
  [/可编辑|会议纪要|会议记录|周报|月报|年报|合同草案|简历|申请书|投标书|formal report|meeting minutes|editable/iu, "docx", "工作文档"],
  [/设计(?:方案|文档|文件|说明|规范|稿)|架构(?:方案|说明|文档|图)|流程图|时序图|技术方案|需求(?:说明|文档|规格)|产品方案|\b(?:prd|rfc|design (?:doc(?:ument)?|spec(?:ification)?|brief)|architecture diagram)\b/iu, "md", "设计文档"],
  [/新人|新同事|入职|入门|上手|从零(?:开始)?学习|指南|手册|教程|学习资料|学习文档|培训材料|操作说明|交接|\b(?:onboarding|handbook|guide|tutorial|handoff|runbook)\b/iu, "md", "项目指南"],
  [/报告|研究综述|可行性分析|\breport\b/iu, "docx", "分析报告"],
  [/文档|留档|留存|归档|备忘录|复盘|知识库|可(?:下载|保存|保留)的?文件|保留文件|\b(?:documentation|document|memo)\b/iu, "md", "整理记录"]
];

/** Only call with the current user's own instruction. Never use retrieved context, past turns or model text. */
export function planDocuments(raw: string): DocumentPlan | undefined {
  const text = stripQuotedAndCode(raw);
  if (!text || declinesDocuments(text) || QUESTION.test(text) || isFeatureImplementationRequest(text) || hasExplicitWorkspaceFileTarget(text)) return;
  // Input formats and output formats can differ, e.g. "把 PDF 转成 Word".
  const destination = text.split(DESTINATION_SPLIT_RE).at(-1)!;
  // Drop the source description in "参考 README.md，生成 PDF" but keep
  // coordinated output requests such as "生成 PDF 和 Word".
  const target = destination.replace(/^(?:请|帮我|请帮我)?(?:根据|基于|阅读|参考|使用|分析|总结|把|将|对比|检查|结合|读取|用|看完|读完|比较|梳理)[\s\S]*?(?=生成|制作|导出|撰写|编写|整理一|写一|给我一|输出|画一|绘制|打包|建一|建模)/u, "");
  const formats = ARTIFACT_FORMATS.filter((spec) => spec.intentPattern.test(target)).map((spec) => spec.id);
  const scenario = SCENARIOS.find(([pattern]) => pattern.test(target));
  const isResearch = RESEARCH.test(text);
  const proprietaryExport = !formats.length
    ? PROPRIETARY_INTERCHANGE_SPECS.find((spec) => spec.exportPattern.test(text))
    : undefined;

  // Explicit offline export of a proprietary format (e.g. ".fig", ".sketch", ".blend", ".fbx", ".dwg", ".step"):
  // automatically emit its open-standard interchange package unless the user is asking for a live canvas session.
  if (proprietaryExport && CREATE.test(text)) {
    return {
      formats: [...proprietaryExport.interchangeFormats],
      splitChapters: false,
      defaultTitle: proprietaryExport.defaultTitle,
      note: proprietaryExport.description
    };
  }

  // Do not hijack external visual design tool tasks (e.g. "用 Figma 生成登录页设计稿")
  // into a Markdown document unless the user also asked for an explicit document format/noun.
  if (EXTERNAL_CANVAS_TOOL.test(text) && !formats.length && !EXPLICIT_TEXT_DOC_NOUN.test(target)) return;

  if (!formats.length && !scenario) {
    if (!isResearch) return;
    return {
      formats: ["md"],
      splitChapters: SPLIT_CHAPTERS_RE.test(text),
      defaultTitle: "调研报告"
    };
  }
  if (formats.length && !scenario && /(?:输出|给出)(?:结论|结果|摘要|建议|差异|要点)/u.test(target)) return;
  if (!isResearch && !CREATE.test(text) && !(ORGANIZE.test(text) && (scenario || formats.length && !/\.(?:md|pdf|docx|pptx?|xlsx?)\b/iu.test(target))) &&
      !/^(?:请|麻烦)?(?:给我|我要|需要|帮我做|帮我写|帮我画|帮我建)\s*(?:PDF|Word|PPTX?|DOCX|XLSX?|Excel|Markdown|RTF|EPUB|HTML|SVG|GLB|GLTF|OBJ|STL|SCAD|DXF|DRAWIO|EXCALIDRAW|XMIND|ICS|VCF|SRT|VTT|ZIP|一[份套篇个张颗座])/iu.test(text)) return;
  // Reading existing materials and asking for inline formatting do not request a new file.
  if (/^(?:请|帮我|请帮我)?\s*(?:(?:用|以|按)\s*(?:Markdown|MD)\s*(?:格式)?(?:回答|回复|输出答案)|(?:提取|解析|阅读|查看|分析|总结|概括|解读|审查|核对|检查|打开|读取|\bread\b|\breview\b|\bsummari[sz]e\b))/iu.test(text)
    && !isResearch
    && !/(?:生成|制作|另存|导出|整理成|整理一|梳理成|给我一|写一|做一|转[成为]|\b(?:create|write|export|convert)\b)/iu.test(text)) return;
  const resolvedFormats = formats.length ? formats : [scenario![1]];
  return {
    formats: resolvedFormats,
    splitChapters: SPLIT_CHAPTERS_RE.test(text),
    defaultTitle: scenario?.[2] ?? (isResearch ? "调研报告" : getArtifactFormat(resolvedFormats[0]).defaultTitle)
  };
}
