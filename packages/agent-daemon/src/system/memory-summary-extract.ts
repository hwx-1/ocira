import { formatMemorySummaryInsight, MEMORY_SUMMARY_CHOICES, MEMORY_SUMMARY_LABELS, type MemorySummaryInsight } from "@myagent/protocol-sdk";
import { incidentFacts } from "./memory-summary-incident.js";
import { isSafeSummarySource, isSafeSummaryText } from "./memory-capture-policy.js";

/** A local, deliberately conservative alternative to sending old conversations
 * to a new model. Only fixed, descriptive facts leave this function. No free
 * prose, shell syntax, paths, pasted instructions or task output can be replayed. */
const topics: Record<string, { label: string; choices: Record<string, RegExp> }> = {
  dependencies: { label: "依赖管理", choices: {
    pnpm: /\bpnpm\b/iu, npm: /\bnpm\b/iu, Yarn: /\byarn\b/iu, Bun: /\bbun\b/iu
  } },
  frontend: { label: "前端框架", choices: {
    React: /\breact(?:\.js)?\b/iu, Vue: /\bvue(?:\.js)?(?:\s*[23])?\b/iu,
    Svelte: /\bsvelte\b/iu, Angular: /\bangular\b/iu
  } },
  language: { label: "开发语言", choices: {
    TypeScript: /\b(?:typescript|ts)\b/iu, JavaScript: /\b(?:javascript|js)\b/iu,
    Python: /\bpython(?:3)?\b/iu, Rust: /\brust\b/iu, Swift: /\bswift\b/iu
  } },
  test: { label: "测试工具", choices: {
    Vitest: /\bvitest\b/iu, Jest: /\bjest\b/iu, pytest: /\bpytest\b/iu,
    Playwright: /\bplaywright\b/iu, Cypress: /\bcypress\b/iu
  } },
  format: { label: "代码格式", choices: {
    Prettier: /\bprettier\b/iu, Biome: /\bbiome\b/iu, "两空格缩进": /(?:两|二|2)\s*(?:个)?空格缩进|\b(?:2|two)[ -]space indent/iu,
    "四空格缩进": /(?:四|4)\s*(?:个)?空格缩进|\b(?:4|four)[ -]space indent/iu
  } },
  reply: { label: "回复语言", choices: {
    "中文": /(?:中文|汉语)(?:回复|回答|沟通)|(?:回复|回答|沟通).{0,8}(?:中文|汉语)|\b(?:reply|respond|answer) in (?:chinese|mandarin)\b/iu,
    "英文": /英文(?:回复|回答|沟通)|(?:回复|回答|沟通).{0,8}英文|\b(?:reply|respond|answer) in english\b/iu
  } },
  layout: { label: "界面布局", choices: {
    "简约风格": /(?:界面|布局|页面|UI|设计).{0,12}(?:简约|简洁|极简)|\bminimal(?:ist)? (?:layout|design|ui)\b/iu
  } },
  style: { label: "样式方案", choices: {
    "Tailwind CSS": /\btailwind(?:\s*css)?\b/iu, "CSS Modules": /\bcss modules?\b/iu,
    "Sass": /\b(?:sass|scss)\b/iu
  } },
  loading: { label: "列表加载", choices: {
    "分页加载": /分页(?:加载)?|\bpagination\b/iu, "全量加载": /全量加载|\bloading all items\b/iu, "懒加载": /懒加载|\blazy loading\b/iu
  } },
  updates: { label: "消息更新", choices: {
    "轮询": /轮询|\bpolling\b/iu, WebSocket: /\bwebsockets?\b/iu
  } },
  architecture: { label: "架构方案", choices: {
    "模块化单体": /模块化单体|\bmodular monolith\b/iu, "微服务": /微服务|\bmicroservices?\b/iu,
    "事件驱动": /事件驱动|\bevent-driven architecture\b/iu
  } },
  storage: { label: "数据存储", choices: {
    SQLite: /\bsqlite\b/iu, PostgreSQL: /\bpostgres(?:ql)?\b/iu, Redis: /\bredis\b/iu
  } }
};

type OwnerInsight = Exclude<MemorySummaryInsight, { kind: "verification" }>;
export interface ProjectFact { topic: string; value: string; content: string; insight?: OwnerInsight }

