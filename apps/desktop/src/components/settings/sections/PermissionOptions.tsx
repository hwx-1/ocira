import React from "react";
import { ArrowLeft, Ban, ChevronRight, Eye, Folder, Info, MessageSquare, Monitor, ShieldAlert, ShieldCheck,
  SlidersHorizontal, type LucideIcon } from "lucide-react";
import { type ApprovalPolicy, type McpApprovalMode, type SandboxMode } from "@myagent/protocol-sdk";
import { useI18n } from "../../../lib/i18n";
import { activePermissionPreset, approvalLabelKey, permissionPresets } from "../../../lib/permission-presets";
import { useSettings } from "../context";
import "../../../styles/permission-settings.css";

function PermissionRow({ icon: Icon, label, detail, selected, disabled, onClick, warn = false }: {
  icon: LucideIcon; label: string; detail: string; selected: boolean; disabled: boolean; onClick: () => void; warn?: boolean;
}) {
  return <button type="button" className="permission-row" aria-pressed={selected} disabled={disabled} onClick={onClick}>
    <Icon size={18} aria-hidden className={warn ? "text-amber" : ""} />
    <span><b>{label}</b><small>{detail}</small></span>
    <i aria-hidden />
  </button>;
}

function usePolicyCopy() {
  const { lang } = useI18n();
  const en = lang === "en";
  const copy: Record<ApprovalPolicy, string> = {
    always: en ? "Ask before each action that requires approval." : "执行需要审批的操作前，每次都先询问你。",
    "by-risk": en ? "Ask based on the risk of each action." : "按操作风险决定是否需要你确认。",
    never: en ? "Only run authorized actions. Reject requests that require approval." : "只执行已获授权的操作，拒绝需要审批的请求。",
    "local-auto": en ? "Local commands, file access and allowed apps can run without prompting." : "本机文件、命令和授权范围内的应用操作免逐项确认。",
    "workspace-auto": en ? "Allow workspace writes. Ask about actions outside its scope." : "自动允许工作区内的写入，超出范围需要确认。"
  };
  return copy;
}

export function PermissionOptions({ onChange, disabled }: { onChange: (mode: SandboxMode) => void; disabled: boolean }) {
  const { daemon, onNavigate, tabRequest } = useSettings();
  const { sandbox, approval: { policy } } = daemon.settings;
  const { t, lang } = useI18n();
  const en = lang === "en";
  const descriptions = usePolicyCopy();
  const preset = activePermissionPreset(sandbox.mode, policy);
  const icons = { "read-only": Eye, "workspace-write": Folder, "full-access": ShieldAlert };
  return <>
    <section className="permission-block">
      <h3>{t("general.mode")}</h3>
      <div className="permission-table" role="group" aria-label={t("general.mode")}>
        {permissionPresets.map(([mode, key]) => <PermissionRow key={mode}
          label={t("general.permission." + key)} icon={icons[mode]} warn={mode === "full-access"}
          detail={mode === "full-access" ? (en ? "Turn off the shell sandbox and allow local actions without per-action approval."
            : "关闭终端沙箱，本机文件、命令和授权范围内的应用操作免逐项确认。") :
            t("composer.permission." + key + "Desc")}
          disabled={disabled} selected={mode === preset} onClick={() => onChange(mode)} />)}
      </div>
      {!preset && <p className="permission-caption"><Info size={15} />{en ? "Custom settings" : "当前为自定义组合"} · {t("general.permission." +
        (sandbox.mode === "read-only" ? "readOnly" : sandbox.mode === "workspace-write" ? "workspaceWrite" : "fullAccess"))}
        {" · "}{t(approvalLabelKey[policy])}</p>}
    </section>
    <section className="permission-block">
      <h3>{en ? "Current approvals" : "当前审批方式"}</h3>
      <div className="permission-table">
        <button type="button" className="permission-row" onClick={() => onNavigate("configuration", "approval")}>
          <SlidersHorizontal size={18} /><span><b>{t("configuration.policy")}</b><small>{descriptions[policy]}</small></span>
          <span className="permission-action">{t(approvalLabelKey[policy])} <ChevronRight size={14} /></span>
        </button>
        <button type="button" className="permission-row" onClick={() => onNavigate("computerUse")}>
          <Monitor size={18} /><span><b>{t("computerUse.title")}</b>
            <small>{en ? "Manage which apps can be controlled and check system permissions." : "管理可操控的应用和系统权限。"}</small>
          </span>
          <span className="permission-action permission-outline"><Monitor size={15} />{en ? "Manage apps" : "管理授权应用"}</span>
        </button>
      </div>
      <p className="permission-caption"><Info size={15} />{t("general.modeDesc")}</p>
    </section>
    {tabRequest?.from === "plugins" && <ReturnToMcp />}
  </>;
}

