import React, { useState } from "react";
import { BookOpen, Brain, Check, ChevronDown, ChevronRight, Clock3, FileText, Loader2, Zap } from "lucide-react";
import type { BotChatActionProposal } from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { useI18n } from "../lib/i18n";

interface BotActionCardsProps {
  botId: string;
  proposals: BotChatActionProposal[];
}

export function BotActionCards({ botId, proposals }: BotActionCardsProps) {
  if (!proposals.length) return null;
  return (
    <div className="flex w-full max-w-[680px] flex-col gap-2 pt-0.5">
      {proposals.map((proposal, index) => (
        <SingleBotActionCard key={`${proposal.type}-${index}`} botId={botId} proposal={proposal} />
      ))}
    </div>
  );
}

function SingleBotActionCard({ botId, proposal }: { botId: string; proposal: BotChatActionProposal }) {
  const { lang } = useI18n();
  const isEn = lang === "en";
  const [status, setStatus] = useState<"idle" | "applying" | "applied">("idle");
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  const meta = (() => {
    switch (proposal.type) {
      case "update_soul":
        return {
          icon: <FileText size={13} className="text-blue" />,
          title: proposal.title || (isEn ? "Update SOUL.md" : "更新 SOUL.md"),
          subtitle: proposal.summary || (isEn ? "Save updated responsibilities and boundaries" : "保存新的职责定位与工作方式"),
          cta: isEn ? "Apply to SOUL.md" : "应用到 SOUL.md",
          preview: proposal.content
        };
      case "append_memory":
        return {
          icon: <Brain size={13} className="text-amber" />,
          title: proposal.title || (isEn ? "Save to MEMORY.md" : "写入长期记忆 (MEMORY.md)"),
          subtitle: proposal.summary || proposal.entry,
          cta: isEn ? "Save memory" : "写入记忆",
          preview: proposal.entry
        };
      case "save_topic_memory":
        return {
          icon: <BookOpen size={13} className="text-green" />,
          title: proposal.title || (isEn ? `Save memory/${proposal.topic}.md` : `保存主题记忆 memory/${proposal.topic}.md`),
          subtitle: proposal.summary || `memory/${proposal.topic}.md`,
          cta: isEn ? "Save topic" : "保存主题",
          preview: proposal.content
        };
      case "enable_automation":
        return {
          icon: <Clock3 size={13} className="text-blue" />,
          title:
            proposal.title ||
            (proposal.enabled !== false
              ? isEn
                ? "Enable automation"
                : "启用自动化任务"
              : isEn
                ? "Pause automation"
                : "暂停自动化任务"),
          subtitle: proposal.summary || `ID: ${proposal.automationId}`,
          cta: proposal.enabled !== false ? (isEn ? "Enable now" : "立即启用") : isEn ? "Pause now" : "暂停",
          preview: ""
        };
      case "create_automation":
        return {
          icon: <Zap size={13} className="text-amber" />,
          title: proposal.title || (isEn ? `Create automation: ${proposal.name}` : `新建自动化：${proposal.name}`),
          subtitle:
            proposal.summary ||
            `${proposal.triggerType}${proposal.schedule ? ` · ${proposal.schedule}` : ""} · ${proposal.isolation ?? "worktree"}`,
          cta: isEn ? "Create automation" : "创建自动化",
          preview: proposal.prompt
        };
    }
  })();

  const apply = async () => {
    if (status !== "idle") return;
    setStatus("applying");
    setError(null);
    try {
      switch (proposal.type) {
        case "update_soul":
          await daemonRpc.request("bot.files.save", { botId, file: "SOUL.md", content: proposal.content });
          break;
        case "append_memory":
          await daemonRpc.request("bot.memory.append", { botId, entry: proposal.entry });
          break;
        case "save_topic_memory":
          await daemonRpc.request("bot.memory.topic.save", {
            botId,
            topic: proposal.topic,
            content: proposal.content
          });
          break;
        case "enable_automation":
          await daemonRpc.request("bot.automation.update", {
            automationId: proposal.automationId,
            enabled: proposal.enabled !== false
          });
          break;
        case "create_automation":
          await daemonRpc.request("bot.automation.create", {
            botId,
            name: proposal.name,
            prompt: proposal.prompt,
            triggerType: proposal.triggerType,
            schedule: proposal.schedule ?? undefined,
            isolation: proposal.isolation ?? "worktree",
            enabled: proposal.enabled !== false
          });
          break;
      }
      setStatus("applied");
    } catch (err) {
      setStatus("idle");
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-2xs">
      <div className="flex items-center gap-2.5 px-3 py-2.5">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-subtle">
          {meta.icon}
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-semibold text-fg">{meta.title}</div>
          <div className="truncate text-[11px] text-fg-muted">{meta.subtitle}</div>
        </div>
        {meta.preview && (
          <button
            type="button"
            className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-1 text-[11px] text-fg-faint hover:bg-hover hover:text-fg"
            onClick={() => setExpanded((v) => !v)}
          >
            <span>{expanded ? (isEn ? "Hide" : "收起") : isEn ? "Preview" : "预览"}</span>
            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>
        )}
        <button
          type="button"
          disabled={status !== "idle"}
          onClick={() => void apply()}
          className={`inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1 text-[11.5px] font-medium transition-colors ${
            status === "applied"
              ? "bg-green-bg text-green"
              : "bg-accent text-accent-contrast hover:opacity-90 disabled:opacity-60"
          }`}
        >
          {status === "applying" && <Loader2 size={11} className="animate-spin" />}
          {status === "applied" && <Check size={11} />}
          <span>{status === "applied" ? (isEn ? "Applied" : "已应用") : meta.cta}</span>
        </button>
      </div>
      {expanded && meta.preview && (
        <pre className="max-h-48 overflow-auto border-t border-line bg-subtle/50 px-3 py-2 font-code text-[11px] leading-relaxed whitespace-pre-wrap text-fg-muted">
          {meta.preview}
        </pre>
      )}
      {error && (
        <div className="border-t border-red/20 bg-red-bg px-3 py-1.5 text-[11px] text-red">
          {error}
        </div>
      )}
    </div>
  );
}
