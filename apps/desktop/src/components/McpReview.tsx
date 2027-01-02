import React, { useEffect, useId, useMemo, useState } from "react";
import { Check, Copy, ExternalLink, FolderOpen, KeyRound, Link2, Loader2, ShieldAlert, X } from "lucide-react";
import { findMainstreamMcpById, parseSmartMcpInput } from "@myagent/protocol-sdk";
import { openExternal } from "../lib/cloud-client";
import { daemonRpc } from "../lib/daemon-rpc";
import { computerFailureHint } from "../lib/computer-preview";
import { useDialogFocus } from "../lib/dialog-focus";
import { canPickFolder, pickFolder } from "../lib/folder-picker";
import { useI18n } from "../lib/i18n";
import { McpBrandIcon } from "./McpIcon";
import { openSettings } from "./settings/settings-open-event";

interface Review {
  kind: "mcp" | "computer" | "grant" | "settings" | "connector";
  approvalId: string;
  label: string;
  summary: string;
  detail: string;
  service?: string;
  presetId?: string;
  section?: string;
  serverName?: string;
  toolName?: string;
  readOnlyMcp?: boolean;
}

interface DeviceCodeState {
  serverName: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresIn?: number;
}

function ConnectorRequest({ item, clear }: { item: Review; clear: () => void }) {
  const { lang } = useI18n();
  const en = lang === "en";
  const title = useId();
  const preset = item.presetId ? findMainstreamMcpById(item.presetId) : undefined;
  const [bearerToken, setBearerToken] = useState("");
  const [envDraft, setEnvDraft] = useState<Record<string, string>>({});
  const [configDraft, setConfigDraft] = useState<Record<string, string>>({});
  const [confirmed, setConfirmed] = useState(preset?.transport !== "stdio");
  const [autoBusy, setAutoBusy] = useState(false);
  const [deviceBusy, setDeviceBusy] = useState(false);
  const [deviceSignedIn, setDeviceSignedIn] = useState(false);
  const [manualOpen, setManualOpen] = useState(!preset?.localAutoAuth?.length && !preset?.oauthBrokerProvider);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const runAutoDetectAndContinue = async () => {
    if (!preset || autoBusy || busy) return;
    if (preset.transport === "stdio" && !confirmed) {
      setError(en ? "Please confirm running the local MCP command first." : "请先勾选确认在本机启动上述本地 MCP 命令。");
      return;
    }
    setAutoBusy(true);
    setError("");
    try {
      const res = await daemonRpc.request<{ resolved?: boolean; label?: string }>("mcp.auth.autoDetect", {
        presetId: preset.id,
        ...(preset.url ? { url: preset.url } : {}),
        allowBrowser: true
      });
      if (res?.resolved) {
        await daemonRpc.request("bot.mcp.connectorResolve", {
          approvalId: item.approvalId,
          approved: true,
          ...(preset.transport === "stdio" ? { confirmed } : {})
        });
        clear();
        return;
      }
      setManualOpen(true);
      setError(en ? "No local credentials or browser OAuth detected; enter credentials below." : "未检测到本机/工作区 .env 凭证或浏览器 OAuth，请在下方手动补充。");
    } catch (err) {
      setManualOpen(true);
      setError(err instanceof Error ? err.message : (en ? "Auto-authorization failed." : "自动授权失败，可展开下方手动配置。"));
    } finally {
      setAutoBusy(false);
    }
  };

  const cancel = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await daemonRpc.request("bot.mcp.connectorResolve", { approvalId: item.approvalId, approved: false });
      clear();
    } catch {
      setError(en ? "Could not cancel. Please retry." : "取消失败，请重试。");
      setBusy(false);
    }
  };

  const missingRequiredConfig = (preset?.configFields ?? []).some((f) => f.required && !(configDraft[f.key] ?? "").trim());
  const needsHttpCred = preset?.transport === "http" && preset.authMode === "credentials" && !deviceSignedIn && !bearerToken.trim();
  const needsStdioCred = preset?.transport === "stdio" && preset.authMode === "credentials" && !!preset.envFields?.length &&
    !preset.envFields.some((f) => (envDraft[f.key] ?? "").trim().length > 0);
  const canSubmit = !busy && !deviceBusy && !missingRequiredConfig && !needsHttpCred && !needsStdioCred && (preset?.transport !== "stdio" || confirmed);

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError("");
    const envPatch: Record<string, string> = {};
    for (const [k, v] of Object.entries(envDraft)) {
      if (v.trim()) envPatch[k] = v.trim();
    }
    const configPatch: Record<string, string> = {};
    for (const [k, v] of Object.entries(configDraft)) {
      if (v.trim()) configPatch[k] = v.trim();
    }
    try {
      await daemonRpc.request("bot.mcp.connectorResolve", {
        approvalId: item.approvalId,
        approved: true,
        ...(bearerToken.trim() ? { bearerToken: bearerToken.trim() } : {}),
        ...(Object.keys(envPatch).length ? { env: envPatch } : {}),
        ...(Object.keys(configPatch).length ? { config: configPatch } : {}),
        ...(preset?.transport === "stdio" ? { confirmed } : {})
      });
      clear();
    } catch (err) {
      setError(err instanceof Error ? err.message : (en ? "Could not submit. Please retry." : "保存失败，请重试。"));
      setBusy(false);
    }
  };

  const startDeviceSignIn = async () => {
    if (!preset?.oauthDeviceFlow || deviceBusy || busy) return;
    setDeviceBusy(true);
    setError("");
    try {
      await daemonRpc.request("mcp.auth.deviceStart", {
        presetId: preset.id,
        url: preset.url,
        serverName: preset.name
      });
      setDeviceSignedIn(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : (en ? "Device sign-in failed." : "设备码登录失败，请改用安全令牌。"));
    } finally {
      setDeviceBusy(false);
    }
  };

  const ref = useDialogFocus({ onClose: () => void cancel(), initialFocus: "[data-safe-cancel]" });
  return <div className="oc-dialog-backdrop fixed inset-0 z-[240] flex items-center justify-center p-4">
    <div className="oc-dialog-surface flex max-h-[85vh] w-[520px] max-w-full select-text flex-col gap-3.5 overflow-auto p-5"
      ref={ref} role="dialog" aria-modal="true" aria-labelledby={title} data-mcp-inline-connector={item.presetId || undefined}>
      <h2 id={title} className="m-0 flex items-center gap-2 text-[15px] font-semibold">
        <KeyRound size={17} className="shrink-0 text-accent" />
        {en ? `Connect ${preset?.name ?? "MCP"} to continue` : `配置并连接 ${preset?.nameZh ?? "MCP"} 以继续当前对话`}
      </h2>
      <div className="flex items-start gap-3 break-all text-[13px]">
        <McpBrandIcon brand={preset?.brand} id={item.service} name={preset?.name || item.summary} url={item.detail} size={38} />
        <div className="min-w-0 flex-1">
          <div className="mb-0.5 text-fg-muted">{item.label}</div>
          <div className="font-medium text-fg">{item.summary}</div>
          {preset && <div className="mt-0.5 text-xs text-fg-muted">{en ? preset.setupHint : preset.setupHintZh}</div>}
        </div>
      </div>
      <pre className="m-0 max-h-24 shrink-0 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-subtle px-3 py-2 font-code text-xs">{item.detail}</pre>

      {!!preset?.configFields?.length && (
        <div className="grid gap-2">
          {preset.configFields.map((cfgField) => {
            const label = en ? cfgField.label : (cfgField.labelZh ?? cfgField.label);
            return (
              <label key={cfgField.key} className="grid gap-1 text-xs">
                <span className="font-medium text-fg">{label}{cfgField.required ? " *" : ""}</span>
                <div className="flex gap-1.5">
                  <input
                    type={cfgField.type === "secret" ? "password" : "text"}
                    autoComplete="off"
                    className="oc-field w-full px-3 py-1.5 text-[13px] text-fg"
                    value={configDraft[cfgField.key] ?? ""}
                    placeholder={cfgField.placeholder ?? ""}
                    onChange={(e) => setConfigDraft((prev) => ({ ...prev, [cfgField.key]: e.target.value }))}
                  />
                  {cfgField.type === "directory" && canPickFolder && (
                    <button
                      type="button"
                      className="oc-button oc-button--subtle shrink-0"
                      disabled={busy}
                      onClick={() => void pickFolder(label).then((p) => {
                        if (p) setConfigDraft((prev) => ({ ...prev, [cfgField.key]: p }));
                      })}
                    >
                      <FolderOpen size={13} />
                      {en ? "Browse" : "选择目录"}
                    </button>
                  )}
                </div>
              </label>
            );
          })}
        </div>
      )}

      {preset && (preset.localAutoAuth?.length || preset.oauthBrokerProvider || preset.oauthDeviceFlow) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-subtle px-3 py-2.5 text-xs">
          <span className="min-w-0 flex-1 text-fg">
            {en ? "Auto-detect local Keychain / .env / other editors or sign in via browser:" : "免手填：自动检测本机凭证 / 工作区 .env / 其他编辑器或一键浏览器登录"}
          </span>
          <button
            type="button"
            className="oc-button oc-button--primary oc-button--compact shrink-0"
            disabled={busy || autoBusy || deviceBusy || (preset.transport === "stdio" && !confirmed)}
            onClick={() => void runAutoDetectAndContinue()}
          >
            {autoBusy ? <Loader2 size={12} className="animate-spin" /> : <KeyRound size={12} />}
            {en ? "Auto-authorize & continue" : "一键自动授权并继续"}
          </button>
        </div>
      )}

      {preset?.transport === "http" && preset.supportsBearerToken && (
        <details className="settings-fold" open={manualOpen}>
          <summary className="text-xs text-fg-muted">
            {en ? "Manual fallback token / device sign-in" : "备选：手动令牌或设备码登录"}
          </summary>
          <div className="mt-2 grid gap-2">
            {preset.oauthDeviceFlow && (
              <div className="flex items-center justify-between gap-2 rounded-lg bg-subtle px-3 py-2 text-xs">
                <span>{deviceSignedIn ? (en ? "Signed in via browser device code." : "已完成浏览器设备码登录。") : (en ? "Sign in without pasting a token:" : "免填令牌快捷登录：")}</span>
                <button
                  type="button"
                  className="oc-button oc-button--subtle oc-button--compact shrink-0"
                  disabled={busy || deviceBusy || deviceSignedIn}
                  onClick={() => void startDeviceSignIn()}
                >
                  {deviceBusy ? <Loader2 size={12} className="animate-spin" /> : deviceSignedIn ? <Check size={12} /> : <ExternalLink size={12} />}
                  {deviceSignedIn ? (en ? "Signed in" : "已登录") : (en ? "Browser Device Sign-in" : "浏览器设备码登录")}
                </button>
              </div>
            )}
            <label className="grid gap-1 text-xs">
              <span className="font-medium text-fg">
                {en ? (preset.bearerHint ?? "Manual fallback token") : (preset.bearerHintZh ?? "手动备选令牌（仅存 0600 凭证库）")}
              </span>
              <input
                type="password"
                autoComplete="off"
                className="oc-field w-full px-3 py-1.5 text-[13px] text-fg"
                value={bearerToken}
                placeholder={en ? "Paste token (stored only in local 0600 vault)" : "粘贴安全令牌（仅存本机 0600 凭证库，绝不写入配置文件）"}
                onChange={(e) => setBearerToken(e.target.value)}
              />
            </label>
          </div>
        </details>
      )}

      {preset?.transport === "stdio" && !!preset.envFields?.length && (
        <details className="settings-fold" open={manualOpen}>
          <summary className="text-xs text-fg-muted">
            {en ? "Manual credentials fallback" : "备选：手动填写环境变量凭证"}
          </summary>
          <div className="mt-2 grid gap-2">
            {preset.envFields.map((ef) => (
              <label key={ef.key} className="grid gap-1 text-xs">
                <span className="font-medium text-fg">{en ? ef.label : ef.labelZh} <code className="text-[10.5px]">{ef.key}</code></span>
                <input
                  type={ef.secret === false ? "text" : "password"}
                  autoComplete="off"
                  className="oc-field w-full px-3 py-1.5 text-[13px] text-fg"
                  value={envDraft[ef.key] ?? ""}
                  placeholder={ef.placeholder ?? ef.key}
                  onChange={(e) => setEnvDraft((prev) => ({ ...prev, [ef.key]: e.target.value }))}
                />
              </label>
            ))}
          </div>
        </details>
      )}

      {preset?.transport === "stdio" && (
        <label className="flex cursor-pointer items-start gap-2 rounded-lg bg-subtle px-3 py-2 text-xs text-fg">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
          />
          <span>{en ? "I confirm running this local MCP command on my machine." : "我确认在本机启动上述本地 MCP 命令进程。"}</span>
        </label>
      )}

      <p className="m-0 text-[11px] leading-relaxed text-fg-muted">
        {en ? "Credentials are written strictly to ~/.myagent/mcp-auth.json (0600). After saving, Ocira immediately connects and resumes this turn."
          : "敏感凭证仅加密/权限隔离保存在 ~/.myagent/mcp-auth.json (0600)，保存后将立即连接并自动续跑当前对话。"}
      </p>
      {error && <div role="alert" className="text-xs text-red">{error}</div>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {item.presetId && (
          <button
            type="button"
            className="oc-button oc-button--subtle oc-button--compact"
            disabled={busy}
            onClick={() => {
              void cancel().then(() => openSettings("plugins", { tab: "mcp", presetId: item.presetId }));
            }}
          >
            {en ? "Open in Plugin Center" : "改去插件中心配置"}
          </button>
        )}
        <div className="ml-auto flex flex-wrap justify-end gap-2">
          <button data-safe-cancel className="oc-button oc-button--subtle" disabled={busy} onClick={() => void cancel()}>
            {en ? "Cancel" : "取消"}
          </button>
          <button className="oc-button oc-button--primary" disabled={!canSubmit} onClick={() => void submit()}>
            {busy && <Loader2 size={13} className="animate-spin" />}
            {en ? "Save & continue chat" : "保存并继续当前对话"}
          </button>
        </div>
      </div>
    </div>
  </div>;
}

