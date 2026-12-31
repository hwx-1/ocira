import React, { useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { SPEED_PRESETS, type SandboxMode, type SandboxNetworkMode, type Speed, type WindowsSandboxBackend } from "@myagent/protocol-sdk";
import { t, useI18n } from "../../../lib/i18n";
import { formatKeys } from "../../../lib/shortcuts";
import { PermissionOptions, ReturnToMcp } from "./PermissionOptions";
import { SettingsTab, SettingsTabs } from "../SettingsTabs";
import { useSettings } from "../context";
import { FullAccessConfirmDialog } from "../../FullAccessConfirmDialog";
import { activePermissionPreset, approvalLabelKey, permissionPresetPatch } from "../../../lib/permission-presets";
import { Button, Card, Note, Row, Segmented, Select, Switch, TextInput } from "../primitives";
import { executionPreset, useRuntimeSettingsWrite } from "./runtime-settings";

const slots: Array<[string, string]> = Array.from({ length: 16 }, (_, i) => [String(i + 1), String(i + 1)]);

/** Explicit save keeps failed edits available to retry and never commits
 * merely because the user navigates away or presses Escape. */
function CommitInput({ value, onCommit, placeholder, disabled, label }: {
  value: string;
  onCommit: (next: string) => boolean | Promise<boolean>;
  placeholder: string;
  label: string;
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const changed = draft !== null && draft.trim() !== value;
  const save = async () => {
    if (disabled || !changed) return;
    if (await onCommit(draft.trim())) setDraft(null);
  };
  return (
    <div className="flex max-w-full flex-wrap items-center justify-end gap-2">
      <TextInput
        className="w-[240px] max-w-full"
        aria-label={label}
        value={draft ?? value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && draft !== null) {
            event.stopPropagation();
            setDraft(null);
          } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void save();
          }
        }}
      />
      {changed && <>
        <Button variant="primary" disabled={disabled} onClick={() => void save()}>{t("common.save")}</Button>
        <Button disabled={disabled} onClick={() => setDraft(null)}>{t("common.cancel")}</Button>
      </>}
    </div>
  );
}

