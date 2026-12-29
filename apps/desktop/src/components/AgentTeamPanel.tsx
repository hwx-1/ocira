import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft, Ellipsis, LayoutGrid, Upload, BrainCircuit, Clock3, Cpu, Folder, MessagesSquare, Shapes, ShieldCheck, ChevronRight, CirclePause, Loader2, MessageSquare, Pencil, Plus,
  RefreshCw, Search, Settings2, UsersRound, X
} from "lucide-react";
import type { BotInfo, GroupInfo, LogicalModel, ProjectInfo, TaskModelOption } from "@myagent/protocol-sdk";
import { readBotExpert } from "../lib/bot-identity";
import { useDialogFocus } from "../lib/dialog-focus";
import { selectExpertByOffset } from "../lib/expert-editor";
import { useI18n } from "../lib/i18n";
import { agentAvailable, agentProfilePrefill } from "../lib/named-agent";
import { baseName } from "../lib/workspace-types";
import { botEffortLabel } from "./BotModelSelector";
import { BotAvatar } from "./BotAvatar";
import { ExpertsPanel, type ExpertsPanelProps } from "./ExpertsPanel";
import { AgentProfileDialog, type AgentProfiles } from "./NamedAgents";
import { TeamNavigation, TeamPopover } from "./TeamNavigation";
import { Button } from "./settings/primitives";

