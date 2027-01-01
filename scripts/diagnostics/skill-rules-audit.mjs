#!/usr/bin/env node
/**
 * Skill 规则完整性静态审计（离线、零依赖）。
 *
 * 判据：仓库内每一条 Skill 规则都必须同时有
 *   1) 实现锚点：规则实现所在的源码文件 + 关键语句（正则 pattern，或去注释与空白后的结构匹配 structure）
 *   2) 测试锚点：断言该规则的测试文件 + 关键语句（正则）
 * 逐条输出 pass / fail 明细；存在 fail 时退出码 1，全部通过时退出码 0。
 *
 * 无法自动核实或来源存疑的条目放在 REPORT_ONLY 中，只在报告中列出，不计入失败。
 * 规则内容全部来自仓库既有实现与 docs/desktop-plugin-validation.md，脚本不新增规则。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DAEMON = "packages/agent-daemon/src";
const SDK = "packages/protocol-sdk/src";

const SCANNER_SKILLS = `${DAEMON}/plugin-scanner/skills.ts`;
const SCANNER_RECORDS = `${DAEMON}/plugin-scanner/records.ts`;
const LOCAL_SKILLS = `${DAEMON}/skills/local-skills.ts`;
const CATALOG = `${DAEMON}/skills/catalog.ts`;
const BOT_SKILLS = `${DAEMON}/system/bot/skills.ts`;
const BOT_FILES = `${DAEMON}/system/bot/files.ts`;
const ACTIVATION = `${DAEMON}/plugin-registry/activation.ts`;
const CLOUD_BOTS = `${SDK}/cloud-bots.ts`;

const SCANNER_TEST = `${DAEMON}/plugin-scanner/scanner.test.ts`;
const LOCAL_SKILLS_TEST = `${DAEMON}/skills/local-skills.test.ts`;
const CATALOG_TEST = `${DAEMON}/skills/catalog.test.ts`;
const BOT_SKILLS_TEST = `${DAEMON}/system/bot-skills.test.ts`;
const DEPLOYMENT_TEST = `${DAEMON}/testing/plugin-deployment.test.ts`;
const CLOUD_BOTS_TEST = `${SDK}/cloud-bots.test.ts`;

/** @type {Array<{id:string,title:string,impl:Array<{file:string,pattern?:RegExp,structure?:RegExp}>,tests:Array<{file:string,pattern:RegExp}>}>} */
const RULES = [
  {
    id: "R01",
    title: "SKILL.md 缺少非空 name/description 时登记为无效并报告 INVALID_SKILL",
    impl: [
      { file: SCANNER_SKILLS, pattern: /code: "INVALID_SKILL"/ },
      { file: SCANNER_SKILLS, pattern: /valid: Boolean\(name && description && parsed\.complete\)/ }
    ],
    tests: [{ file: SCANNER_TEST, pattern: /d\.path\?\.includes\("nameless"\)/ }]
  },
  {
    id: "R02",
    title: "frontmatter 超过预读上限时标记不完整并报告 FRONTMATTER_TRUNCATED（不读整篇正文）",
    impl: [
      { file: SCANNER_SKILLS, pattern: /if \(!parsed\.complete\)/ },
      { file: SCANNER_SKILLS, pattern: /code: "FRONTMATTER_TRUNCATED"/ }
    ],
    tests: [{ file: SCANNER_TEST, pattern: /d\.code === "FRONTMATTER_TRUNCATED"/ }]
  },
  {
    id: "R03",
    title: "Skill 扫描只读 frontmatter 前缀（frontmatterBytes），正文不进索引",
    impl: [
      { file: SCANNER_SKILLS, pattern: /prefixBytes: ctx\.io\["options"\]\.frontmatterBytes/ },
      { file: SCANNER_SKILLS, pattern: /frontmatterOnly: true/ }
    ],
    tests: [{ file: SCANNER_TEST, pattern: /200 个 Skill 可扫描且每个 SKILL\.md 只读 frontmatter 前缀/ }]
  },
  {
    id: "R04",
    title: "已定位 SKILL.md 的目录视为一个包，其子目录不作为独立 Skill 来源",
    // 结构锚点：去掉注释与空白后按代码结构匹配 `if (skillFile) { … return; }`，
    // 注释文案改写或换行调整不会误判；仅当分支结构本身被删改时才 FAIL。
    impl: [
      {
        file: SCANNER_SKILLS,
        structure: /if\(skillFile\)\{(?:[^{}]|\{[^{}]*\})*?return;\}/
      }
    ],
    tests: [{ file: SCANNER_TEST, pattern: /not\.toContain\("inner-skill"\)/ }]
  },
  {
    id: "R05",
    title: "插件扫描器的 Skill 目录遍历深度上限为 5 层",
    impl: [
      { file: SCANNER_SKILLS, pattern: /const MAX_SKILL_DEPTH = 5;/ },
      { file: SCANNER_SKILLS, pattern: /if \(depth > MAX_SKILL_DEPTH\) return;/ }
    ],
    tests: [
      { file: SCANNER_TEST, pattern: /not\.toContain\("depth-six"\)/ },
      { file: SCANNER_TEST, pattern: /toContain\("depth-five"\)/ }
    ]
  },
  {
    id: "R06",
    title: "Skill 登记为声明式能力（kinds:[skill]/provides:[skills]/runtime:declarative），ID 按来源限定",
    impl: [
      { file: SCANNER_SKILLS, pattern: /kinds: \["skill"\]/ },
      { file: SCANNER_SKILLS, pattern: /provides: \["skills"\]/ },
      { file: SCANNER_SKILLS, pattern: /runtime: "declarative"/ },
      { file: SCANNER_RECORDS, pattern: /qualifyPluginId\(input\.source, logicalId\)/ }
    ],
    tests: [{ file: SCANNER_TEST, pattern: /同名能力保留不同 ID 并产生 skill\/expert\/tool 冲突/ }]
  },
  {
    id: "R07",
    title: "本机扫描覆盖 MyAgent / Agents / Claude / Codex / Cursor / Trae / Antigravity / OpenCode 等用户目录",
    impl: [
      { file: LOCAL_SKILLS, pattern: /"user-myagent", "MyAgent"/ },
      { file: LOCAL_SKILLS, pattern: /"user-antigravity", "Antigravity"/ },
      { file: LOCAL_SKILLS, pattern: /"user-opencode", "OpenCode"/ }
    ],
    tests: [{ file: LOCAL_SKILLS_TEST, pattern: /扫描多来源用户目录/ }]
  },
  {
    id: "R08",
    title: "同一物理文件只登记一项，用户级目录保留符号链接安装（npx skills）",
    impl: [
      { file: LOCAL_SKILLS, pattern: /!seenFiles\.has\(realFile\)/ },
      { file: LOCAL_SKILLS, pattern: /if \(spec\.scope === "user"\) return true;/ }
    ],
    tests: [{ file: LOCAL_SKILLS_TEST, pattern: /符号链接去重/ }]
  },
  {
    id: "R09",
    title: "同名 Skill 去重，当前工作区项目来源优先于用户级",
    impl: [
      { file: LOCAL_SKILLS, pattern: /if \(!seenNames\.has\(nameKey\)\)/ },
      { file: LOCAL_SKILLS, pattern: /const scopeRank = \(scope: LocalSkillScope\) =>/ }
    ],
    tests: [{ file: LOCAL_SKILLS_TEST, pattern: /当前工作区项目 Skill 优先于全局同名 Skill/ }]
  },
  {
    id: "R10",
    title: "项目与 Bot 来源不得借符号链接引用作用域外的 Skill 目录",
    impl: [
      { file: LOCAL_SKILLS, pattern: /function insideScopedSkillRoot\(spec: SkillRootSpec, real: string\)/ },
      { file: LOCAL_SKILLS, pattern: /!path\.isAbsolute\(relative\) && relative !== "\.\."/ }
    ],
    tests: [{ file: LOCAL_SKILLS_TEST, pattern: /显式要求必须完整满足/ }]
  },
  {
    id: "R11",
    title: "显式召唤必须完整满足，且只允许当前项目（不跨已登记项目）",
    impl: [
      { file: LOCAL_SKILLS, pattern: /显式 Skill 不存在、不可读取或不属于当前项目/ },
      { file: LOCAL_SKILLS, pattern: /projectPaths: \[\],/ }
    ],
    tests: [{ file: LOCAL_SKILLS_TEST, pattern: /显式要求必须完整满足/ }]
  },
  {
    id: "R12",
    title: "召唤正文长度上限：单项 28000 字符、合计 48000 字符",
    impl: [
      { file: LOCAL_SKILLS, pattern: /const MAX_SINGLE_SUMMONED_CHARS = 28_000;/ },
      { file: LOCAL_SKILLS, pattern: /const MAX_SUMMONED_TOTAL_CHARS = 48_000;/ }
    ],
    tests: [
      { file: LOCAL_SKILLS_TEST, pattern: /toThrow\(\/28000\/\)/ },
      { file: LOCAL_SKILLS_TEST, pattern: /toThrow\(\/48000\/\)/ }
    ]
  },
  {
    id: "R13",
    title: "根目录单文件声明式 Skill 不把 README.md 识别为技能",
    impl: [{ file: LOCAL_SKILLS, pattern: /if \(singleFile && baseName\.toLowerCase\(\) === "readme\.md"\) return null;/ }],
    tests: [{ file: LOCAL_SKILLS_TEST, pattern: /根目录单文件声明式 Skill 不把 README\.md 识别为技能/ }]
  },
  {
    id: "R14",
    title: "本机 Skill 目录遍历深度上限为 3 层",
    impl: [
      { file: LOCAL_SKILLS, pattern: /const MAX_WALK_DEPTH = 3;/ },
      { file: LOCAL_SKILLS, pattern: /if \(depth > MAX_WALK_DEPTH\) return;/ }
    ],
    tests: [
      { file: LOCAL_SKILLS_TEST, pattern: /目录层级上限为 3/ },
      { file: LOCAL_SKILLS_TEST, pattern: /not\.toContain\("depth-four"\)/ }
    ]
  },
  {
    id: "R15",
    title: "读取 Skill 正文时拒绝越界路径、非普通文件、超过 1MB 与二进制内容",
    impl: [
      { file: LOCAL_SKILLS, pattern: /throw new Error\("Skill 文件路径越界"\)/ },
      { file: LOCAL_SKILLS, pattern: /throw new Error\("SKILL\.md 超过 1MB 上限"\)/ },
      { file: LOCAL_SKILLS, pattern: /throw new Error\("不支持读取二进制 Skill 文件"\)/ }
    ],
    tests: [{ file: LOCAL_SKILLS_TEST, pattern: /readLocalSkillContent 拒绝越界路径、超过 1MB 与二进制文件/ }]
  },
  {
    id: "R16",
    title: "停用或未受信任的插件 Skill 不得经默认目录再次被召回（excludedSkillFiles）",
    impl: [
      { file: LOCAL_SKILLS, pattern: /excludedSkillFiles: \[\.\.\.\(options\.excludedSkillFiles/ },
      { file: LOCAL_SKILLS, pattern: /!record\.kinds\.includes\("skill"\) \|\| visibleSkillRecord\(record, options\.workspacePath\)/ }
    ],
    tests: [{ file: LOCAL_SKILLS_TEST, pattern: /停用登记后默认目录不再将同一文件作为另一项技能召回/ }]
  },
  {
    id: "R17",
    title: "Bot 专属 skills 目录以最高优先级排在列表前部",
    impl: [
      { file: LOCAL_SKILLS, pattern: /source: "bot"/ },
      { file: LOCAL_SKILLS, pattern: /scope === "bot" \? 0/ }
    ],
    tests: [{ file: LOCAL_SKILLS_TEST, pattern: /支持 Bot 专属 skills 目录并以最高优先级排在列表前部/ }]
  },
  {
    id: "R18",
    title: "模型侧只给 Skill 目录索引，正文必须经 skill.read 按需读取",
    impl: [
      { file: CATALOG, pattern: /以下仅为目录索引，不代表全文已注入/ },
      { file: CATALOG, pattern: /export function readSkill\(skill: SkillDefinition\)/ }
    ],
    tests: [{ file: CATALOG_TEST, pattern: /初始索引不含全文，readSkill 才返回正文/ }]
  },
  {
    id: "R19",
    title: "固定 Skill 全文预算：单项 24000 字符、合计 32000 字符，超预算回退索引并报告原因",
    impl: [
      { file: CATALOG, pattern: /const MAX_PINNED_CHARS = 24_000;/ },
      { file: CATALOG, pattern: /const DEFAULT_CONTEXT_BUDGET_CHARS = 32_000;/ },
      { file: CATALOG, pattern: /超过固定上下文预算/ }
    ],
    tests: [{ file: CATALOG_TEST, pattern: /Skill 固定上下文预算/ }]
  },
  {
    id: "R20",
    title: "Skill 资源必须是包内相对路径，拒绝 ../、绝对路径与符号链接逃逸",
    impl: [
      { file: CATALOG, pattern: /throw new Error\("resource 必须是 Skill 包内相对路径"\)/ },
      { file: CATALOG, pattern: /throw new Error\("Skill 资源路径越界（含符号链接逃逸）"\)/ }
    ],
    tests: [{ file: CATALOG_TEST, pattern: /拒绝 \.\.\/、绝对路径和符号链接逃逸/ }]
  },
  {
    id: "R21",
    title: "Skill 正文与资源拒绝二进制，并受 1MB / 512KB 上限约束",
    impl: [
      { file: CATALOG, pattern: /const MAX_RESOURCE_BYTES = 512 \* 1024;/ },
      { file: CATALOG, pattern: /throw new Error\("不支持读取二进制 Skill 资源"\)/ },
      { file: CATALOG, pattern: /SKILL\.md 超过 1MB 或不是普通文件/ }
    ],
    tests: [{ file: CATALOG_TEST, pattern: /拒绝二进制和超过大小上限的资源/ }]
  },
  {
    id: "R22",
    title: "只有已启用且受信任、且属于当前项目的 Skill 记录可见可读",
    impl: [
      { file: CATALOG, pattern: /if \(!record\.enabled \|\| !record\.trusted/ },
      { file: CATALOG, pattern: /export function visibleSkillRecord\(record: PluginRecordView, projectPath\?: string\)/ }
    ],
    tests: [{ file: CATALOG_TEST, pattern: /未授权、跨项目、双重项目冲突及越界入口不暴露目录元数据/ }]
  },
  {
    id: "R23",
    title: "启用、读正文与构建上下文前校验已安装内容（assertDeploymentContent）",
    impl: [
      { file: CATALOG, pattern: /assertDeploymentContent\(record\)/ },
      { file: ACTIVATION, pattern: /export function assertDeploymentContent\(record: PluginRecordView\)/ }
    ],
    tests: [{ file: DEPLOYMENT_TEST, pattern: /独立技能按声明式内容安装，启用前、文件变化后和禁用后均不向模型提供/ }]
  },
  {
    id: "R24",
    title: "Bot 技能单文件不超过 64 KiB，严格备份模式下技能数量不超过 32 项",
    impl: [
      { file: BOT_SKILLS, pattern: /技能超过备份上限/ },
      { file: BOT_SKILLS, pattern: /items\.length >= 32/ },
      { file: BOT_FILES, pattern: /export const BOT_FILE_MAX_BYTES = 64 \* 1024;/ }
    ],
    tests: [
      { file: BOT_SKILLS_TEST, pattern: /严格备份模式下单个 SKILL\.md 超过 64 KiB 被拒绝/ },
      { file: BOT_SKILLS_TEST, pattern: /严格备份模式下技能数量超过 32 项被拒绝/ }
    ]
  },
  {
    id: "R25",
    title: "云端 Bot 配置包技能最多 32 项、id 不区分大小写去重、单项正文不超过 64 KiB",
    impl: [
      { file: CLOUD_BOTS, pattern: /skills: z\.array\(skill\)\.max\(32\)\.refine/ },
      { file: CLOUD_BOTS, pattern: /"Bot 文件超过 64 KiB"/ }
    ],
    tests: [
      { file: CLOUD_BOTS_TEST, pattern: /skills\(33\)/ },
      { file: CLOUD_BOTS_TEST, pattern: /65537/ }
    ]
  }
];

/**
 * 无法静态核实或来源存疑的条目：只记录，不计入 pass/fail。
 */
const REPORT_ONLY = [
  {
    id: "N01",
    text: "SKILL_SCAN_FAILED 诊断（plugin-scanner/skills.ts 目录读取失败分支）需要真实 IO 失败，静态审计无法复现，未纳入断言。"
  },
  {
    id: "N02",
    text: "INVALID_FRONTMATTER 诊断的具体触发依赖 YAML 解析器失败细节，仓内无对应测试断言，仅记录。"
  },
  {
    id: "N03",
    text: "扫描器 frontmatterBytes 默认值 64 KiB（plugin-scanner/scanner.ts）在仓库文档中没有成文规则，来源存疑，仅记录不校验。"
  },
  {
    id: "N04",
    text: "仓库内不存在第一方 Skill 素材（无 .claude/skills、.agents/skills 等真实 SKILL.md），因此本审计只覆盖规则实现与测试覆盖，不校验真实 Skill 内容。"
  }
];

const cache = new Map();
function readText(relativePath) {
  if (!cache.has(relativePath)) {
    const absolute = path.join(ROOT, relativePath);
    cache.set(relativePath, fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : null);
  }
  return cache.get(relativePath);
}

/**
 * 结构匹配前的归一化：去掉块注释、行注释与全部空白，
 * 使判据只取决于代码结构而不受注释文案与排版影响。
 */
function normalizeStructure(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1")
    .replace(/\s+/g, "");
}

function checkAnchor(anchor) {
  const text = readText(anchor.file);
  if (text === null) return { ok: false, detail: `${anchor.file} 不存在` };
  if (anchor.structure) {
    const normalized = normalizeStructure(text);
    if (!anchor.structure.test(normalized)) {
      return { ok: false, detail: `${anchor.file} 未匹配结构 ${anchor.structure}（已去注释与空白）` };
    }
    return { ok: true, detail: `${anchor.file} ✓ 结构匹配 ${anchor.structure}（已去注释与空白）` };
  }
  if (!anchor.pattern.test(text)) return { ok: false, detail: `${anchor.file} 未匹配 ${anchor.pattern}` };
  return { ok: true, detail: `${anchor.file} ✓ ${anchor.pattern}` };
}

const lines = [];
let passed = 0;
let failed = 0;

lines.push("Skill 规则完整性静态审计（离线 / 零依赖 / 锚点校验）");
lines.push(`仓库根目录: ${ROOT}`);
lines.push(`规则总数: ${RULES.length}（每条要求实现锚点 + 测试锚点）`);
lines.push("");

for (const rule of RULES) {
  const problems = [];
  const details = [];
  for (const anchor of rule.impl) {
    const outcome = checkAnchor(anchor);
    details.push(`    impl  ${outcome.ok ? "[ok]" : "[缺失]"} ${outcome.detail}`);
    if (!outcome.ok) problems.push(outcome.detail);
  }
  for (const anchor of rule.tests) {
    const outcome = checkAnchor(anchor);
    details.push(`    test  ${outcome.ok ? "[ok]" : "[缺失]"} ${outcome.detail}`);
    if (!outcome.ok) problems.push(outcome.detail);
  }
  const ok = problems.length === 0;
  if (ok) passed += 1;
  else failed += 1;
  lines.push(`${ok ? "PASS" : "FAIL"} ${rule.id} ${rule.title}`);
  lines.push(...details);
  if (!ok) lines.push(`    → 失败原因: ${problems.join("; ")}`);
}

lines.push("");
lines.push("仅记录（不计入 pass/fail）:");
for (const item of REPORT_ONLY) lines.push(`  ${item.id} ${item.text}`);
lines.push("");
lines.push(`汇总: 规则 ${RULES.length} 条 → pass ${passed} / fail ${failed}；仅记录 ${REPORT_ONLY.length} 条`);

process.stdout.write(lines.join("\n") + "\n");
process.exitCode = failed === 0 ? 0 : 1;
