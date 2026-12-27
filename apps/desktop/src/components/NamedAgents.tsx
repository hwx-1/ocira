import React, { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, ArrowRight, Bot, Check, ChevronDown, CirclePause, Loader2, Pencil, Plus, Quote, RotateCcw, Square } from "lucide-react";
import type { BotInfo, CreateBotInput, LogicalModel, NamedAgentRun, TaskModelOption, UpdateBotInput } from "@myagent/protocol-sdk";
import { activeAgent, agentAvailable, retryableAgent } from "../lib/named-agent";
import { useI18n } from "../lib/i18n";
import { BotAvatar } from "./BotAvatar";
import { BotQuickCreateModal } from "./BotCreateFlow";
import { MenuItem, Picker } from "./Picker";
import { CopyButton } from "./thread/Markdown";

export type AgentProfiles = {
  create: (params: CreateBotInput) => Promise<BotInfo>;
  update: (id: string, patch: Omit<UpdateBotInput, "botId">) => Promise<BotInfo>;
  onModalChange?: (open: boolean) => void;
};

type PickerProps = {
  profiles: AgentProfiles;
  bots: BotInfo[];
  models: LogicalModel[];
  taskModels?: TaskModelOption[] | null;
  selectedId?: string;
  projectPath: string;
  disabled: boolean;
  onSelect: (bot: BotInfo) => void;
};

export function AgentPicker({ profiles, bots, models, taskModels, selectedId, projectPath, onSelect, disabled }: PickerProps) {
  const en = useI18n().lang === "en";
  const [query, setQuery] = useState("");
  const [dialog, setDialog] = useState<{ edit?: BotInfo } | null>(null);
  const candidates = bots.filter(bot => [bot.id, bot.name, bot.persona].some(text =>
    text?.toLowerCase().includes(query.trim().toLowerCase())));
  const openDialog = (edit?: BotInfo) => {
    setDialog({ edit });
    profiles.onModalChange?.(true);
  };
  const closeDialog = () => {
    setDialog(null);
    profiles.onModalChange?.(false);
  };
  React.useEffect(() => () => profiles.onModalChange?.(false), [profiles.onModalChange]);
  return <>
    <Picker icon={<Bot size={14} />} label={en ? "Agents" : "智能体"} disabled={disabled}
      title={en ? "Run an independent text task" : "独立调用智能体 · 也可以输入 @"}
      menuClassName="w-[310px] max-w-[calc(100vw-32px)]">
      {close => <>
        <div className="sticky top-0 z-10 space-y-1 bg-surface pb-1.5">
          <input type="search" value={query} autoFocus onChange={e => setQuery(e.target.value)}
            aria-label={en ? "Search agents" : "搜索智能体"} placeholder={en ? "Search by name or role" : "搜索名称或职责"}
            className="oc-field h-8 w-full rounded-lg px-2.5 text-xs text-fg" />
          <MenuItem primary={en ? "Create agent" : "新建智能体"} icon={<Plus size={14} />}
            onClick={() => { close(); setQuery(""); openDialog(); }} />
        </div>
        {candidates.length === 0 && <p className="px-2 py-3 text-xs text-fg-muted">
          {query ? (en ? "No matching agents" : "没有匹配的智能体") : (en ? "Create your first reusable agent." : "创建一个可重复使用的智能体。")}
        </p>}
        {candidates.map(bot => {
          const available = agentAvailable(bot, projectPath);
          const reason = !bot.enabled ? (en ? "Paused" : "已停用") : !available ? (en ? "Another project" : "其他项目专属") : "";
          const detail = [reason, bot.preferredModelId, bot.persona || bot.id].filter(Boolean).join(" · ");
          const edit = en ? `Edit ${bot.name}` : `编辑智能体 ${bot.name}`;
          return <div key={bot.id} className="flex min-w-0 items-center gap-1">
            <div className="min-w-0 flex-1">
              <MenuItem icon={<BotAvatar avatar={bot.avatar} size="sm" />} primary={bot.name} sub={detail}
                selected={bot.id === selectedId} disabled={!available || disabled} hint={`${detail} · ${bot.id}`}
                onClick={() => { close(); setQuery(""); onSelect(bot); }} />
            </div>
            <button type="button" title={edit} aria-label={edit} disabled={disabled}
              className="rounded-full p-2 text-fg-muted hover:bg-hover hover:text-fg"
              onClick={() => { close(); setQuery(""); openDialog(bot); }}><Pencil size={13} /></button>
          </div>;
        })}
      </>}
    </Picker>
    {dialog && <AgentProfileDialog profiles={profiles} bots={bots} models={models} taskModels={taskModels}
      disabled={disabled} editing={dialog.edit} onCancel={closeDialog} onSaved={bot => {
        closeDialog();
        if (!dialog.edit || selectedId === dialog.edit.id) onSelect(bot);
      }} />}
  </>;
}

