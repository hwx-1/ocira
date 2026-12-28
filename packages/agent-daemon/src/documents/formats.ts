/**
 * Single extensible registry for all mainstream deliverable artifact formats.
 *
 * Centralizes format IDs, extensions, MIME types, categories, intent matchers,
 * and default titles so document generation, attachment storage, intent planning,
 * fallback policies, and UI cards stay in lockstep without scattered switch blocks.
 */

export type ArtifactCategory =
  | "document"
  | "spreadsheet"
  | "data"
  | "design"
  | "diagram"
  | "model3d"
  | "cad"
  | "schedule"
  | "archive";

export interface ArtifactFormatSpec {
  readonly id: ArtifactFormatId;
  readonly extension: string;
  readonly mimeType: string;
  readonly category: ArtifactCategory;
  readonly label: string;
  readonly binary: boolean;
  readonly defaultTitle: string;
  readonly intentPattern: RegExp;
  readonly previewableText?: boolean;
}

export const ARTIFACT_FORMAT_IDS = [
  // Office & Publishing
  "md", "docx", "pptx", "pdf", "rtf", "epub", "html", "txt",
  // Spreadsheets
  "xlsx", "csv", "tsv",
  // Structured Data & Schema
  "json", "yaml", "xml", "toml", "sql",
  // 2D Design & Figma Interchange
  "svg", "tokens_json",
  // Diagrams & Mindmaps
  "drawio", "excalidraw", "mmd", "puml", "dot", "mm", "xmind",
  // 3D Models
  "glb", "gltf", "obj", "stl", "scad",
  // 2D CAD
  "dxf",
  // Schedule, Contacts, Subtitles & Archives
  "ics", "vcf", "srt", "vtt", "zip"
] as const;

export type ArtifactFormatId = (typeof ARTIFACT_FORMAT_IDS)[number];

/** Backwards-compatible alias used across existing document modules. */
export type DocumentFormat = ArtifactFormatId;