const benefits: Record<string, RegExp> = {
  "节省磁盘空间": /^(?:节省磁盘空间|减少磁盘占用|saves? disk space)$/iu,
  "缩短安装时间": /^(?:缩短安装时间|安装更快|installs? faster|speeds? up installation)$/iu,
  "与现有配置兼容": /^(?:与现有配置兼容|compatible with the existing configuration)$/iu,
  "复用现有代码": /^(?:复用现有代码|reuses? existing code)$/iu,
  "减少重复请求": /^(?:减少重复请求|reduces? duplicate requests)$/iu,
  "缩短首屏加载时间": /^(?:缩短首屏加载时间|首屏加载更快|speeds? up initial load)$/iu,
  "降低内存占用": /^(?:(?:降低|减少)内存占用|uses? less memory|reduces? memory usage)$/iu,
  "提高类型安全性": /^(?:提高类型安全性|类型更安全|improves? type safety)$/iu,
  "缩短测试时间": /^(?:缩短测试时间|测试更快|runs? tests faster)$/iu,
  "减少样式冲突": /^(?:减少样式冲突|reduces? style conflicts)$/iu,
  "降低部署复杂度": /^(?:降低部署复杂度|简化部署|simplif(?:y|ies) deployment)$/iu,
  "支持独立部署": /^(?:支持独立部署|支持独立发布|supports? independent deployment)$/iu,
  "减少模块耦合": /^(?:减少模块耦合|降低模块耦合|reduces? module coupling)$/iu,
  "支持离线使用": /^(?:支持离线使用|支持离线工作|supports? offline use)$/iu
};
const failures: Record<string, RegExp> = {
  "与现有配置不兼容": /^(?:与现有配置不兼容|incompatible with the existing configuration)$/iu,
  "依赖冲突": /^(?:依赖冲突|dependency conflicts?)$/iu,
  "锁文件冲突": /^(?:锁文件冲突|lockfile conflicts?)$/iu,
  "首屏卡顿": /^(?:首屏卡顿|sluggish initial load)$/iu,
  "内存占用过高": /^(?:内存占用过高|excessive memory usage|used too much memory)$/iu,
  "重复请求": /^(?:重复请求|duplicate requests)$/iu,
  "测试不稳定": /^(?:测试不稳定|flaky tests)$/iu,
  "样式冲突": /^(?:样式冲突|style conflicts?)$/iu,
  "构建失败": /^(?:构建失败|build failures?)$/iu
};

// Both sides must match: no free-form reason, substring match, inferred
// causality from timing, or advice attributed to a different speaker.
function ownerInsight(text: string): ProjectFact | undefined {
  const sentence = text.replace(/[。.！!]$/u, "").replace(/\s+/gu, " ");
  const settled = /^(?:本项目|这个项目|我们团队)\s*(?:已决定|决定|最终决定|最终|正式|已确定|确定)\s*(?:采用|选用|选择|使用|用)/u.test(sentence)
    || /^(?:this project|our team) (?:decided to|definitively|ultimately|finally|formally) /iu.test(sentence);
  const match = /^(?:本项目|这个项目|我们团队)\s*(?:统一|默认|已决定|决定|已经|已|最终决定|最终|正式|已确定|确定)?\s*(采用|使用|选用|选择|用|放弃|弃用|淘汰|排除|不再使用)\s*([^,]{1,40}?)\s*,?\s*(?:因为|原因是|理由是|为了)\s*(.+)$/u.exec(sentence)
    ?? /^(?:this project|our team) (?:(?:always|ultimately|finally|formally|definitively|decided to) )?(uses?|chose|choose|adopted|adopt|rejected|dropped|ruled out) (.{1,40}?),? (?:because |due to |to )(.+)$/iu.exec(sentence);
  if (!match) return;
  const [, verb, subject, explanation] = match;
  const rejected = /^(?:放弃|弃用|淘汰|排除|不再使用|rejected|dropped|ruled out)$/iu.test(verb);
  const reason = explanation.replace(/^(?:能(?:够)?|可以|会(?:导致|造成)?|导致|造成|出现(?:了)?|it (?:is |was |caused |can )?)/iu, "");
  const allowed = rejected ? failures : benefits;
  const detail = Object.keys(allowed).find(key => allowed[key].test(reason));
  if (!detail) return;
  for (const [topic, { label }] of Object.entries(topics)) {
    const choice = MEMORY_SUMMARY_CHOICES[label].find(item => [item, MEMORY_SUMMARY_LABELS[item]]
      .some(name => name?.toLowerCase() === subject.trim().toLowerCase()));
    if (!choice) continue;
    const insight: OwnerInsight = rejected
      ? { kind: "ruled-out", topic: label, choice, reason: detail }
      : { kind: "decision", topic: label, choice, rationale: detail, ...(settled && { confirmed: true }) };
    return { topic, value: choice, content: formatMemorySummaryInsight(insight), insight };
  }
}


