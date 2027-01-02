/**
 * Single source of truth for classifying what a user turn is asking to deliver:
 * - Workspace source/config/file mutations (handled via fs.editFile / fs.writeFile)
 * - Standalone downloadable document deliverables (handled via create_document)
 * - Mixed requests that require BOTH workspace changes and a session document
 *
 * This module inspects ONLY the user's current turn text, never retrieved context,
 * past assistant replies, or planner-generated prose.
 */

import { stripQuotedAndCode } from "../intent/sanitize.js";
export { stripQuotedAndCode };

/** Scope guidance by declared outputs only. A Markdown input or a report
 * alongside a code change must never narrow the checks for that change. */
export function markdownOutputs(outputs?: readonly string[]): boolean {
  return !!outputs?.length && outputs.every(file => /\.(?:mdx?|markdown)$/iu.test(file));
}

const DESIGN_OR_DOC_DIR_RE = /^(?:\.\/)?(?:design|designs|docs|prototypes|wireframes|handoff)\//iu;
const NON_CODE_ARTIFACT_EXT_RE = /\.(?:mdx?|markdown|svg|png|jpe?g|webp|gif|pdf|docx|pptx?)$/iu;
const CODE_SOURCE_DIR_RE = /^(?:\.\/)?(?:src|apps|packages|lib|server|client|backend|frontend|tests?|__tests__|scripts)\//iu;

/** True when every declared output is a documentation or design/prototype deliverable
 * (e.g. Markdown specs, SVGs, design tokens JSON, static prototypes under design/),
 * never application/package source code. */
export function nonCodeDeliverableOutputs(outputs?: readonly string[]): boolean {
  return !!outputs?.length && outputs.every(file => {
    const normalized = file.replace(/\\/g, "/");
    if (CODE_SOURCE_DIR_RE.test(normalized)) return false;
    if (NON_CODE_ARTIFACT_EXT_RE.test(normalized)) return true;
    if (DESIGN_OR_DOC_DIR_RE.test(normalized) && /\.(?:html?|css|json|txt|csv|ya?ml|xml)$/iu.test(normalized)) return true;
    if (/(?:^|\/)(?:design-)?tokens\.json$/iu.test(normalized)) return true;
    return false;
  });
}

/** Extensions that always represent workspace/code/data files rather than standalone document artifacts. */
const WORKSPACE_NON_DOC_EXT = /(?<![\w./-])(?!tokens\.json\b)[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|json|jsonc|yaml|yml|toml|ini|env|csv|tsv|txt|html|htm|css|scss|less|sql|xml|sh|bash|zsh|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|vue|svelte|astro|graphql|gql|prisma|proto)\b/iu;

/** Extensions of document formats that may live either in the workspace or as session artifacts. */
const DOC_FILE_NAME = /(?<![\w./-])[\w./-]+\.(?:md|markdown|docx|pptx?|pdf)\b/iu;