export const ARTIFACT_FORMATS: readonly ArtifactFormatSpec[] = [
  // --- Office & Publishing ---
  {
    id: "pdf", extension: ".pdf", mimeType: "application/pdf", category: "document",
    label: "PDF", binary: true, defaultTitle: "交付文档",
    intentPattern: /\bpdf\b/iu
  },
  {
    id: "docx", extension: ".docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", category: "document",
    label: "DOCX", binary: true, defaultTitle: "工作文档",
    intentPattern: /\b(?:docx|word)\b/iu
  },
  {
    id: "pptx", extension: ".pptx", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", category: "document",
    label: "PPTX", binary: true, defaultTitle: "演示文稿",
    intentPattern: /\b(?:pptx?|powerpoint|slides?|slide deck)\b|幻灯片|演示文稿|汇报课件/iu
  },
  {
    id: "md", extension: ".md", mimeType: "text/markdown", category: "document",
    label: "MD", binary: false, defaultTitle: "整理文档", previewableText: true,
    intentPattern: /\b(?:markdown|md)\b/iu
  },
  {
    id: "rtf", extension: ".rtf", mimeType: "application/rtf", category: "document",
    label: "RTF", binary: false, defaultTitle: "富文本文档",
    intentPattern: /\brtf\b|富文本/iu
  },
  {
    id: "epub", extension: ".epub", mimeType: "application/epub+zip", category: "document",
    label: "EPUB", binary: true, defaultTitle: "电子书",
    intentPattern: /\bepub\b|电子书/iu
  },
  {
    id: "html", extension: ".html", mimeType: "text/html", category: "document",
    label: "HTML", binary: false, defaultTitle: "网页原型", previewableText: true,
    intentPattern: /\bhtml5?\b|网页(?:原型|报告|页面|文件)|交互原型/iu
  },
  {
    id: "txt", extension: ".txt", mimeType: "text/plain", category: "document",
    label: "TXT", binary: false, defaultTitle: "文本文件", previewableText: true,
    intentPattern: /\btxt\b|纯文本文件/iu
  },

  // --- Spreadsheets ---
  {
    id: "xlsx", extension: ".xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", category: "spreadsheet",
    label: "XLSX", binary: true, defaultTitle: "数据表格",
    intentPattern: /\b(?:xlsx|xls|excel|spreadsheet)\b|电子表格|工作簿|数据表|统计表|明细表|预算表|对比表|清单表/iu
  },
  {
    id: "csv", extension: ".csv", mimeType: "text/csv", category: "spreadsheet",
    label: "CSV", binary: false, defaultTitle: "数据表格", previewableText: true,
    intentPattern: /\bcsv\b/iu
  },
  {
    id: "tsv", extension: ".tsv", mimeType: "text/tab-separated-values", category: "spreadsheet",
    label: "TSV", binary: false, defaultTitle: "数据表格", previewableText: true,
    intentPattern: /\btsv\b/iu
  },

  // --- Structured Data ---
  {
    id: "json", extension: ".json", mimeType: "application/json", category: "data",
    label: "JSON", binary: false, defaultTitle: "结构化数据", previewableText: true,
    intentPattern: /(?<!tokens\.)\bjson\b(?:文件|数据|导出)?/iu
  },
  {
    id: "yaml", extension: ".yaml", mimeType: "application/yaml", category: "data",
    label: "YAML", binary: false, defaultTitle: "配置文件", previewableText: true,
    intentPattern: /\b(?:yaml|yml)\b/iu
  },
  {
    id: "xml", extension: ".xml", mimeType: "application/xml", category: "data",
    label: "XML", binary: false, defaultTitle: "XML 数据", previewableText: true,
    intentPattern: /\bxml\b/iu
  },
  {
    id: "toml", extension: ".toml", mimeType: "application/toml", category: "data",
    label: "TOML", binary: false, defaultTitle: "配置文件", previewableText: true,
    intentPattern: /\btoml\b/iu
  },
  {
    id: "sql", extension: ".sql", mimeType: "application/sql", category: "data",
    label: "SQL", binary: false, defaultTitle: "数据库脚本", previewableText: true,
    intentPattern: /\bsql\b(?:脚本|文件|导出)?/iu
  },

  // --- 2D Design & Figma Interchange ---
  {
    id: "svg", extension: ".svg", mimeType: "image/svg+xml", category: "design",
    label: "SVG", binary: false, defaultTitle: "矢量设计图", previewableText: true,
    intentPattern: /\bsvg\b|矢量(?:图|图标|稿|logo)/iu
  },
  {
    id: "tokens_json", extension: ".tokens.json", mimeType: "application/json", category: "design",
    label: "Design Tokens", binary: false, defaultTitle: "设计令牌", previewableText: true,
    intentPattern: /\btokens\.json\b|\bdesign\s*tokens?\b|设计令牌|figma\s*(?:变量|variables|tokens)/iu
  },

  // --- Diagrams & Mindmaps ---
  {
    id: "drawio", extension: ".drawio", mimeType: "application/vnd.jgraph.mxfile", category: "diagram",
    label: "Draw.io", binary: false, defaultTitle: "架构流程图",
    intentPattern: /\b(?:draw\.?io|diagrams\.net|mxfile)\b/iu
  },
  {
    id: "excalidraw", extension: ".excalidraw", mimeType: "application/vnd.excalidraw+json", category: "diagram",
    label: "Excalidraw", binary: false, defaultTitle: "白板草图",
    intentPattern: /\bexcalidraw\b/iu
  },
  {
    id: "mmd", extension: ".mmd", mimeType: "text/vnd.mermaid", category: "diagram",
    label: "Mermaid", binary: false, defaultTitle: "Mermaid 图表", previewableText: true,
    intentPattern: /\b(?:mmd|mermaid)\b(?:文件|源码)?/iu
  },
  {
    id: "puml", extension: ".puml", mimeType: "text/x-plantuml", category: "diagram",
    label: "PlantUML", binary: false, defaultTitle: "UML 图表", previewableText: true,
    intentPattern: /\b(?:puml|plantuml)\b/iu
  },
  {
    id: "dot", extension: ".dot", mimeType: "text/vnd.graphviz", category: "diagram",
    label: "Graphviz", binary: false, defaultTitle: "关系图", previewableText: true,
    intentPattern: /\b(?:graphviz|\.dot)\b/iu
  },
  {
    id: "mm", extension: ".mm", mimeType: "application/x-freemind", category: "diagram",
    label: "FreeMind", binary: false, defaultTitle: "思维导图",
    intentPattern: /\b(?:freemind|\.mm)\b/iu
  },
  {
    id: "xmind", extension: ".xmind", mimeType: "application/vnd.xmind.workbook", category: "diagram",
    label: "XMind", binary: true, defaultTitle: "思维导图",
    intentPattern: /\bxmind\b/iu
  },

  // --- 3D Models ---
  {
    id: "glb", extension: ".glb", mimeType: "model/gltf-binary", category: "model3d",
    label: "GLB", binary: true, defaultTitle: "3D 模型",
    intentPattern: /\bglb\b/iu
  },
  {
    id: "gltf", extension: ".gltf", mimeType: "model/gltf+json", category: "model3d",
    label: "glTF", binary: false, defaultTitle: "3D 模型",
    intentPattern: /\bgltf\b/iu
  },
  {
    id: "obj", extension: ".obj", mimeType: "model/obj", category: "model3d",
    label: "OBJ", binary: false, defaultTitle: "3D 模型",
    intentPattern: /\b(?:wavefront|\.obj|\bobj\b)\b|3d\s*obj/iu
  },
  {
    id: "stl", extension: ".stl", mimeType: "model/stl", category: "model3d",
    label: "STL", binary: true, defaultTitle: "3D 打印模型",
    intentPattern: /\bstl\b|3d\s*打印(?:模型|文件)/iu
  },
  {
    id: "scad", extension: ".scad", mimeType: "application/x-openscad", category: "model3d",
    label: "OpenSCAD", binary: false, defaultTitle: "参数化 3D 模型", previewableText: true,
    intentPattern: /\b(?:openscad|scad)\b|参数化\s*3d/iu
  },

  // --- 2D CAD ---
  {
    id: "dxf", extension: ".dxf", mimeType: "image/vnd.dxf", category: "cad",
    label: "DXF", binary: false, defaultTitle: "CAD 图纸",
    intentPattern: /\bdxf\b/iu
  },

  // --- Schedule, Contacts, Subtitles & Archives ---
  {
    id: "ics", extension: ".ics", mimeType: "text/calendar", category: "schedule",
    label: "ICS", binary: false, defaultTitle: "日程安排", previewableText: true,
    intentPattern: /\b(?:ics|ical|icalendar)\b|日历(?:文件|日程)|日程文件/iu
  },
  {
    id: "vcf", extension: ".vcf", mimeType: "text/vcard", category: "schedule",
    label: "VCF", binary: false, defaultTitle: "联系人名片", previewableText: true,
    intentPattern: /\b(?:vcf|vcard)\b|电子名片|通讯录名片/iu
  },
  {
    id: "srt", extension: ".srt", mimeType: "application/x-subrip", category: "schedule",
    label: "SRT", binary: false, defaultTitle: "字幕文件", previewableText: true,
    intentPattern: /\bsrt\b/iu
  },
  {
    id: "vtt", extension: ".vtt", mimeType: "text/vtt", category: "schedule",
    label: "WebVTT", binary: false, defaultTitle: "Web 字幕", previewableText: true,
    intentPattern: /\b(?:vtt|webvtt)\b/iu
  },
  {
    id: "zip", extension: ".zip", mimeType: "application/zip", category: "archive",
    label: "ZIP", binary: true, defaultTitle: "交付压缩包",
    intentPattern: /\bzip\b|压缩包|打包(?:下载|文件|交付)/iu
  }
];