/** Profile edits must not change a member’s project, role binding, permissions or automations. */
export function AgentProfileDialog({ profiles, bots, models, taskModels, disabled, editing, prefill, experts = [], onCancel, onSaved }:
  Pick<PickerProps, "profiles" | "bots" | "models" | "taskModels" | "disabled"> & {
    experts?: React.ComponentProps<typeof BotQuickCreateModal>["experts"];
    editing?: BotInfo; prefill?: Pick<BotInfo, "name" | "persona">; onCancel: () => void; onSaved: (bot: BotInfo) => void;
  }) {
  const { t } = useI18n();
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const save = async (input: CreateBotInput) => {
    if (savingRef.current) return;
    if (disabled) {
      setError(t("team.reconnect"));
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      setError(undefined);
      // Preserve existing project, expert, approvals, automation and SOUL settings.
      const bot = editing ? await profiles.update(editing.id, {
        name: input.name, persona: input.persona,
        ...(input.avatar !== editing.avatar ? { avatar: input.avatar } : {}),
        preferredModelId: input.preferredModelId ?? null, reasoningEffort: input.reasoningEffort
      }) : await profiles.create(input);
      onSaved(bot);
    } catch {
      setError(t("team.saveFailed"));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  return createPortal(<BotQuickCreateModal open agentProfile={{ edit: editing, prefill, error }} busy={saving} onCancel={onCancel}
    templates={[]} loadingTemplates={false} experts={experts} models={models} taskModels={taskModels} projects={[]}
    existingBots={bots} onSubmit={save} onImport={() => { throw new Error("Unsupported agent import"); }} />, document.body);
}

const labels = {
  queued: ["排队中", "Queued"], running: ["执行中", "Running"], completed: ["已完成", "Completed"],
  failed: ["失败", "Failed"], cancelled: ["已取消", "Cancelled"], interrupted: ["已中断", "Interrupted"]
};

export function NamedAgentCard({ run, avatar, disabled, busy, stale, onCancel, onRetry, onQuote }: {
  run: NamedAgentRun;
  avatar?: string;
  disabled: boolean;
  busy: boolean;
  stale: boolean;
  onCancel: (run: NamedAgentRun) => Promise<void>;
  onRetry: (run: NamedAgentRun) => Promise<boolean>;
  onQuote?: (run: NamedAgentRun) => void;
}) {
  const en = useI18n().lang === "en";
  const [pending, setPending] = useState(false);
  const live = activeAgent(run);
  const failed = run.status === "failed" || run.status === "interrupted";
  const offline = live && (disabled || stale);
  const Icon = offline ? CirclePause : live ? Loader2 : run.status === "completed" ? Check : failed ? AlertCircle : Square;
  const status = offline ? (en ? "Status unavailable" : "状态待同步") : labels[run.status]?.[en ? 1 : 0] ?? run.status;
  const action = live ? (en ? "Cancel" : "取消") : (en ? "Retry" : "重试");
  const handle = async () => {
    if (pending || disabled || (!live && busy)) return;
    setPending(true);
    try { await (live ? onCancel(run) : onRetry(run)); } finally { setPending(false); }
  };
  return <article id={`agent-run-${run.id}`} data-agent-status={run.status} aria-label={run.botName}
    className="min-w-0 scroll-mt-4 space-y-2 py-2 text-[12px] text-fg-muted">
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <BotAvatar avatar={avatar} size="sm" />
        <strong className="max-w-[200px] truncate font-medium text-fg" title={run.botName}>{run.botName}</strong>
        {run.retryOf && <span title={run.retryOf}>{en ? "Retry" : "重试"}</span>}
      </span>
      <span className="max-w-[210px] truncate text-[11px] text-fg-faint">
        {[run.actualModelId || run.preferredModelId || (en ? "Automatic" : "自动模型"),
          run.reasoningEffort !== "default" && run.reasoningEffort].filter(Boolean).join(" · ")}
      </span>
      <span role="status" className={`inline-flex items-center gap-1 ${failed ? "text-red" : live && !offline ? "text-accent" : ""}`}>
        <Icon size={12} className={live && !offline ? "motion-safe:animate-spin" : ""} />{status}
      </span>
      {run.result && <CopyButton text={run.result} />}
      {run.status === "completed" && run.result && onQuote && <button type="button"
        title={en ? "Append to this chat draft. Nothing is sent automatically." : "追加到当前对话草稿，不会自动发送。"}
        className="inline-flex items-center gap-1 rounded-full px-2 py-1 hover:bg-hover hover:text-fg"
        onClick={() => onQuote(run)}>
        <Quote size={12} />{en ? "Quote in chat" : "引用到对话"}
      </button>}
      {(live || retryableAgent(run)) && <button type="button" aria-label={`${action} ${run.botName}`}
        disabled={pending || disabled || (!live && busy)} onClick={() => void handle()}
        title={live ? action : (en ? "Retry this text with the current profile" : "按当前智能体配置重试这条任务")}
        className="inline-flex items-center gap-1 rounded-full bg-subtle px-2.5 py-1 text-fg hover:bg-hover disabled:opacity-50">
        {live ? <Square size={10} /> : <RotateCcw size={11} />}{action}
      </button>}
    </div>
    {run.error && <p role="alert" className="break-words text-red">{run.error}</p>}
    {run.result && <div className="whitespace-pre-wrap break-words text-[13.5px] leading-[1.75] text-fg">{run.result}</div>}
  </article>;
}

/** No invented graph steps: only the parent conversation and its actual live children. */
export function AgentActivity({ runs, stale, botsById }: {
  runs: NamedAgentRun[];
  stale: boolean;
  botsById?: ReadonlyMap<string, Pick<BotInfo, "avatar">>;
}) {
  const en = useI18n().lang === "en";
  const [folded, setFolded] = useState(false);
  const active = runs.filter(activeAgent);
  if (!active.length) return null;
  return <aside data-agent-activity className="mb-2 rounded-2xl bg-subtle/70 px-3 py-1.5 text-xs text-fg-muted">
    <button type="button" className="flex w-full items-center gap-2 py-1 text-left font-medium text-fg"
      aria-expanded={!folded} onClick={() => setFolded(value => !value)}>
      {stale ? <CirclePause size={13} /> : <Loader2 className="motion-safe:animate-spin text-accent" size={13} />}
      {en ? "Agent activity" : "智能体活动"} · {active.length}
      <ChevronDown size={13} className={`ml-auto ${folded ? "-rotate-90" : ""}`} />
    </button>
    {!folded && <div className="max-h-24 overflow-y-auto">
      {active.map(run => <button type="button" key={run.id}
        onClick={() => document.getElementById(`agent-run-${run.id}`)?.scrollIntoView({ block: "center", behavior: "instant" })}
        className="flex w-full min-w-0 items-center gap-2 rounded-lg py-1 text-left hover:text-fg">
        <span className="shrink-0">{en ? "Chat" : "当前对话"}</span><ArrowRight size={12} className="shrink-0 text-accent" />
        <BotAvatar avatar={botsById?.get(run.botId)?.avatar} size="xs" />
        <span className="max-w-[32%] truncate font-medium text-fg">{run.botName}</span>
        <span className="min-w-0 flex-1 truncate">{run.prompt}</span>
        <span className="shrink-0">{stale ? (en ? "Status unavailable" : "待同步") : labels[run.status][en ? 1 : 0]}</span>
      </button>)}
    </div>}
  </aside>;
}