type Props = ExpertsPanelProps & {
  initialMemberId?: string | null;
  onCreateFrom?: (mode: "templates" | "import") => void;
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

const ICON = "oc-button oc-button--icon";
const NOTE = "m-0 text-xs leading-relaxed text-fg-muted";
function MemberField({ label, icon: Icon, children }: { label: string; icon: typeof Cpu; children: React.ReactNode }) {
  return <div><dt>{label}</dt><dd><Icon size={14} aria-hidden />{children}</dd></div>;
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
  return <article data-team-detail={member.id} className="team-content">
    <header className="team-heading">
      <div className="flex min-w-0 flex-1 items-center gap-4">
        <BotAvatar avatar={member.avatar} size="2xl" />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-3">
            <h3>{member.name}</h3>
            <span className={`team-status ${member.enabled ? "text-green" : "text-fg-muted"}`}>
              {t(member.enabled ? "expertLibrary.enabled" : "expertLibrary.disabled")}
            </span>
          </div>
          <code className="mt-1 block text-fg-muted">@{member.id}</code>
        </div>
      </div>
      <div className="team-actions">
        <Button disabled={disabled} onClick={onEdit}><Pencil size={14} aria-hidden />{t("team.edit")}</Button>
        <button type="button" className="oc-button oc-button--icon oc-button--subtle" disabled={disabled}
          title={t("team.manage")} aria-label={t("team.manage")} onClick={() => onManage(member.id)}><Settings2 size={16} /></button>
      </div>
    </header>
    <p className="my-5 whitespace-pre-wrap text-sm leading-6 text-fg-muted">{member.persona || t("team.noRole")}</p>
    <section className="team-block">
      <div className="mb-4 flex items-center justify-between gap-3">
        <h4>{t("team.execution")}</h4>
        <button type="button" className="team-link disabled:opacity-50" disabled={disabled}
          onClick={() => onManage(member.id)}>{t("team.manage")}<ChevronRight size={13} aria-hidden /></button>
      </div>
      <dl className="team-fields min-[940px]:grid-cols-2">
        <MemberField icon={Cpu} label={t("team.model")}>{model || t("team.auto")}</MemberField>
        <MemberField icon={Folder} label={t("team.project")}>{project
          ? projects.find(item => item.path === project)?.name || baseName(project) : t("team.unbound")}</MemberField>
        <MemberField icon={BrainCircuit} label={t("team.effort")}>{member.reasoningEffort && member.reasoningEffort !== "default"
          ? <span title={member.reasoningEffort}>{botEffortLabel(member.reasoningEffort, lang === "en")}</span> : t("team.default")}</MemberField>
        {Number.isFinite(updated.getTime()) && <MemberField icon={Clock3} label={t("team.updated")}>
          <time dateTime={updated.toISOString()}>{updated.toLocaleString(lang === "en" ? "en-US" : "zh-CN", { dateStyle: "medium", timeStyle: "short" })}</time>
        </MemberField>}
      </dl>
    </section>
    <section className="team-block">
      <h4>{t("team.relations")}</h4>
      <dl className="team-fields mt-4!">
        <MemberField icon={Shapes} label={t("team.template")}>
          {template ? <button type="button" onClick={() => onTemplate(template.id)}
            className="inline text-left font-medium text-accent hover:underline">
            {template.name}<ChevronRight aria-hidden className="inline" size={13} />
          </button> : templateId ? t("team.missing", { id: templateId }) : t("team.unbound")}
          {template && !template.enabled && <span> · {t("expertLibrary.disabled")}</span>}
          {binding.legacyExpertId && <span> · {t("team.legacy")}</span>}
        </MemberField>
        <MemberField icon={MessagesSquare} label={t("team.groups")}>{memberships.length ? memberships.map(group => group.name).join(" · ") : t("team.none")}</MemberField>
        <MemberField icon={ShieldCheck} label={t("team.approval")}>{t(member.approvalMode === "manual" ? "team.manual" : "team.policy")}</MemberField>
      </dl>
    </section>
    <footer className="team-footer py-5!">
      <div className="min-w-[200px] flex-1">
        <h4>{t("team.independent")}</h4>
        <p className={NOTE}>{t("team.limits")}</p>
        {reason && <p className="mt-1 mb-0 text-xs text-amber">{t(reason)}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button disabled={disabled || !member.enabled} onClick={() => onChat(member.id)}>
          <MessageSquare size={14} aria-hidden />{t("team.chat")}
        </Button>
        <Button variant="primary" disabled={disabled || Boolean(reason)} onClick={() => onUseAgent(member.id)}>{t("team.use")}</Button>
      </div>
    </footer>
  </article>;
}

/** Saved Bot identities and reusable role templates deliberately retain separate IDs and lifecycles. */
export function AgentTeamPanel(props: Props) {
  const { bots, profiles, models, taskModels, connected = true, onClose, onSync } = props;
  const { t, lang } = useI18n();
  const [templates, setTemplates] = useState<{ id?: string } | null>(null);
  const [editor, setEditor] = useState<{ edit?: BotInfo; prefill?: Pick<BotInfo, "name" | "persona"> } | null>(null);
  const [query, setQuery] = useState("");
  const [requested, setRequested] = useState<string | null>(props.initialMemberId ?? null);
  const [mobileDetail, setMobileDetail] = useState(Boolean(props.initialMemberId));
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
    editing={editor.edit} prefill={editor.prefill} experts={props.experts} disabled={locked} onCancel={() => setEditor(null)}
    onSaved={bot => { setEditor(null); setQuery(""); setTemplates(null); pick(bot.id); }} />;
  if (templates) return <>
    <ExpertsPanel {...props} initialExpertId={templates.id} members={bots}
      onPrefill={locked ? undefined : (name, description) => {
        setEditor({ prefill: agentProfilePrefill(name, description) });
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
        data-page-navigation={!editor} data-overview={!showingDetail} className="oc-dialog-surface team-window">
        <header data-tauri-drag-region className="team-bar">
          <div className="team-title"><UsersRound size={21} aria-hidden /><h2 id={headingId}>{t("nav.experts")}</h2></div>
          <TeamNavigation members={bots.length} roles={props.experts.length} onSwitch={() => setTemplates({})} />
          <div className="team-actions">
            <button type="button" className={ICON} aria-label={t("common.refresh")} title={t("common.refresh")}
              disabled={!connected || sync === "loading"} onClick={() => void refresh()}>
              {connected && sync === "loading" ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <RefreshCw size={14} />}
            </button>
            {props.onCreateFrom && <TeamPopover label={t("team.createOptions")} trigger={<Ellipsis size={16} />}>
              <button type="button" disabled={locked} onClick={() => props.onCreateFrom?.("templates")}><LayoutGrid size={15} />{t("team.scenarios")}</button>
              <button type="button" disabled={locked} onClick={() => props.onCreateFrom?.("import")}><Upload size={15} />{t("team.import")}</button>
            </TeamPopover>}
            <Button variant="primary" disabled={locked} onClick={() => setEditor({})}>
              <Plus size={14} aria-hidden />{t("team.create")}
            </Button>
            <button type="button" className={ICON} aria-label={t("common.close")} title={t("common.close")} onClick={onClose}>
              <X size={16} />
            </button>
          </div>
        </header>
        {connected && sync === "loading" && <span role="status" className="sr-only">{t("common.loading")}</span>}
        {!connected && <p role="status" className="m-0 px-5 pb-2 text-xs text-amber">{t("team.offline")}</p>}
        {connected && sync === "failed" && <div role="alert" className="flex items-center gap-2 px-5 pb-2 text-xs text-amber">
          {t("team.failed")}<button type="button" className="font-medium underline" onClick={() => void refresh()}>{t("team.retry")}</button>
        </div>}
        {!bots.length ? <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 overflow-auto px-6 pb-10 text-center">
          <UsersRound size={32} aria-hidden className="text-fg-muted" />
          {connected && sync === "ready" && <>
            <h3 className="m-0 text-base font-semibold text-fg">{t("team.empty")}</h3>
            <p className={NOTE}>{t("team.emptyHint")}</p>
            <div className="mt-3 flex gap-2">
              <Button onClick={() => setTemplates({})}>{t("expertLibrary.title")}</Button>
              <Button variant="primary" onClick={() => setEditor({})}><Plus size={14} />{t("team.create")}</Button>
            </div>
          </>}
        </div> : <div className="flex min-h-0 min-w-0 flex-1">
          <section aria-label={t("team.members")}
            className={`team-rail ${showingDetail ? "hidden" : "flex"}`}>
            <div className="team-search"><label className="oc-field">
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
            </label></div>
            <div className="oc-roster min-h-0 flex-1 overflow-y-auto px-3 pb-3">
              <div className="team-group">
                <span>{t("team.all")}</span>
                <span>{t("expertLibrary.count", { enabled: visible.filter(bot => bot.enabled).length, total: visible.length })}</span>
              </div>
              {visible.map(bot => <button key={bot.id} type="button" data-team-select={bot.id}
                ref={node => { if (node) rows.current.set(bot.id, node); else rows.current.delete(bot.id); }}
                aria-controls={detailId} aria-current={member?.id === bot.id ? "true" : undefined}
                className="team-row"
                onClick={() => pick(bot.id)}
                onKeyDown={event => {
                  const id = selectExpertByOffset(visible.map(item => item.id), bot.id, event.key);
                  if (!id) return;
                  event.preventDefault();
                  setRequested(id);
                  rows.current.get(id)?.focus();
                }}>
                <BotAvatar avatar={bot.avatar} size={showingDetail ? "md" : "2xl"} animated={false} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-fg">{bot.name}</span>
                  <span className="block truncate mt-0.5 text-xs font-normal text-fg-muted">{bot.persona || bot.id}</span>
                </span>
                {!showingDetail && <span className="oc-member-meta">
                  <span className="flex min-w-0 items-center gap-2 truncate">
                    <Cpu size={14} />{models.find(m => m.id === bot.preferredModelId)?.displayName || bot.preferredModelId || "Auto"}
                  </span>
                  <span className="flex min-w-0 items-center gap-2 truncate">
                    <Folder size={14} />{bot.projectPath ? baseName(bot.projectPath) : (lang === "en" ? "All projects" : "跨项目")}
                  </span>
                  <span><i data-enabled={bot.enabled} />
                    {bot.enabled ? (lang === "en" ? "Enabled" : "已启用") : t("expertLibrary.disabled")}
                    <span className="ml-auto">{t("team.details")}</span><ChevronRight size={14} />
                  </span>
                </span>}
                {!bot.enabled && <CirclePause size={14} aria-label={t("expertLibrary.disabled")} className="shrink-0 text-fg-muted" />}
              </button>)}
              {!visible.length && <div className="grid justify-items-start gap-2 p-3 text-xs text-fg-muted" role="status">
                {t("team.noMatches")}<button type="button" className="font-medium text-fg hover:underline"
                  onClick={() => { setQuery(""); search.current?.focus(); }}>{t("expertLibrary.clearFilters")}</button>
              </div>}
            </div>
          </section>
          <section id={detailId} ref={detail} tabIndex={-1} aria-label={t("team.details")}
            className={`min-h-0 min-w-0 flex-1 overflow-y-auto outline-none min-[670px]:block ${showingDetail ? "block" : "hidden"}`}>
            <button type="button" data-member-back className="oc-button oc-button--compact mt-3 ml-4 min-[670px]:hidden"
              onClick={() => { setMobileDetail(false); requestAnimationFrame(() => member && rows.current.get(member.id)?.focus()); }}>
              <ArrowLeft size={13} aria-hidden />{t("expertLibrary.backToList")}
            </button>
            {!member && <div className="flex h-full items-center justify-center gap-2 text-fg-muted"><Search size={18} />{t("team.noMatches")}</div>}
            {member && <MemberDetail key={member.id} {...props} member={member} disabled={locked}
              onEdit={() => setEditor({ edit: member })} onTemplate={id => setTemplates({ id })} />}
          </section>
        </div>}
      </div>
    </div>
    {profileDialog}
  </>;
}