/** 一般：权限、执行节奏、输入行为和文件与终端默认值。 */
export function GeneralSection() {
  const { lang } = useI18n();
  const isEn = lang === "en";
  const { daemon, prefs, updatePrefs, connected, tabRequest } = useSettings();
  const sandbox = daemon.settings.sandbox;
  const policy = daemon.settings.approval.policy;
  const permissionPreset = activePermissionPreset(sandbox.mode, policy);
  const execution = daemon.settings.execution;
  const wakeSupported = typeof navigator !== "undefined" && /Macintosh|Linux|Windows/.test(navigator.userAgent);
  const isWindows = typeof navigator !== "undefined" && /Windows/.test(navigator.userAgent);
  const modifier = formatKeys("Mod");
  const [armedFullAccess, setArmedFullAccess] = useState(false);
  const write = useRuntimeSettingsWrite(connected && !daemon.loading && daemon.ready !== false && !daemon.saving);
  const preset = executionPreset(execution);
  useEffect(() => { setArmedFullAccess(false); }, [connected, policy, sandbox.mode]);

  const setSpeed = (speed: Speed) => {
    if (speed !== preset) void write.run(() => daemon.update({ execution: { speed, ...SPEED_PRESETS[speed] } }));
  };

  const setSandboxMode = (mode: SandboxMode) => {
    const patch = permissionPresetPatch(mode, sandbox.mode, policy);
    if (write.blocked || !patch) return;
    if (mode === "full-access") {
      setArmedFullAccess(true);
      return;
    }
    setArmedFullAccess(false);
    void write.run(() => daemon.update(patch));
  };

  return (
    <div>
      {!connected && <Note>{isEn ? "The local engine is disconnected. Device preferences are still editable." : "本机引擎未连接，仍可修改设备偏好。"}</Note>}
      {connected && daemon.ready === false && !daemon.loading && !daemon.saving && (
        <Row label={isEn ? "Engine settings not loaded" : "引擎设置尚未读取"}
          desc={isEn ? "Refresh before making changes." : "刷新成功后才能修改，避免覆盖未知设置。"}>
          <Button onClick={() => void daemon.refresh()}>{t("common.refresh")}</Button>
        </Row>
      )}
      {write.busy && <div role="status"><Note>{isEn ? "Saving engine settings…" : "正在保存引擎设置…"}</Note></div>}
      {write.error && <div role="alert"><Note tone="err">{write.error}</Note></div>}

      <SettingsTabs label={t("general.title")}>
        <SettingsTab value="permissions" label={t("general.permission")}>
          <PermissionOptions disabled={write.blocked} onChange={setSandboxMode} />
            {sandbox.mode === "full-access" && !permissionPreset && (
              <Note tone="warn">{t("composer.permission.customShellHint", { policy: t(approvalLabelKey[policy]) })}</Note>
            )}
            <FullAccessConfirmDialog open={armedFullAccess && connected} policy={daemon.settings.approval.policy}
              confirmDisabled={write.blocked} onCancel={() => setArmedFullAccess(false)}
              onConfirm={() => {
                const patch = permissionPresetPatch("full-access", sandbox.mode, policy);
                if (write.blocked || !patch) return;
                setArmedFullAccess(false);
                void write.run(() => daemon.update(patch));
              }} />
        </SettingsTab>
        <SettingsTab value="execution" label={t("general.execution")}>
          {tabRequest?.from === "plugins" && <div className="mb-3"><ReturnToMcp /></div>}
          <Card title={isEn ? "Sandbox" : "沙箱设置"}>
            <Row
              label={isEn ? "Network access" : "沙箱网络策略"}
              desc={isEn
                ? "Full allows direct outbound traffic; Restricted routes through the local domain-filtering proxy; Off disables network in the sandbox."
                : "完全放行允许直连；受限代理仅经本地托管域名白名单过滤（防 SSRF）；完全断网在内核层阻断联网。"}
            >
              <Segmented<SandboxNetworkMode>
                value={sandbox.networkMode ?? (sandbox.allowNetwork ? "full" : "off")}
                disabled={write.blocked || armedFullAccess || sandbox.mode === "full-access"}
                options={[
                  ["full", isEn ? "Full" : "放行"],
                  ["restricted", isEn ? "Filtered proxy" : "受限代理"],
                  ["off", isEn ? "Off" : "断网"]
                ]}
                onChange={(networkMode) =>
                  void write.run(() =>
                    daemon.update({ sandbox: { networkMode, allowNetwork: networkMode !== "off" } })
                  )
                }
              />
            </Row>
            <Row
              label={isEn ? "Block sensitive credential reads" : "阻断读取敏感凭据目录"}
              desc={isEn
                ? "Deny sandboxed commands from reading ~/.ssh, ~/.aws, ~/.gnupg, ~/.kube, and engine credential files."
                : "禁止沙箱子进程读取 ~/.ssh、~/.aws、~/.gnupg、~/.kube 与引擎凭据文件（对标 Codex 凭据保护）。"}
            >
              <Switch
                label={isEn ? "Block sensitive credential reads" : "阻断读取敏感凭据目录"}
                checked={sandbox.denySensitiveReads !== false}
                disabled={write.blocked || armedFullAccess || sandbox.mode === "full-access"}
                onChange={(denySensitiveReads) => void write.run(() => daemon.update({ sandbox: { denySensitiveReads } }))}
              />
            </Row>
            <Row
              label={isEn ? "Protect .git & agent config" : "保护 .git 与代理配置目录"}
              desc={isEn
                ? "Keep .git, .myagent, and .ocira read-only inside Workspace write sandboxes (Codex parity)."
                : "在「工作区可写」沙箱内将 .git、.myagent 与 .ocira 保持只读保护（对标 Codex 边界）。"}
            >
              <Switch
                label={isEn ? "Protect .git & agent config" : "保护 .git 与代理配置目录"}
                checked={sandbox.protectGitDir !== false}
                disabled={write.blocked || armedFullAccess || sandbox.mode === "full-access"}
                onChange={(protectGitDir) => void write.run(() => daemon.update({ sandbox: { protectGitDir } }))}
              />
            </Row>
            {isWindows && (
              <Row
                label={isEn ? "Windows sandbox backend" : "Windows 沙箱后端"}
                desc={isEn
                  ? "Auto uses Restricted Token + Job Object (and prefers WSL2/AppContainer when network is off)."
                  : "自动模式默认使用受限 Token + Job Object，断网时优先 WSL2 / AppContainer 隔离。"}
              >
                <Segmented<WindowsSandboxBackend>
                  value={sandbox.windowsBackend ?? "auto"}
                  disabled={write.blocked || armedFullAccess || sandbox.mode === "full-access"}
                  options={[
                    ["auto", isEn ? "Auto" : "自动"],
                    ["restricted-token", isEn ? "Restricted Token" : "受限令牌"],
                    ["wsl2", "WSL2"]
                  ]}
                  onChange={(windowsBackend) => void write.run(() => daemon.update({ sandbox: { windowsBackend } }))}
                />
              </Row>
            )}
            <details className="mt-3">
              <summary className="cursor-pointer text-[13px] text-fg-muted">{isEn ? "System sandbox requirements" : "系统沙箱要求"}</summary>
              <Note>{t("composer.permission.platformLimits")}</Note>
            </details>
            {sandbox.mode === "full-access" && (
              <Note tone="warn">
                <span className="inline-flex items-center gap-1">
                  <ShieldAlert size={12} />
                  {t("general.permission.fullAccessWarn")}
                </span>
              </Note>
            )}
          </Card>

          <Card title={isEn ? "Task execution" : "任务执行"}>
            <Row label={isEn ? "Concurrency preset" : "并发预设"} desc={t("general.speedDesc")}>
              <Segmented<Speed | "custom">
                value={preset ?? "custom"}
                disabled={write.blocked}
                options={[
                  ["slow", t("general.speed.slow")],
                  ["standard", t("general.speed.standard")],
                  ["fast", t("general.speed.fast")]
                ]}
                onChange={(speed) => { if (speed !== "custom") setSpeed(speed); }}
              />
              {!preset && <span className="text-xs text-fg-muted">{isEn ? "Custom" : "自定义"}</span>}
            </Row>
            <Row label={isEn ? "Simultaneous tasks" : "同时运行的任务"} desc={isEn ? "The local engine can run 1–16 tasks at once." : "本机引擎可同时运行 1–16 个任务。"}>
              <Select
                label={isEn ? "Simultaneous tasks" : "同时运行的任务"}
                options={slots}
                value={String(execution.maxConcurrentTasks)}
                disabled={write.blocked}
                onChange={(value) => void write.run(() => daemon.update({ execution: { maxConcurrentTasks: Number(value) } }))}
              />
            </Row>
            <Row label={isEn ? "Parallel nodes per task" : "每个任务的并行节点"} desc={isEn ? "Independent execution steps can run in parallel. Dependencies still apply." : "仅并行运行彼此独立的步骤，依赖顺序不变。"}>
              <Select
                label={isEn ? "Parallel nodes per task" : "每个任务的并行节点"}
                options={slots}
                value={String(execution.maxNodesPerTask)}
                disabled={write.blocked}
                onChange={(value) => void write.run(() => daemon.update({ execution: { maxNodesPerTask: Number(value) } }))}
              />
            </Row>
            <Row label={isEn ? "Dispatch queued tasks automatically" : "自动派发排队任务"}
              desc={isEn ? "Start tasks marked for automatic dispatch when a slot is free. Manually claimed tasks and approval rules are unchanged." : "有空闲执行槽时启动标为自动派发的任务；不改变手动认领和审批规则。"}>
              <Switch
                label={isEn ? "Dispatch queued tasks automatically" : "自动派发排队任务"}
                checked={execution.queueAutoDispatch}
                disabled={write.blocked}
                onChange={(queueAutoDispatch) => void write.run(() => daemon.update({ execution: { queueAutoDispatch } }))}
              />
            </Row>
            <Row label={isEn ? "Auto-dispatch from group conclusions" : "对话结论自动派活"}
              desc={isEn
                ? "When a group discussion round ends with an actionable conclusion, dispatch it to the matching idle member automatically. Manual dispatch and approval rules are unchanged."
                : "群聊讨论回合结束并给出可执行结论时，自动把结论派给合适的空闲成员开工；手动派活与审批规则不变。"}>
              <Switch
                label={isEn ? "Auto-dispatch from group conclusions" : "对话结论自动派活"}
                checked={execution.groupChatAutoDispatch}
                disabled={write.blocked}
                onChange={(groupChatAutoDispatch) => void write.run(() => daemon.update({ execution: { groupChatAutoDispatch } }))}
              />
            </Row>
            <Row
              label={isEn ? "Join cross-host distributed task queue" : "加入跨多机分布式共享队列"}
              desc={isEn
                ? "Claim cloud-queued tasks across multiple developer machines using lease renewal and fencing failover."
                : "经云端租约机制在多台开发机间自动认领共享任务；掉线超时自动故障转移，脑裂自动中止。"}
            >
              <Switch
                label={isEn ? "Join cross-host distributed task queue" : "加入跨多机分布式共享队列"}
                checked={execution.distributedQueueEnabled === true}
                disabled={write.blocked}
                onChange={(distributedQueueEnabled) => void write.run(() => daemon.update({ execution: { distributedQueueEnabled } }))}
              />
            </Row>
          </Card>
        </SettingsTab>
        <SettingsTab value="files" label={t("general.inputFiles")}>
          <Card title={t("general.conversations")}>
            <Row label={t("general.sendShortcut")}>
              <Select
                label={t("general.sendShortcut")}
                value={prefs.sendShortcut}
                options={[
                  ["enter", t("general.sendShortcut.enter")],
                  ["modEnterMultiline", t("general.sendShortcut.multiline", { modifier })],
                  ["modEnter", t("general.sendShortcut.modEnter", { modifier })]
                ]}
                onChange={(sendShortcut) => updatePrefs({ sendShortcut: sendShortcut as typeof prefs.sendShortcut })}
              />
            </Row>
            <Row label={t("general.followUp")} desc={isEn
              ? { queue: "Send after the current turn.", steer: "Send between tool calls when possible, or queue for later.", interrupt: "You can send a follow-up when the turn ends." }[daemon.settings.followUp.mode]
              : { queue: "本轮结束后自动发送。", steer: "优先在工具调用之间发送，无法插入时排队。", interrupt: "本轮结束前无法发送追问。" }[daemon.settings.followUp.mode]}>
              <Segmented
                value={daemon.settings.followUp.mode}
                disabled={write.blocked}
                options={[
                  ["queue", t("general.followUp.queue")],
                  ["steer", t("general.followUp.steer")],
                  ["interrupt", t("general.followUp.interrupt")]
                ]}
                onChange={(mode) => { if (mode !== daemon.settings.followUp.mode) void write.run(() => daemon.update({ followUp: { mode } })); }}
              />
            </Row>
            <Row label={t("general.autoSaveChatAssets")} desc={t("general.autoSaveChatAssetsDesc")}>
              <Switch
                label={t("general.autoSaveChatAssets")}
                checked={sandbox.autoSaveChatAssets === true}
                disabled={write.blocked || armedFullAccess || (sandbox.mode === "read-only" && !sandbox.autoSaveChatAssets)}
                onChange={(autoSaveChatAssets) => void write.run(() => daemon.update({ sandbox: { autoSaveChatAssets } }))}
              />
            </Row>
            <Row label={t("general.keepAwakeWhileRunning")} desc={t(wakeSupported
              ? "general.keepAwakeWhileRunningDesc"
              : "general.keepAwakeUnsupported")}>
              <Switch
                label={t("general.keepAwakeWhileRunning")}
                checked={daemon.settings.connection.keepAwakeWhileRunning}
                disabled={write.blocked || !wakeSupported || daemon.settings.connection.keepAwakeAlways}
                onChange={(keepAwakeWhileRunning) => void write.run(() => daemon.update({ connection: { keepAwakeWhileRunning } }))}
              />
            </Row>
            <Row label={t("general.defaultIsolation")} desc={t("general.defaultIsolationDesc")}>
              <Segmented
                value={prefs.defaultIsolation}
                options={[
                  ["local", t("general.defaultIsolation.local")],
                  ["worktree", t("general.defaultIsolation.worktree")]
                ]}
                onChange={(defaultIsolation) => updatePrefs({ defaultIsolation })}
              />
            </Row>
            <Row label={t("general.artifactDelivery")} desc={t("general.artifactDeliveryDesc")}>
              <Segmented
                value={daemon.settings.artifacts.deliveryMode}
                disabled={write.blocked}
                options={[
                  ["workspace", t("general.artifactDelivery.workspace")],
                  ["session", t("general.artifactDelivery.session")]
                ]}
                onChange={(deliveryMode) => {
                  if (deliveryMode !== daemon.settings.artifacts.deliveryMode) {
                    void write.run(() => daemon.update({ artifacts: { deliveryMode } }));
                  }
                }}
              />
            </Row>
            {daemon.settings.artifacts.deliveryMode === "workspace" && (
              <Row label={t("general.artifactWorkspaceDir")} desc={t("general.artifactWorkspaceDirDesc")}>
                <CommitInput
                  label={t("general.artifactWorkspaceDir")}
                  value={daemon.settings.artifacts.workspaceDir}
                  disabled={write.blocked}
                  placeholder="artifacts"
                  onCommit={(workspaceDir) => write.run(() => daemon.update({ artifacts: { workspaceDir: workspaceDir.trim() } }))}
                />
              </Row>
            )}
            <Row label={t("general.artifactAutoReveal")} desc={t("general.artifactAutoRevealDesc")}>
              <Switch
                label={t("general.artifactAutoReveal")}
                checked={daemon.settings.artifacts.autoReveal}
                disabled={write.blocked}
                onChange={(autoReveal) => void write.run(() => daemon.update({ artifacts: { autoReveal } }))}
              />
            </Row>
          </Card>
          <Card title={t("general.terminalAndFiles")}>
            <Row label={t("general.terminalPosition")}>
              <Segmented
                value={prefs.terminalPosition}
                options={[
                  ["bottom", t("general.terminalPosition.bottom")],
                  ["right", t("general.terminalPosition.right")]
                ]}
                onChange={(terminalPosition) => updatePrefs({ terminalPosition })}
              />
            </Row>
            <Row label={t("general.terminalShell")} desc={t("general.terminalShellDesc")}>
              <CommitInput
                label={t("general.terminalShell")}
                value={daemon.settings.terminal.shell}
                disabled={write.blocked}
                placeholder="/bin/zsh"
                onCommit={(shell) => write.run(() => daemon.update({ terminal: { shell } }))}
              />
            </Row>
            <Row label={t("general.fileOpener")} desc={t("general.fileOpenerDesc")}>
              <CommitInput
                label={t("general.fileOpener")}
                value={prefs.defaultFileOpener}
                placeholder="Visual Studio Code"
                onCommit={(defaultFileOpener) => { updatePrefs({ defaultFileOpener }); return true; }}
              />
            </Row>
            <Row label={t("general.defaultWorkspace")} desc={t("general.defaultWorkspaceDesc")}>
              <CommitInput
                label={t("general.defaultWorkspace")}
                value={prefs.defaultWorkspace}
                placeholder="~/.myagent/workspaces/…"
                onCommit={(defaultWorkspace) => { updatePrefs({ defaultWorkspace }); return true; }}
              />
            </Row>
          </Card>
        </SettingsTab>
        <SettingsTab value="interface" label={t("general.interface")}>
          <Card title={t("general.ui")}>
            <Row label={t("general.language")}>
              <Select
                label={t("general.language")}
                value={prefs.language}
                options={[
                  ["system", t("general.language.system")],
                  ["zh", t("general.language.zh")],
                  ["en", t("general.language.en")]
                ]}
                onChange={(language) => updatePrefs({ language: language as typeof prefs.language })}
              />
            </Row>
            <Row label={t("general.showContextUsage")} desc={t("general.showContextUsageDesc")}>
              <Switch
                label={t("general.showContextUsage")}
                checked={prefs.showContextUsage}
                onChange={(showContextUsage) => updatePrefs({ showContextUsage })}
              />
            </Row>
            <Row label={t("general.autoUpdate")} desc={t("general.autoUpdateDesc")}>
              <Switch label={t("general.autoUpdate")} checked={prefs.autoCheckUpdate} onChange={(autoCheckUpdate) => updatePrefs({ autoCheckUpdate })} />
            </Row>
          </Card>
        </SettingsTab>
      </SettingsTabs>
    </div>
  );
}