/** Require a durable, affirmative preference. A negative/ambiguous mention
 * suppresses the topic for this batch rather than reversing its meaning. */
export function extractProjectFacts(raw: string): ProjectFact[] {
  if (raw.length > 260) return [];
  // “已确认” is generally unsafe in permission-related instructions. Treat it
  // as a report marker only after an explicit project subject and only in a
  // full matching owner statement; never allow looser preference extraction,
  // command evidence or explicit memory capture through this grammar.
  const declaration = raw.replace(/^((?:本项目|这个项目|我们团队) *)已确认/u, "$1已明确");
  if (!isSafeSummarySource(declaration)) return [];
  const text = declaration.normalize("NFKC").trim();
  if (declaration !== raw) {
    const decision = ownerInsight(text.replace(/已明确\s*(?=采用|选择|选用|使用|用)/u, "已确定"));
    if (decision?.insight?.kind === "decision" && decision.insight.confirmed) return [decision];
    return incidentFacts(text);
  }
  if (!isSafeSummaryText(raw)) {
    // A denial can veto an otherwise valid conclusion in this project even
    // without repeating “this project”. It cannot contribute new evidence.
    if (!/不是|并非|误判|无效|不再适用|不成立|不使用|不再使用|\b(?:incorrect|wrong|not|misdiagnosed|no longer)\b/iu.test(text)) return [];
    const disputed = incidentFacts(text).filter(item => !item.content);
    for (const [topic, { choices }] of Object.entries(topics)) {
      if (Object.values(choices).some(re => re.test(text))) disputed.push({ topic, value: "", content: "" });
    }
    return disputed;
  }
  const insight = ownerInsight(text);
  if (insight) return [insight];
  const incident = incidentFacts(text);
  if (incident.length) return incident;
  // A causal or rejected claim that could not be parsed exactly is neither
  // a bare preference nor positive evidence for a subset of the sentence.
  const uncertain = /因为|原因|理由|为了|导致|失败|冲突|排除|放弃|尝试|试过|改用|尚未|没有|未使用|到底|可能|据说|比如|举例|建议|据称|\b(?:because|due to|rejected|dropped|ruled out|failed|tried|suggests?|reportedly|perhaps|either|didn|isn|can|should)\b/iu.test(text) || /[？?]|不|别|禁止|拒绝|避免|放弃|取消|淘汰|移除|弃用|改为|替换|假如|例如|是否|如果|考虑|建议|能否|可以吗|\b(?:no|not|never|avoid|stop|unless|except|without|remove|rather|instead|drop|if|maybe|consider|might|would|could|example|or|vs|versus)\b|或(?:者)?/iu.test(text);
  const affirmative = /使用|采用|用|选|偏好|约定|保持|统一|默认|要求|规范|\b(?:use|uses|using|prefer|prefers|standardize on|adopt|always|by default)\b/iu.test(text);
  const facts: ProjectFact[] = [];
  for (const [topic, { label, choices }] of Object.entries(topics)) {
    const hits = Object.keys(choices).filter(key => choices[key].test(text));
    if (!hits.length) continue;
    const value = affirmative && !uncertain && hits.length === 1 ? hits[0] : "";
    facts.push({ topic, value, content: value ? "多个独立会话中，用户对本项目的" + label + "偏好一致：" + value + "。" : "" });
  }
  return facts;
}