// An explicit relative output such as plans/investigation.md is a repository
// file even outside the usual src/ or docs/ folders. Match the destination
// next to the creation verb, never a URL or a path cited as source material.
const CREATE_PROJECT_DOCUMENT = /(?:新增|新建|创建|生成|编写|撰写|\b(?:add|create|write|generate)\b)[ \t]*(?:(?:文件|文档|报告|file\b)[ \t]*[：:]?[ \t]*)?\x60?(?:\.\/)?(?:[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\/)+[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.(?:md|markdown|docx|pptx?|pdf)\b/iu;

/** Explicit workspace path or location cue ("docs/...", "项目目录", "项目里", "仓库里", "当前目录"). */
const WORKSPACE_LOCATION = /(?:(?:^|[\s，,。；;（(])(?:src|apps|packages|docs|scripts|tests?|config|public|assets)\/[\w./-]*|项目(?:目录|里|内|中)|工作区(?:里|内|中)?|仓库(?:里|内|中)?|当前目录|本地目录)/iu;

/** Standalone deliverable cues that opt into session artifact download rather than workspace files. */
const STANDALONE_ARTIFACT_CUE = /(?:可下载|下载(?:版|文件|包)?|独立网页|网页原型|交互原型|设计令牌|\btokens\.json\b|\bdesign\s*tokens?\b)/iu;

/** Direct workspace mutation verbs (excludes read-only "输出结论/结果/建议"). */
export const WORKSPACE_WRITE_VERB = /(?:修改|修复|修好|修一下|实现|改写|重构|改造|写入|写到|写出|写进|新增|新建|创建|生成|输出到|保存到|保存为|存到|放到|放在|更新|编辑|补充|完善|替换|调整|调成|调为|改为|改成|更改|删除|移除|去掉|加上|补上|落实|开发|落地|打通|\b(?:implement|refactor|modify|edit|write|patch|fix|add|create|generate|update|save|output to|delete|remove|replace)\b)/iu;

/** Explicit destination phrasing pointing a document file into the workspace. */
const WORKSPACE_DOC_WRITE = /(?:修改|更新|编辑|补充|完善|重写|写入|写到|写进|放到|保存到|存到|放在|输出到|在(?:项目|工作区|仓库|当前目录)(?:里|内|中)?(?:生成|创建|新建|写|保存)|(?:\b(?:update|edit|modify|write to|save to|create in|output to)\b))[^，。；;\n]{0,40}(?:[\w./-]+\.(?:md|markdown|docx|pptx?|pdf)\b|项目(?:目录|里|内|中)|工作区|仓库|docs\/|scripts\/|src\/|packages\/|apps\/)/iu;

/** Explicit filename destination such as "把结果输出到 test-report.txt" or "生成一个 scripts/check.ts". */
const DIRECT_NON_DOC_FILE_VERB = /(?:创建|新建|生成|写入|写到|写进|写[一个份]?|保存到|保存为|存到|输出到|更新|修改|编辑|修复|修好|重写|替换|删除|调整|\b(?:create|new|generate|write|save|output to|update|edit|modify|fix|replace|delete)\b)/iu;
const EXPLICIT_NON_DOC_FILE_TARGET = new RegExp(
  `(?:${DIRECT_NON_DOC_FILE_VERB.source})[^，。；;\\n]{0,36}${WORKSPACE_NON_DOC_EXT.source}|(?:把|将)\\s*${WORKSPACE_NON_DOC_EXT.source}[^，。；;\\n]{0,20}(?:修改|更新|编辑|修复|改|重写|删除|替换)`,
  "iu"
);

/** Explicit non-document format creation such as "生成一个 CSV 数据文件" or "创建配置文件". */
const NON_DOC_FORMAT_FILE = /(?:生成|创建|新建|写[一个份]?|保存到|输出到|导出为?)[^，。；;\n]{0,24}(?:CSV|TSV|(?<!tokens\.)JSON|YAML|YML|TOML|XML|HTML|CSS|SQL|TXT|INI|ENV|Shell|Bash|Python|TypeScript|JavaScript|脚本|配置文件|数据文件)(?!.{0,8}(?:功能|接口|按钮|报错|失败|逻辑))/iu;

/**
 * Returns true when the user explicitly asks to create, write, save, or update
 * a file inside the project workspace (as opposed to an isolated session document).
 */
export function hasExplicitWorkspaceFileTarget(raw: string): boolean {
  const text = stripQuotedAndCode(raw);
  if (!text) return false;
  if (CREATE_PROJECT_DOCUMENT.test(text)) return true;
  if (WORKSPACE_DOC_WRITE.test(text)) return true;
  if (EXPLICIT_NON_DOC_FILE_TARGET.test(text)) return true;
  if (!WORKSPACE_LOCATION.test(text) && STANDALONE_ARTIFACT_CUE.test(text)) return false;
  if (NON_DOC_FORMAT_FILE.test(text)) return true;
  if (WORKSPACE_LOCATION.test(text) && DIRECT_NON_DOC_FILE_VERB.test(text) && (DOC_FILE_NAME.test(text) || /(?:文件|脚本|配置)/u.test(text))) {
    return true;
  }
  return false;
}

/**
 * Detects whether a clause mentioning "生成/导出/转换/下载" is actually asking to
 * build or debug a software feature rather than requesting a document deliverable.
 * Preserves mixed requests like "修复导出失败的 bug 并生成一份排查报告 PDF".
 */
const FEATURE_ONLY_CLAUSE = /实现[，, ]*(?:可以|能够|自动)*(?:生成|导出|输出)|(?:实现|支持|添加|集成|开发|修复|调试|测试|优化|implement|support|debug|fix|test|build)[^，。；;\n]{0,45}(?:导出|生成|转换|下载|export|generat|convert|download)(?:[^，。；;\n]{0,20}(?:功能|接口|代码|组件|按钮|报错|失败|脚本|插件|工具|逻辑|能力|bug)|(?:\s+(?:Word|PDF|PPTX?|DOCX|Markdown|文件|文档|相关文件|与|和|、))+)?(?=$|[，。；;\n])|(?:导出|生成|转换|下载).{0,12}(?:功能|接口|代码|组件|按钮|报错|失败|脚本|插件|工具|逻辑)(?!说明|文档|指南|报告|设计)|\b(?:export|generat\w*|convert\w*)\b.{0,28}\b(?:feature|api|button|library|script|function|code)\b/iu;

const INDEPENDENT_DOC_DELIVERABLE = /(?:并|同时|顺便|另外|以及|然后|最后|再)\s*(?:给我?)?(?:生成|制作|导出|输出|撰写|编写|整理|写)\s*(?:一[份篇套个张])?[^，。；;\n]{0,30}(?:文档|指南|手册|报告|方案|纪要|幻灯片|演示文稿|架构图|流程图|PDF|Word|DOCX|PPTX?|Markdown)/iu;

export function isFeatureImplementationRequest(text: string): boolean {
  if (INDEPENDENT_DOC_DELIVERABLE.test(text)) return false;
  return FEATURE_ONLY_CLAUSE.test(text);
}