function Request({ item, clear }: { item: Review; clear: () => void }) {
  const { lang } = useI18n();
  const en = lang === "en";
  const title = useId();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const decide = async (approved: boolean, scope?: "once" | "server-readonly" | "tool" | "permanent-readonly" | "permanent-tool") => {
    if (busy) return;
    setBusy(true);
    try {
      if (item.kind === "settings") { clear(); return; }
      await daemonRpc.request(
        item.kind === "computer" ? "computer.resolve" : "bot.mcp.resolve",
        {
          approvalId: item.approvalId,
          approved,
          ...(approved && scope && item.kind === "mcp" ? { scope } : {})
        }
      );
      clear();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };
  const ref = useDialogFocus({ onClose: () => void decide(false), initialFocus: "[data-safe-cancel]" });
  const heading = item.kind === "computer" ? (en ? "Review computer action" : "确认电脑操作")
    : item.kind === "grant" ? (en ? "Grant MCP access" : "授权 MCP 访问")
    : item.kind === "settings" ? (en ? "Permission required" : "需要授予权限")
    : en ? "Review MCP request" : "确认 MCP 请求";
  const note = item.kind === "computer"
    ? (en ? "Allow once. Ocira can refocus the approved app. Window screenshots are sent to a vision model."
      : "只允许本次操作。Ocira 可切回已批准的应用。截屏时会将当前窗口发送给视觉模型。")
    : item.kind === "grant"
    ? (en ? "Allow adding and connecting the service below right away. Individual tool calls still ask for review."
      : "允许立即自动配置并连接下面的服务（首次远程授权将在浏览器完成登录）。之后的工具调用仍会逐次确认。")
    : item.kind === "settings"
    ? (en ? "Only you can change this in Settings. The Bot cannot grant it itself."
      : "该限制只能由你在设置中调整，Bot 无法自行授予。")
    : en ? "Choose allow once, or grant this tool / server read-only calls for the current conversation."
    : "可选择仅允许本次，或在本对话内免重复确认该工具 / 该服务的只读调用。";
  const isToolCall = item.kind === "mcp" && Boolean(item.toolName && item.toolName !== "initialize");
  return <div className="oc-dialog-backdrop fixed inset-0 z-[240] flex items-center justify-center p-4">
    <div className="oc-dialog-surface flex max-h-[85vh] w-[500px] max-w-full select-text flex-col gap-4 overflow-auto p-5"
      ref={ref} role="dialog" aria-modal="true" aria-labelledby={title}>
      <h2 id={title} className="m-0 flex items-center gap-2 text-[15px] font-semibold">
        <ShieldAlert size={18} className="shrink-0 text-amber" />
        {heading}
      </h2>
      <div className="flex items-start gap-3 break-all text-[13px]">
        {(item.kind === "mcp" || item.kind === "grant") && (
          <McpBrandIcon id={item.service} name={item.service || item.serverName || item.summary} url={item.detail} size={36} />
        )}
        <div className="min-w-0 flex-1">
          <div className="mb-1 text-fg-muted">{item.label}</div>
          {item.summary}
        </div>
      </div>
      <pre className="m-0 max-h-[40vh] shrink-0 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-subtle p-3 font-code text-xs">{item.detail}</pre>
      <p className="m-0 text-xs leading-relaxed text-fg-muted">{note}</p>
      {failed && <div role="alert" className="text-xs text-red">{en ? "Could not submit. Please retry." : "提交失败，请重试。"}</div>}
      <div className="flex flex-wrap justify-end gap-2">
        <button data-safe-cancel className="oc-button oc-button--subtle" disabled={busy} onClick={() => void decide(false)}>
          {item.kind === "settings" ? (en ? "Close" : "关闭") : en ? "Deny" : "拒绝"}
        </button>
        {item.kind === "settings"
          ? <button className="oc-button oc-button--primary" disabled={busy}
              onClick={() => {
                clear();
                if (item.presetId) openSettings("plugins", { tab: "mcp", presetId: item.presetId });
                else openSettings(item.section === "plugins" ? "plugins" : "general");
              }}>
              {item.presetId ? (en ? "Configure & Connect" : "前往配置连接") : (en ? "Open settings" : "打开设置")}
            </button>
          : <>
              {isToolCall && item.readOnlyMcp && (
                <>
                  <button className="oc-button oc-button--subtle" disabled={busy} onClick={() => void decide(true, "server-readonly")}>
                    {en ? "Read-only (this chat)" : "本对话允许该服务只读"}
                  </button>
                  <button className="oc-button oc-button--subtle" disabled={busy} onClick={() => void decide(true, "permanent-readonly")}>
                    {en ? "Always read-only" : "始终允许该服务只读"}
                  </button>
                </>
              )}
              {isToolCall && (
                <>
                  <button className="oc-button oc-button--subtle" disabled={busy} onClick={() => void decide(true, "tool")}>
                    {en ? "Tool (this chat)" : "本对话允许该工具"}
                  </button>
                  <button className="oc-button oc-button--subtle" disabled={busy} onClick={() => void decide(true, "permanent-tool")}>
                    {en ? "Always allow tool" : "始终允许该工具"}
                  </button>
                </>
              )}
              <button className="oc-button oc-button--primary" disabled={busy} onClick={() => void decide(true, "once")}>
                {item.kind === "grant" ? (en ? "Grant and continue" : "授权并继续") : en ? "Allow once" : "允许一次"}
              </button>
            </>}
      </div>
    </div>
  </div>;
}

export function DeepLinkInstallDialog({
  url,
  onClose
}: {
  url: string;
  onClose: () => void;
}) {
  const { lang } = useI18n();
  const en = lang === "en";
  const title = useId();
  const parsed = useMemo(() => parseSmartMcpInput(url), [url]);
  const hasStdio = Boolean(parsed?.servers.some((srv) => srv.transport === "stdio"));
  const [confirmed, setConfirmed] = useState(!hasStdio);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setConfirmed(!hasStdio);
  }, [hasStdio, url]);

  const ref = useDialogFocus({ onClose: () => { if (!busy) onClose(); }, initialFocus: "[data-safe-cancel]" });
  const canInstall = Boolean(parsed?.servers.length) && !busy && (!hasStdio || confirmed);

  const install = async () => {
    if (!canInstall) return;
    setBusy(true);
    setError("");
    try {
      await daemonRpc.request("mcp.import.apply", {
        input: url,
        confirmed: !hasStdio || confirmed
      });
      onClose();
      openSettings("plugins", { tab: "mcp" });
    } catch (err) {
      setError(err instanceof Error ? err.message : (en ? "Install failed." : "导入失败，请重试。"));
      setBusy(false);
    }
  };

  return (
    <div className="oc-dialog-backdrop fixed inset-0 z-[242] flex items-center justify-center p-4">
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title}
        data-mcp-deeplink-dialog
        className="oc-dialog-surface flex max-h-[85vh] w-[520px] max-w-full select-text flex-col gap-3.5 overflow-auto p-5"
      >
        <h2 id={title} className="m-0 flex items-center gap-2 text-[15px] font-semibold">
          <Link2 size={17} className="shrink-0 text-accent" />
          {en ? "Install MCP server from deep link" : "通过一键深链安装 MCP 服务"}
        </h2>
        {!parsed || !parsed.servers.length ? (
          <p className="m-0 text-xs text-red">
            {en ? "Could not recognize a valid MCP configuration in this link." : "未能从该链接解析出有效的 MCP 配置。"}
          </p>
        ) : (
          <div className="grid gap-2">
            {parsed.servers.map((srv, idx) => (
              <div key={srv.name + idx} className="flex items-start gap-2.5 rounded-lg bg-subtle p-2.5 text-xs">
                <McpBrandIcon name={srv.name} url={srv.url} args={srv.args} size={32} />
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-fg">{srv.name} · {srv.transport}</div>
                  <div className="mt-0.5 break-all font-code text-[11px] text-fg-muted">
                    {srv.transport === "http" ? srv.url : [srv.command, ...(srv.args ?? [])].filter(Boolean).join(" ")}
                  </div>
                  {srv.inlineSecrets && (
                    <div className="mt-1 text-[11px] text-amber">
                      {en ? "Embedded credentials will be stripped into ~/.myagent/mcp-auth.json (0600)."
                        : "链接中携带的密钥将自动隔离写入 ~/.myagent/mcp-auth.json (0600)，不写入明文配置。"}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
        {hasStdio && (
          <label className="flex cursor-pointer items-start gap-2 rounded-lg bg-subtle px-3 py-2 text-xs text-fg">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
            />
            <span>{en ? "I trust this link and confirm running the local MCP command above." : "我信任此来源链接，并确认在本机运行上述本地 MCP 命令。"}</span>
          </label>
        )}
        {error && <div role="alert" className="text-xs text-red">{error}</div>}
        <div className="flex justify-end gap-2">
          <button data-safe-cancel type="button" className="oc-button oc-button--subtle" disabled={busy} onClick={onClose}>
            {en ? "Cancel" : "取消"}
          </button>
          <button type="button" className="oc-button oc-button--primary" disabled={!canInstall} onClick={() => void install()}>
            {busy && <Loader2 size={13} className="animate-spin" />}
            {en ? "Install MCP" : "确认安装"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Parallel group members can each ask for a different approval. */
export function McpReview() {
  const { lang } = useI18n();
  const en = lang === "en";
  const [queue, setQueue] = useState<Review[]>([]);
  const [deepLinks, setDeepLinks] = useState<string[]>([]);
  const [status, setStatus] = useState("");
  const [oauthWait, setOauthWait] = useState<{ serverName: string; url: string; endpoint: string } | null>(null);
  const [deviceCode, setDeviceCode] = useState<DeviceCodeState | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const enqueueUrl = (raw: unknown) => {
      if (typeof raw !== "string" || !raw.trim()) return;
      const trimmed = raw.trim();
      setDeepLinks((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
    };
    const onWindowDeepLink = (ev: Event) => {
      enqueueUrl((ev as CustomEvent<{ url?: string }>).detail?.url);
    };
    if (typeof window !== "undefined") {
      window.addEventListener("ocira:deep-link", onWindowDeepLink);
    }
    let unlisten: (() => void) | undefined;
    let active = true;
    const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (isTauri) {
      void Promise.all([
        import("@tauri-apps/api/event"),
        import("@tauri-apps/api/core")
      ]).then(async ([evApi, coreApi]) => {
        if (!active) return;
        unlisten = await evApi.listen<{ url?: string }>("ocira://deep-link", (event) => {
          enqueueUrl(event.payload?.url);
        });
        const pending = await coreApi.invoke<string[]>("take_pending_deep_links").catch(() => []);
        if (active && Array.isArray(pending)) {
          for (const url of pending) enqueueUrl(url);
        }
      }).catch(() => undefined);
    }
    return () => {
      active = false;
      unlisten?.();
      if (typeof window !== "undefined") {
        window.removeEventListener("ocira:deep-link", onWindowDeepLink);
      }
    };
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const off = daemonRpc.onEvent(e => {
      if (e.type === "mcp.oauth.device_code" && typeof e.userCode === "string" && typeof e.verificationUri === "string") {
        setCopied(false);
        setDeviceCode({
          serverName: String(e.serverName || "MCP"),
          userCode: e.userCode,
          verificationUri: e.verificationUri,
          verificationUriComplete: typeof e.verificationUriComplete === "string" ? e.verificationUriComplete : undefined,
          expiresIn: typeof e.expiresIn === "number" ? e.expiresIn : undefined
        });
      } else if (e.type === "mcp.oauth.open" && typeof e.url === "string" && e.url) {
        const next = {
          serverName: String(e.serverName || "MCP"),
          url: e.url,
          endpoint: String(e.endpoint || "")
        };
        setOauthWait(next);
        void openExternal(next.url).catch(() => undefined);
      } else if (e.type === "mcp.oauth.closed") {
        setOauthWait(prev => (!prev || !e.endpoint || prev.endpoint === e.endpoint ? null : prev));
        setDeviceCode(null);
      } else if (["mcp.review", "computer.review", "mcp.grant", "mcp.settings", "mcp.connector"].includes(String(e.type)) && typeof e.approvalId === "string") {
        const kind = e.type === "computer.review" ? "computer"
          : e.type === "mcp.grant" ? "grant"
          : e.type === "mcp.settings" ? "settings"
          : e.type === "mcp.connector" ? "connector"
          : "mcp";
        const item: Review = {
          kind,
          approvalId: e.approvalId,
          label: String(e.label),
          summary: String(e.summary),
          detail: String(e.detail),
          service: typeof e.service === "string" ? e.service : undefined,
          presetId: typeof e.presetId === "string" ? e.presetId : undefined,
          section: typeof e.section === "string" ? e.section : undefined,
          serverName: typeof e.serverName === "string" ? e.serverName : undefined,
          toolName: typeof e.toolName === "string" ? e.toolName : undefined,
          readOnlyMcp: e.readOnlyMcp === true
        };
        setQueue(items => items.some(row => row.approvalId === item.approvalId) ? items : [...items, item]);
      } else if (["mcp.review.closed", "computer.review.closed", "mcp.grant.closed", "mcp.connector.closed"].includes(String(e.type))) {
        setQueue(items => items.filter(row => row.approvalId !== e.approvalId));
      } else if (e.type === "mcp.progress" || e.type === "computer.progress") {
        clearTimeout(timer);
        const marker = e.phase === "started" ? "…" : e.phase === "completed" ? "✓" : "×";
        const hint = e.type === "computer.progress" && e.phase === "failed" ? computerFailureHint(e.failureCode) : undefined;
        setStatus([e.label, e.serverName, e.toolName, marker, hint].filter(Boolean).join(" · "));
        timer = setTimeout(() => setStatus(""), e.phase === "started" ? 60_000 : hint ? 8000 : 3000);
      }
    });
    const unsubscribe = daemonRpc.onState(state => {
      if (state !== "open") { setQueue([]); setStatus(""); setOauthWait(null); setDeviceCode(null); }
    });
    return () => { off(); unsubscribe(); clearTimeout(timer); };
  }, []);

  const copyCode = () => {
    if (!deviceCode) return;
    void navigator.clipboard?.writeText(deviceCode.userCode).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => undefined);
  };

  const current = queue[0];
  const currentDeepLink = !current ? deepLinks[0] : undefined;
  const clearCurrent = () => setQueue(items => items.filter(row => row.approvalId !== current?.approvalId));
  return <>
    {current && (current.kind === "connector"
      ? <ConnectorRequest key={current.approvalId} item={current} clear={clearCurrent} />
      : <Request key={current.approvalId} item={current} clear={clearCurrent} />)}
    {currentDeepLink && (
      <DeepLinkInstallDialog
        key={currentDeepLink}
        url={currentDeepLink}
        onClose={() => setDeepLinks((prev) => prev.filter((u) => u !== currentDeepLink))}
      />
    )}
    {deviceCode && (
      <div
        role="status"
        className="oc-dialog-surface fixed bottom-6 left-1/2 z-[245] flex w-[min(520px,92vw)] -translate-x-1/2 items-center gap-3 px-4 py-3 text-xs"
      >
        <KeyRound size={22} className="shrink-0 text-accent" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 font-medium text-fg">
            <span>{en ? `${deviceCode.serverName} Device Sign-in` : `${deviceCode.serverName} 设备码授权`}</span>
            <code className="rounded bg-subtle px-2 py-0.5 font-code text-sm font-bold tracking-wider text-fg select-all">
              {deviceCode.userCode}
            </code>
          </div>
          <div className="mt-0.5 text-[11px] text-fg-muted">
            {en ? "Enter this code in your browser to finish signing in." : "在浏览器验证页输入上方设备码即可自动完成授权。"}
          </div>
        </div>
        <button type="button" className="oc-button oc-button--subtle oc-button--compact shrink-0" onClick={copyCode}>
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? (en ? "Copied" : "已复制") : (en ? "Copy" : "复制")}
        </button>
        <button
          type="button"
          className="oc-button oc-button--primary oc-button--compact shrink-0"
          onClick={() => void openExternal(deviceCode.verificationUriComplete ?? deviceCode.verificationUri)}
        >
          <ExternalLink size={12} />
          {en ? "Open" : "打开验证页"}
        </button>
        <button
          type="button"
          className="oc-button oc-button--icon"
          aria-label={en ? "Dismiss" : "关闭提示"}
          onClick={() => setDeviceCode(null)}
        >
          <X size={14} />
        </button>
      </div>
    )}
    {oauthWait && !deviceCode && (
      <div
        role="status"
        className="oc-dialog-surface fixed bottom-6 left-1/2 z-[245] flex w-[min(480px,92vw)] -translate-x-1/2 items-center gap-3 px-4 py-3 text-xs"
      >
        <McpBrandIcon name={oauthWait.serverName} url={oauthWait.endpoint} size={32} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 font-medium text-fg">
            <Loader2 size={12} className="shrink-0 animate-spin" />
            <span className="truncate">
              {en ? `Waiting for ${oauthWait.serverName} sign-in in browser…` : `正在等待 ${oauthWait.serverName} 浏览器授权登录…`}
            </span>
          </div>
          <div className="mt-0.5 text-[11px] text-fg-muted">
            {en ? "Complete authorization in your browser to return automatically." : "在弹出的浏览器页面确认授权后将自动返回 Ocira。"}
          </div>
        </div>
        <button
          type="button"
          className="oc-button oc-button--subtle oc-button--compact shrink-0"
          onClick={() => void openExternal(oauthWait.url)}
        >
          <ExternalLink size={12} />
          {en ? "Re-open" : "重新打开"}
        </button>
        <button
          type="button"
          className="oc-button oc-button--icon"
          aria-label={en ? "Dismiss" : "关闭提示"}
          onClick={() => setOauthWait(null)}
        >
          <X size={14} />
        </button>
      </div>
    )}
    {!current && !oauthWait && !deviceCode && status && (
      <div className="pointer-events-none fixed bottom-6 left-1/2 z-50 max-w-lg -translate-x-1/2 break-words rounded-lg bg-surface px-4 py-2 text-xs shadow-md" role="status">
        {status}
      </div>
    )}
  </>;
}
