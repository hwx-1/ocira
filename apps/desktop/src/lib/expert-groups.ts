import { EXPERT_DOMAIN_META, type ExpertConfig, type ExpertDomain } from "@myagent/protocol-sdk";

export interface ExpertDomainGroup {
  domain: ExpertDomain;
  label: string;
  experts: ExpertConfig[];
}

export function groupExpertsByDomain(experts: ExpertConfig[]): ExpertDomainGroup[] {
  const order: ExpertDomain[] = ["engineering", "ai-data", "product-design", "business", "general"];
  return order
    .map((domain) => ({
      domain,
      label: EXPERT_DOMAIN_META[domain].label,
      experts: experts.filter((expert) => expert.domain === domain)
    }))
    .filter((group) => group.experts.length > 0);
}

export function filterExperts(experts: ExpertConfig[], query: string): ExpertConfig[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return experts;
  return experts.filter((expert) =>
    [expert.name, expert.id, expert.description, expert.domain, ...expert.skills]
      .join(" ")
      .toLowerCase()
      .includes(needle)
  );
}

export function expertCapabilityLabel(expert: ExpertConfig): string {
  const labels: Record<string, string> = {
    read: "只读",
    code: "读写",
    terminal: "终端",
    git: "Git",
    delegate: "协作",
    computer: "电脑",
    all: "全部工具"
  };
  return expert.capabilities.map((capability) => labels[capability] ?? capability).join(" · ");
}