const BY_ID = new Map<ArtifactFormatId, ArtifactFormatSpec>(
  ARTIFACT_FORMATS.map(spec => [spec.id, spec])
);

/** Sorted longest-extension-first so ".tokens.json" matches before ".json". */
const BY_EXTENSION = [...ARTIFACT_FORMATS].sort((a, b) => b.extension.length - a.extension.length);

export function getArtifactFormat(id: ArtifactFormatId): ArtifactFormatSpec {
  const spec = BY_ID.get(id);
  if (!spec) throw new Error(`未支持的文件格式: ${String(id)}`);
  return spec;
}

export function findArtifactFormatByFilename(filename: string): ArtifactFormatSpec | undefined {
  const lower = filename.trim().toLowerCase();
  return BY_EXTENSION.find(spec => lower.endsWith(spec.extension));
}

export function stripKnownArtifactExtension(title: string): string {
  const trimmed = title.trim();
  const match = findArtifactFormatByFilename(trimmed);
  return match ? trimmed.slice(0, -match.extension.length) : trimmed;
}

/**
 * Proprietary binary formats whose open-standard interchange packages can be
 * automatically generated locally when native MCP / Desktop apps are unavailable.
 */
export interface ProprietaryInterchangeSpec {
  readonly id: string;
  readonly appName: string;
  readonly pattern: RegExp;
  /** Matches explicit requests to export/generate a downloadable proprietary file offline. */
  readonly exportPattern: RegExp;
  readonly interchangeFormats: readonly ArtifactFormatId[];
  readonly defaultTitle: string;
  readonly description: string;
}

