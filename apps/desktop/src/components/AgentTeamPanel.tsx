import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft, ArrowUpRight, ChevronRight, CirclePause, Loader2, MessageSquare, Pencil, Plus,
  RefreshCw, Search, Settings2, UsersRound, X
} from "lucide-react";
import type { BotInfo, GroupInfo, LogicalModel, ProjectInfo, TaskModelOption } from "@myagent/protocol-sdk";
import { readBotExpert } from "../lib/bot-identity";
import { useDialogFocus } from "../lib/dialog-focus";
import { selectExpertByOffset } from "../lib/expert-editor";
import { useI18n } from "../lib/i18n";
import { agentAvailable } from "../lib/named-agent";
import { baseName } from "../lib/workspace-types";
import { BotAvatar } from "./BotAvatar";
import { ExpertsPanel, type ExpertsPanelProps } from "./ExpertsPanel";
import { AgentProfileDialog, type AgentProfiles } from "./NamedAgents";
import { TeamNavigation } from "./TeamNavigation";
import { Button } from "./settings/primitives";

type Props = ExpertsPanelProps & {
  bots: BotInfo[];
  projects: ProjectInfo[];
  groups: GroupInfo[];
  models: LogicalModel[];
  taskModels?: TaskModelOption[] | null;
  profiles: AgentProfiles;
  chatProject: string;
  chatBusy: boolean;
  onSync: () => Promise<void>;
  onUseAgent: (id: string) => void;
  onChat: (id: string) => void;
  onManage: (id: string) => void;
};

const ICON = "oc-button oc-button--icon oc-button--compact";
const NOTE = "m-0 text-xs leading-relaxed text-fg-muted";
const SECTION = "m-0 mb-2 text-[13px] font-semibold text-fg";

