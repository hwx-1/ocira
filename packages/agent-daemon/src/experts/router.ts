import type { ExpertConfig, ExpertDomain, ExpertRouteMatch } from "@myagent/protocol-sdk";
import { compileRetrieval } from "../rag/hybrid.js";
import type { EmbeddingModel } from "../rag/vector.js";

const DOMAIN_HINTS: Record<ExpertDomain, string[]> = {
  engineering: [
    "代码", "开发", "前端", "后端", "接口", "api", "react", "node", "typescript", "bug", "修复", "重构",
    "测试", "构建", "类型", "数据库", "sql", "部署", "运维", "安全", "漏洞", "评审", "性能", "架构", "移动端"
  ],
  "ai-data": [
    "ai", "llm", "大模型", "prompt", "rag", "向量", "embedding", "评测", "数据集", "数据分析", "爬虫", "抓取", "机器学习"
  ],
  "product-design": [
    "产品", "需求", "prd", "用户", "交互", "ux", "ui", "视觉", "设计", "原型", "调研报告", "文案", "文档", "本地化"
  ],
  business: [
    "项目", "排期", "风险", "商业", "市场", "竞品", "运营", "增长", "财务", "法务", "合规", "合同", "总结", "调研"
  ],
  general: ["总结", "分析", "整理", "计划", "协助"]
};

const SEMANTIC_THRESHOLD = 0.42;

function tokens(text: string): string[] {
  const lower = text.toLowerCase();
  const words = lower.match(/[a-z0-9][a-z0-9_+#.-]{1,}|[\u4e00-\u9fa5]{2,}/g) ?? [];
  // 中文连续串再切出常见二字片段，提升「帮我做前端性能优化」与「前端性能」的重合率。
  const fragments: string[] = [];
  for (const word of words) {
    if (!/[\u4e00-\u9fa5]/.test(word)) continue;
    for (let size = 2; size <= 4; size++) {
      for (let i = 0; i + size <= word.length; i++) fragments.push(word.slice(i, i + size));
    }
  }
  return [...new Set([...words, ...fragments])];
}

function includesNeedle(haystack: string, needle: string): boolean {
  return needle.length >= 2 && haystack.includes(needle.toLowerCase());
}

/**
 * 本地混合语义候选排序（词法 + 本机 Blink 256 维向量）：
 * 不依赖额外远程模型调用，且在无本地向量模型时自动退化为纯词法打分。
 * 主控仍可结合 DAG 上下文做最终选择；显式专家由调用方直接放行。
 */
export function rankExperts(
  experts: ExpertConfig[],
  prompt: string,
  limit = 8,
  model?: () => EmbeddingModel | undefined
): ExpertRouteMatch[] {
  const query = prompt.toLowerCase();
  const queryTokens = new Set(tokens(prompt));
  const retrieval = compileRetrieval(prompt, model);

  const matches = experts.map((expert) => {
    let score = 0;
    const reasons: string[] = [];
    const name = expert.name.toLowerCase();

    if (includesNeedle(query, expert.id) || query.includes(name)) {
      score += 120;
      reasons.push("用户明确指定");
    }

    for (const skill of expert.skills) {
      const needle = skill.toLowerCase().trim();
      if (!needle) continue;
      if (includesNeedle(query, needle)) {
        score += 34;
        reasons.push(`擅长「${skill}」`);
      } else if (queryTokens.has(needle)) {
        score += 24;
        reasons.push(`匹配关键词「${skill}」`);
      } else {
        const skillTokens = tokens(skill);
        const overlap = skillTokens.filter((token) => queryTokens.has(token) && token.length >= 2);
        if (overlap.length > 0) {
          score += Math.min(18, overlap.length * 5);
          if (reasons.length < 3) reasons.push(`相关技能「${skill}」`);
        }
      }
    }

    const descTokens = tokens(expert.description);
    const descOverlap = descTokens.filter((token) => token.length >= 2 && queryTokens.has(token)).length;
    if (descOverlap > 0) {
      score += Math.min(16, descOverlap * 4);
      if (reasons.length < 3) reasons.push("职责与需求相关");
    }
    if (includesNeedle(query, name) || (name.length >= 3 && query.includes(name.slice(0, -2)))) {
      score += 18;
      if (reasons.length < 3) reasons.push("名称匹配");
    }

    const domainHits = DOMAIN_HINTS[expert.domain].filter((hint) => includesNeedle(query, hint)).length;
    if (domainHits > 0) {
      score += Math.min(12, domainHits * 3);
      if (reasons.length === 0) reasons.push(`属于${domainLabel(expert.domain)}领域`);
    }

    // 复用本机 Blink 64M int8 向量通道，补齐跨语言/同义改写召回（无模型时返回 undefined）。
    const profileText = `${expert.name} ${expert.description} ${expert.skills.slice(0, 12).join(" ")}`.slice(0, 800);
    const similarity = retrieval.similarity?.(profileText);
    if (similarity !== undefined && similarity >= SEMANTIC_THRESHOLD) {
      score += Math.round(8 + 28 * (similarity - SEMANTIC_THRESHOLD));
      if (reasons.length < 3) reasons.push("语义高度相关");
    }

    // 有交付清单的专家通常更适合作为执行候选；只做轻微加权，不压过语义匹配。
    if (expert.verification.length > 0) score += 1;
    if (score === 0) reasons.push("可作为通用候选");
    return { expert, score, reasons: [...new Set(reasons)].slice(0, 3) };
  });

  return matches
    .sort((a, b) => b.score - a.score || a.expert.name.localeCompare(b.expert.name, "zh-CN"))
    .slice(0, Math.max(1, limit));
}

export function domainLabel(domain: ExpertDomain): string {
  return {
    engineering: "研发工程",
    "ai-data": "AI 与数据",
    "product-design": "产品与设计",
    business: "经营通用",
    general: "通用"
  }[domain];
}

/** 计划模型给出不存在 / 已停用 ID 时的确定性兜底。 */
export function resolveExpertCandidate(
  experts: ExpertConfig[],
  requestedId: string | undefined,
  instruction: string,
  fallback?: ExpertConfig
): ExpertConfig {
  if (requestedId) {
    const exact = experts.find((expert) => expert.id === requestedId);
    if (exact) return exact;
  }
  const ranked = rankExperts(experts, instruction, 1)[0]?.expert;
  return ranked ?? fallback ?? experts[0];
}

export function hasCapability(expert: ExpertConfig, capability: "code" | "terminal"): boolean {
  return expert.capabilities.includes("all") || expert.capabilities.includes(capability);
}