export const PROPRIETARY_INTERCHANGE_SPECS: readonly ProprietaryInterchangeSpec[] = [
  {
    id: "figma",
    appName: "Figma",
    pattern: /(?:\.fig\b|\bfigma\b.{0,20}(?:文件|设计稿|原型|组件|画板|导出|生成)|(?:生成|导出|输出).{0,16}figma)/iu,
    exportPattern: /(?:\.fig\b|(?:导出|下载|离线(?:生成|导出|制作)|打包).{0,16}figma|figma.{0,12}(?:离线|导出包|设计包|套件|文件))/iu,
    interchangeFormats: ["svg", "tokens_json", "html"],
    defaultTitle: "Figma 设计稿套件",
    description: "Figma 闭源 .fig 无法纯离线二进制合成，已自动规划可直接导入 Figma 的矢量 .svg + .tokens.json（Variables）+ 交互 .html 套件"
  },
  {
    id: "sketch",
    appName: "Sketch",
    pattern: /(?:\.sketch\b|\bsketch\b.{0,16}(?:文件|设计稿|导出|生成))/iu,
    exportPattern: /(?:\.sketch\b|(?:导出|下载|离线(?:生成|导出)|打包).{0,16}sketch|sketch.{0,12}(?:文件|导出包|套件))/iu,
    interchangeFormats: ["svg", "tokens_json"],
    defaultTitle: "Sketch 矢量设计套件",
    description: "已自动规划可直接导入 Sketch 的 .svg 矢量稿与 .tokens.json 设计令牌"
  },
  {
    id: "blender",
    appName: "Blender",
    pattern: /(?:\.blend\b|\.fbx\b|\bblender\b.{0,16}(?:文件|模型|导出|生成))/iu,
    exportPattern: /(?:\.blend\b|\.fbx\b|\bfbxs?\b|(?:导出|下载|生成).{0,16}blender.{0,10}(?:文件|模型))/iu,
    interchangeFormats: ["glb", "obj"],
    defaultTitle: "3D 模型套件",
    description: "已自动规划 Blender / Unity / Unreal 原生直接导入的 .glb（含 PBR 材质）与 .obj 网格文件"
  },
  {
    id: "autocad",
    appName: "AutoCAD",
    pattern: /(?:\.dwg\b|\.step\b|\.stp\b|\bautocad\b.{0,16}(?:图纸|文件|导出|生成))/iu,
    exportPattern: /(?:\.dwg\b|\bdwg\b|\.step\b|\.stp\b|\bstep\s*(?:模型|文件|图纸)|(?:导出|下载|生成).{0,16}autocad.{0,10}(?:图纸|文件))/iu,
    interchangeFormats: ["dxf", "scad"],
    defaultTitle: "CAD 工程图纸",
    description: "已自动规划 AutoCAD / FreeCAD 直接打开编辑的 .dxf 二维图纸与 .scad 参数化模型"
  }
];