function MemberField({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="grid min-w-0 grid-cols-[minmax(84px,28%)_1fr] gap-x-3 text-[12.5px] leading-relaxed">
    <dt className="text-fg-muted">{label}</dt>
    <dd className="m-0 min-w-0 break-words text-fg [overflow-wrap:anywhere]">{children}</dd>
  </div>;
}

function MemberDetail({ member, experts, models, taskModels, projects, groups, chatProject, chatBusy,
  disabled, onUseAgent, onChat, onManage, onEdit, onTemplate }: Pick<Props,
  "experts" | "models" | "taskModels" | "projects" | "groups" | "chatProject" | "chatBusy" | "onUseAgent" | "onChat" | "onManage"> & {
    member: BotInfo; disabled: boolean; onEdit: () => void; onTemplate: (id: string) => void;
  }) {
  const { t, lang } = useI18n();
  const binding = readBotExpert(member);
  const templateId = binding.expertId || binding.legacyExpertId;
  const template = templateId && experts.find(item => item.id === templateId);
  const project = member.projectPath;
  const memberships = groups.filter(group => group.memberIds.includes(member.id));
  const modelId = member.preferredModelId;
  const routes = taskModels?.filter(route => (route.logicalModelId ?? route.id) === modelId);
  const model = models.find(item => item.id === modelId)?.displayName ?? routes?.[0]?.displayName ?? modelId;
  const requiresApi = modelId && routes?.length && routes.every(route => route.source === "local" || route.providerId);
  const reason = !member.enabled ? "team.pausedHint"
    : !agentAvailable(member, chatProject) ? "team.projectHint"
    : requiresApi ? "team.modelHint" : chatBusy ? "team.busy" : null;
  const updated = new Date(member.updatedAt);
  return <article data-team-detail={member.id} className="grid min-w-0 gap-5 [overflow-wrap:anywhere]">
    <header className="flex min-w-0 flex-wrap items-center gap-3">
      <BotAvatar avatar={member.avatar} size="xl" />
      <div className="min-w-0 flex-1">
        <h3 className="m-0 text-[21px] font-semibold leading-tight tracking-[-0.02em] text-fg">{member.name}</h3>
        <p className="mt-1 mb-0 text-[11.5px] text-fg-muted">
          {t(member.enabled ? "expertLibrary.enabled" : "expertLibrary.disabled")} · <code>@{member.id}</code>
        </p>
      </div>
      <Button disabled={disabled} onClick={onEdit}><Pencil size={13} aria-hidden />{t("team.edit")}</Button>
    </header>
    <section>
      <h4 className={SECTION}>{t("team.role")}</h4>
      <p className="m-0 whitespace-pre-wrap text-[13px] leading-relaxed text-fg">{member.persona || t("team.noRole")}</p>
    </section>
    <dl className="m-0 grid min-w-0 gap-2">
      <MemberField label={t("team.model")}>{model || t("team.auto")}</MemberField>
      <MemberField label={t("team.effort")}>{member.reasoningEffort && member.reasoningEffort !== "default"
        ? member.reasoningEffort : t("team.default")}</MemberField>
      <MemberField label={t("team.project")}>{project
        ? projects.find(item => item.path === project)?.name || baseName(project) : t("team.unbound")}</MemberField>
      {Number.isFinite(updated.getTime()) && <MemberField label={t("team.updated")}>
        <time dateTime={updated.toISOString()}>{updated.toLocaleString(lang === "en" ? "en-US" : "zh-CN", { dateStyle: "medium", timeStyle: "short" })}</time>
      </MemberField>}
    </dl>
    <section>
      <div className="mb-1.5 flex min-w-0 flex-wrap items-center justify-between gap-1.5">
        <h4 className="m-0 text-[13px] font-semibold text-fg">{t("team.independent")}</h4>
        <Button variant="primary" disabled={disabled || Boolean(reason)} onClick={() => onUseAgent(member.id)}>
          {t("team.use")}<ArrowUpRight size={14} aria-hidden />
        </Button>
      </div>
      <p className={NOTE}>{t("team.limits")}</p>
      {reason && <p className="mt-1 mb-0 text-xs text-amber">{t(reason)}</p>}
    </section>
    <section>
      <div className="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-1.5">
        <h4 className="m-0 text-[13px] font-semibold text-fg">{t("team.bot")}</h4>
        <div className="flex flex-wrap gap-1.5">
          <Button disabled={disabled} onClick={() => onManage(member.id)}><Settings2 size={14} aria-hidden />{t("team.manage")}</Button>
          <Button disabled={disabled || !member.enabled} onClick={() => onChat(member.id)}>
            <MessageSquare size={14} aria-hidden />{t("team.chat")}
          </Button>
        </div>
      </div>
      <dl className="m-0 grid min-w-0 gap-2">
        <MemberField label={t("team.template")}>
          {template ? <button type="button" onClick={() => onTemplate(template.id)}
            className="inline text-left font-medium text-accent hover:underline">
            {template.name}<ChevronRight aria-hidden className="inline" size={13} />
          </button> : templateId ? t("team.missing", { id: templateId }) : t("team.unbound")}
          {template && !template.enabled && <span> · {t("expertLibrary.disabled")}</span>}
          {binding.legacyExpertId && <span> · {t("team.legacy")}</span>}
        </MemberField>
        <MemberField label={t("team.groups")}>{memberships.length ? memberships.map(group => group.name).join(" · ") : t("team.none")}</MemberField>
        <MemberField label={t("team.approval")}>{t(member.approvalMode === "manual" ? "team.manual" : "team.policy")}</MemberField>
      </dl>
    </section>
  </article>;
}

/** Saved Bot identities and reusable role templates deliberately retain separate IDs and lifecycles. */
export function AgentTeamPanel(props: Props) {
  const { bots, profiles, models, taskModels, connected = true, onClose, onSync } = props;
  const { t } = useI18n();
  const [templates, setTemplates] = useState<{ id?: string } | null>(null);
  const [editor, setEditor] = useState<{ edit?: BotInfo; prefill?: Pick<BotInfo, "name" | "persona"> } | null>(null);
  const [query, setQuery] = useState("");
  const [requested, setRequested] = useState<string | null>(null);
  const [mobileDetail, setMobileDetail] = useState(false);
  const [sync, setSync] = useState<"loading" | "ready" | "failed">(connected && !bots.length ? "loading" : "ready");
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const search = useRef<HTMLInputElement>(null);
  const detail = useRef<HTMLElement>(null);
  const headingId = useId();
  const detailId = useId();
  // Section switches replace the dialog DOM. Remember the original launcher
  // across both focus traps without stealing focus from a newly opened chat.
  useLayoutEffect(() => {
    const opener = document.activeElement;
    return () => queueMicrotask(() => {
      if (opener instanceof HTMLElement && opener.isConnected && document.activeElement === document.body) {
        opener.focus({ preventScroll: true });
      }
    });
  }, []);
  const visible = useMemo(() => {
    const terms = query.trim().normalize("NFKC").toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return bots;
    const display = new Map(models.map(item => [item.id, item.displayName]));
    return bots.filter(bot => {
      const text = [bot.name, bot.id, bot.persona, bot.preferredModelId, display.get(bot.preferredModelId ?? "")].join(" ").normalize("NFKC").toLowerCase();
      return terms.every(term => text.includes(term));
    });
  }, [bots, models, query]);
  const member = visible.find(bot => bot.id === requested) ?? visible[0];
  const showingDetail = mobileDetail && Boolean(member);
  const locked = !connected || sync !== "ready";
  const version = useRef(0);
  const refresh = useCallback(async () => {
    if (!connected) return;
    const current = ++version.current;
    setSync("loading");
    try {
      await onSync();
      if (current === version.current) setSync("ready");
    } catch {
      if (current === version.current) setSync("failed");
    }
  }, [onSync, connected]);
  useEffect(() => {
    void refresh();
    return () => { version.current++; };
  }, [refresh]);
  const dialog = useDialogFocus({ onClose, enabled: !templates,
    initialFocus: "input[type=search]" });
  useEffect(() => {
    if (detail.current) detail.current.scrollTop = 0;
    if (showingDetail && !search.current?.getClientRects().length) detail.current?.focus({ preventScroll: true });
    else if (!templates && dialog.current && !dialog.current.contains(document.activeElement)) search.current?.focus();
  }, [member?.id, showingDetail, templates]);
  const pick = (id: string) => { setRequested(id); setMobileDetail(true); };
  const profileDialog = editor && <AgentProfileDialog profiles={profiles} bots={bots} models={models} taskModels={taskModels}
    editing={editor.edit} prefill={editor.prefill} disabled={locked} onCancel={() => setEditor(null)}
    onSaved={bot => { setEditor(null); setQuery(""); setTemplates(null); pick(bot.id); }} />;
  if (templates) return <>
    <ExpertsPanel {...props} initialExpertId={templates.id} members={bots}
      onPrefill={locked ? undefined : (name, description) => {
        // Copy public text only. Do not bind a role, inherit its prompt or grant tool access.
        const shortName = name.slice(0, 40).replace(/[\uD800-\uDBFF]$/, "");
        setEditor({ prefill: { name: shortName, persona: description.slice(0, 2000) } });
      }}
      onShowMembers={id => {
        if (id) { setQuery(""); pick(id); }
        setTemplates(null);
      }} />
    {profileDialog}
  </>;

  return <>
    <div role="presentation" className="oc-dialog-backdrop fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-5"
      onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby={headingId} data-agent-team ref={dialog} inert={Boolean(editor)}
        className="oc-dialog-surface flex h-[min(680px,calc(100dvh-2rem))] w-[960px] max-w-full flex-col overflow-hidden">
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 pt-3.5 pb-3 sm:px-5">
          <div className="flex min-w-[128px] flex-1 items-center gap-2.5">
            <UsersRound size={20} className="shrink-0 text-fg-muted" aria-hidden />
            <div>
              <h2 id={headingId} className="m-0 text-[17px] font-semibold tracking-[-0.02em] text-fg">{t("nav.experts")}</h2>
              <p className="m-0 text-[11.5px] leading-relaxed text-fg-muted" role="status">
                {connected && sync === "loading" ? t("common.loading") : t("team.count", { enabled: bots.filter(bot => bot.enabled).length, total: bots.length })}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <button type="button" className={ICON} aria-label={t("common.refresh")} title={t("common.refresh")}
              disabled={!connected || sync === "loading"} onClick={() => void refresh()}>
              {connected && sync === "loading" ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <RefreshCw size={14} />}
            </button>
            <Button variant="primary" disabled={locked} onClick={() => setEditor({})}>
              <Plus size={14} aria-hidden />{t("team.create")}
            </Button>
            <button type="button" className={ICON} aria-label={t("common.close")} title={t("common.close")} onClick={onClose}>
              <X size={16} />
            </button>
          </div>
        </header>
        <TeamNavigation onSwitch={() => setTemplates({})} />
        {!connected && <p role="status" className="m-0 px-5 pb-2 text-xs text-amber">{t("team.offline")}</p>}
        {connected && sync === "failed" && <div role="alert" className="flex items-center gap-2 px-5 pb-2 text-xs text-amber">
          {t("team.failed")}<button type="button" className="font-medium underline" onClick={() => void refresh()}>{t("team.retry")}</button>
        </div>}
        {!bots.length ? <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 overflow-auto px-6 pb-10 text-center">
          <UsersRound size={32} aria-hidden className="text-fg-muted" />
          {connected && sync === "ready" && <>
            <h3 className="m-0 text-base font-semibold text-fg">{t("team.empty")}</h3>
            <p className={NOTE}>{t("team.emptyHint")}</p>
          </>}
        </div> : <div className="flex min-h-0 min-w-0 flex-1">
          <section aria-label={t("team.members")}
            className={`min-h-0 w-full shrink-0 flex-col bg-subtle/50 min-[670px]:flex min-[670px]:w-[264px] ${showingDetail ? "hidden" : "flex"}`}>
            <label className="oc-field mx-3.5 my-2.5 flex shrink-0 items-center gap-2 px-2.5 py-1.5 text-xs">
              <Search size={13} aria-hidden className="shrink-0 text-fg-muted" />
              <input ref={search} type="search" aria-label={t("team.search")} placeholder={t("team.placeholder")}
                value={query} onChange={e => { setQuery(e.target.value); setMobileDetail(false); }}
                className="oc-field-inner w-full min-w-0 text-xs"
                onKeyDown={e => {
                  if (e.nativeEvent.isComposing || !member) return;
                  if (e.key === "ArrowDown" || e.key === "Enter") {
                    e.preventDefault();
                    rows.current.get(member.id)?.focus();
                    if (e.key === "Enter") pick(member.id);
                  }
                }} />
            </label>
            <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3">
              {visible.map(bot => <button key={bot.id} type="button" data-team-select={bot.id}
                ref={node => { if (node) rows.current.set(bot.id, node); else rows.current.delete(bot.id); }}
                aria-controls={detailId} aria-current={member?.id === bot.id ? "true" : undefined}
                className={`mb-0.5 flex w-full min-w-0 items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left ${member?.id === bot.id ? "bg-active" : "hover:bg-hover"}`}
                onClick={() => pick(bot.id)}
                onKeyDown={event => {
                  const id = selectExpertByOffset(visible.map(item => item.id), bot.id, event.key);
                  if (!id) return;
                  event.preventDefault();
                  setRequested(id);
                  rows.current.get(id)?.focus();
                }}>
                <BotAvatar avatar={bot.avatar} size="md" animated={false} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium text-fg">{bot.name}</span>
                  <span className="block truncate text-[11px] text-fg-muted">{bot.persona || bot.id}</span>
                </span>
                {!bot.enabled && <CirclePause size={14} aria-label={t("expertLibrary.disabled")} className="shrink-0 text-fg-muted" />}
                <ChevronRight size={13} className="shrink-0 text-fg-faint" aria-hidden />
              </button>)}
              {!visible.length && <div className="grid justify-items-start gap-2 p-3 text-xs text-fg-muted" role="status">
                {t("team.noMatches")}<button type="button" className="font-medium text-fg hover:underline"
                  onClick={() => { setQuery(""); search.current?.focus(); }}>{t("expertLibrary.clearFilters")}</button>
              </div>}
            </div>
          </section>
          <section id={detailId} ref={detail} tabIndex={-1} aria-label={t("team.details")}
            className={`min-h-0 min-w-0 flex-1 overflow-y-auto px-4 pt-3 pb-6 outline-none min-[670px]:block min-[670px]:px-7 ${showingDetail ? "block" : "hidden"}`}>
            <button type="button" data-member-back className="oc-button oc-button--compact mb-3 min-[670px]:hidden"
              onClick={() => { setMobileDetail(false); requestAnimationFrame(() => member && rows.current.get(member.id)?.focus()); }}>
              <ArrowLeft size={13} aria-hidden />{t("expertLibrary.backToList")}
            </button>
            {member && <MemberDetail key={member.id} {...props} member={member} disabled={locked}
              onEdit={() => setEditor({ edit: member })} onTemplate={id => setTemplates({ id })} />}
          </section>
        </div>}
      </div>
    </div>
    {profileDialog}
  </>;
}