export function ReturnToMcp() {
  const { onNavigate } = useSettings();
  const { lang } = useI18n();
  return <button type="button" className="oc-button permission-outline" onClick={() => onNavigate("plugins", "mcp")}>
    <ArrowLeft size={15} />{lang === "en" ? "Back to plugins" : "返回插件"}
  </button>;
}

export function ApprovalOptions({ onChange, disabled }: { onChange: (value: ApprovalPolicy) => void; disabled: boolean }) {
  const { daemon, tabRequest, onNavigate } = useSettings();
  const { approval: { policy, mcpApproval }, sandbox } = daemon.settings;
  const { t, lang } = useI18n();
  const full = sandbox.mode === "full-access";
  const en = lang === "en";
  const descriptions = usePolicyCopy();
  const choices: [ApprovalPolicy, LucideIcon][] = full
    ? [["always", MessageSquare], ["local-auto", ShieldAlert], ["never", Ban]]
    : sandbox.mode === "workspace-write"
      ? [["workspace-auto", Folder], ["by-risk", ShieldCheck], ["always", MessageSquare], ["never", Ban]]
      : [["always", MessageSquare], ["by-risk", ShieldCheck], ["never", Ban]];
  const fromMcp = tabRequest?.from === "plugins";
  const fromComputer = tabRequest?.from === "computerUse";
  const neverMcpNotice = mcpApproval === "auto"
    ? (en
      ? "Never ask does not pause MCP connections. Enabled MCP servers connect and run tool calls automatically under Auto-allow all (adding unconfigured servers is still denied)."
      : "「从不询问」不会暂停 MCP 连接；已启用 MCP 服务可正常连接并按「全部自动允许」自动执行工具调用（新增未配置服务仍会被拒绝）。")
    : mcpApproval === "read-only"
      ? (en
        ? "Never ask does not pause MCP connections. Enabled MCP servers connect automatically; read-only MCP tools run automatically, while non-read-only calls are denied without prompting."
        : "「从不询问」不会暂停 MCP 连接；已启用 MCP 服务可正常连接，只读 MCP 工具自动执行，非只读工具调用会被直接拒绝。")
      : (en
        ? "Never ask does not pause MCP connections. Enabled MCP servers still connect and list tools, while MCP tool calls are denied without prompting under Ask every time."
        : "「从不询问」不会暂停 MCP 连接；已启用 MCP 服务仍可正常连接握手，但工具调用在「每次询问」下会被直接拒绝，不弹出确认框。");
  return <section className="permission-block">
    <h3>{t("configuration.policy")}</h3>
    <div className="permission-table" role="group" aria-label={t("configuration.policy")}>
      {choices.map(([id, icon]) => <PermissionRow key={id} icon={icon} label={t(approvalLabelKey[id])}
        detail={descriptions[id]} disabled={disabled} selected={policy === id} onClick={() => onChange(id)} />)}
    </div>
    {!choices.some(([id]) => id === policy) && <p className="permission-caption"><Info size={15} />
      {en ? "Current policy" : "当前策略"} · {t(approvalLabelKey[policy])} · {policy === "local-auto" ?
        t("configuration.policy.localAutoInactive") : descriptions[policy]}</p>}
    {(policy === "never" || fromMcp || fromComputer) && <div className="permission-notice">
      {policy === "never" ? <><Info size={16} /><span>{neverMcpNotice}</span></> :
        <><Info size={16} /><span>{t(approvalLabelKey[policy])} · {descriptions[policy]}</span></>}
      {fromComputer ? <button className="oc-button permission-outline" onClick={() => onNavigate("computerUse")}>
        <ArrowLeft size={15} />{en ? "Back to computer use" : "返回电脑操控"}</button> :
        fromMcp && <ReturnToMcp />}
    </div>}
  </section>;
}

export function McpApprovalOptions({ onChange, disabled }: { onChange: (value: McpApprovalMode) => void; disabled: boolean }) {
  const { daemon } = useSettings();
  const { approval: { mcpApproval } } = daemon.settings;
  const { t } = useI18n();
  const choices: [McpApprovalMode, LucideIcon, string, string, boolean][] = [
    ["ask", MessageSquare, t("configuration.mcpApproval.ask"), t("configuration.mcpApproval.askDesc"), false],
    ["read-only", ShieldCheck, t("configuration.mcpApproval.readOnly"), t("configuration.mcpApproval.readOnlyDesc"), false],
    ["auto", ShieldAlert, t("configuration.mcpApproval.auto"), t("configuration.mcpApproval.autoDesc"), true]
  ];
  return <section className="permission-block">
    <h3>{t("configuration.mcpApproval")}</h3>
    <div className="permission-table" role="group" aria-label={t("configuration.mcpApproval")}>
      {choices.map(([id, icon, label, detail, warn]) => <PermissionRow key={id} icon={icon} label={label}
        detail={detail} warn={warn} disabled={disabled} selected={mcpApproval === id} onClick={() => onChange(id)} />)}
    </div>
    <p className="permission-caption"><Info size={15} />{t("configuration.mcpApprovalDesc")}</p>
  </section>;
}
