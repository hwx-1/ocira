import React, { useCallback, useEffect, useRef, useState } from "react";
import { FileText, RefreshCw } from "lucide-react";
import { effectiveApprovalPolicy, type ApprovalPolicy, type ModelPoolSnapshot } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { activePermissionPreset, approvalLabelKey } from "../../../lib/permission-presets";
import { FullAccessConfirmDialog } from "../../FullAccessConfirmDialog";
import { SettingsConfirmDialog } from "../SettingsConfirmDialog";
import { SettingsTab, SettingsTabs } from "../SettingsTabs";
import { useSettings } from "../context";
import { Button, Card, DangerConfirm, Loading, Note, Row, SectionDescription, Segmented, Select, Switch, TextArea, TextInput } from "../primitives";
import { updateVisibility, useRuntimeSettingsWrite, visibilityRows, visibilityState } from "./runtime-settings";

interface Diagnostics {
  daemonVersion: string;
  appVersion: string;
  platform: string;
  node: string;
  homeDir: string;
  dbPath: string;
  settingsPath: string;
  settingsError: string | null;
  sandbox: { mode: string; allowNetwork: boolean };
  sandboxCapabilities?: { backend: string; confined: boolean; networkIsolation: boolean; detail: string };
  sandboxPool?: { total: number; perTask: number; active: number; waiting: number; approving: number; peak: number };
  distributedQueue?: { enabled: boolean; running: boolean; activeLeases: unknown[] };
  approvalPolicy: string;
  counts: { tasks: number; archivedTasks: number; memories: number; plugins: number; projects: number };
  endpoints: Array<{ endpointId: string; logicalModelId: string; providerType: string; enabled: boolean; status: string }>;
}

function ListEditor({ label, items, placeholder, disabled, save }: {
  label: string; items: string[]; placeholder: string; disabled: boolean; save: (items: string[]) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const effective = items.join("\n");
  const changed = draft !== null && draft !== effective;
  return (
    <form onSubmit={(event) => {
      event.preventDefault();
      if (!changed || disabled) return;
      const next = [...new Set(draft.split(/\r?\n/).map((item) => item.trim()).filter(Boolean))];
      void save(next).then((saved) => { if (saved) setDraft(null); });
    }}>
      <TextArea aria-label={label} rows={3} value={draft ?? effective}
        placeholder={placeholder} disabled={disabled}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && draft !== null) {
            event.stopPropagation();
            setDraft(null);
          }
        }} />
      {changed && <div className="mt-1 flex flex-wrap justify-end gap-2">
        <Button type="submit" variant="primary" disabled={disabled}>{t("common.save")}</Button>
        <Button disabled={disabled} onClick={() => setDraft(null)}>{t("common.cancel")}</Button>
      </div>}
    </form>
  );
}

type ModelLoad = { busy: boolean; snapshot?: ModelPoolSnapshot; error?: string };

export function ConfigurationSection() {
  const { lang } = useI18n();
  const isEn = lang === "en";
  const { daemon, connected, onManageModels, onNavigate } = useSettings();
  const { approval, sandbox, models: { hiddenIds } } = daemon.settings;
  const fullAccess = sandbox.mode === "full-access";
  const write = useRuntimeSettingsWrite(connected && !daemon.loading && daemon.ready !== false && !daemon.saving);
  const [pendingPolicy, setPendingPolicy] = useState<"never" | "local-auto" | null>(null);
  const armedNever = pendingPolicy === "never";
  const [resetVersion, setResetVersion] = useState(0);
  useEffect(() => { setPendingPolicy(null); }, [connected, sandbox.mode, approval.policy]);
  const [catalog, setCatalog] = useState<ModelLoad>({ busy: false });
  const [filter, setFilter] = useState("");
  const [hiddenOnly, setHiddenOnly] = useState(false);
  const generation = useRef(0);
  const [diagnostics, setDiagnostics] = useState<Diagnostics | null>(null);
  const [diagnosticError, setDiagnosticError] = useState<string | null>(null);
  const [checkBusy, setCheckBusy] = useState(false);
  const fileAction = useRuntimeSettingsWrite(connected);

  const loadModels = useCallback(async () => {
    if (!connected) return;
    const id = ++generation.current;
    setCatalog((prev) => ({ snapshot: prev.snapshot, busy: true }));
    try {
      const snapshot = await daemonRpc.request<ModelPoolSnapshot>("models.snapshot", {});
      if (id === generation.current) setCatalog({ snapshot, busy: false });
    } catch (error) {
      if (id === generation.current) setCatalog((prev) => ({ snapshot: prev.snapshot, busy: false, error: String(error) }));
    }
  }, [connected]);

  useEffect(() => {
    if (!connected) {
      setCatalog({ busy: false });
      setDiagnostics(null);
      setDiagnosticError(null);
      return;
    }
    void loadModels();
    const stop = daemonRpc.onEvent((event) => { if (event.type === "models.updated") void loadModels(); });
    return () => { ++generation.current; stop(); };
  }, [connected, loadModels]);

  const changePolicy = (policy: ApprovalPolicy) => {
    if (write.blocked || policy === approval.policy || policy === "workspace-auto") return;
    if (policy === "never" || policy === "local-auto") {
      setPendingPolicy(policy);
      return;
    }
    setPendingPolicy(null);
    void write.run(() => daemon.update({ approval: { policy } }));
  };

  const knownModels = catalog.snapshot
    ? visibilityRows(catalog.snapshot, hiddenIds).sort((a, b) => a.name.localeCompare(b.name, lang))
    : [];
  const query = filter.toLowerCase().trim();
  const visibleModels = knownModels.filter((row) =>
    (!query || `${row.name} ${row.id}`.toLowerCase().includes(query))
    && (!hiddenOnly || visibilityState(row, hiddenIds) !== "visible"));

  const timeoutOptions: Array<[string, string]> = [
    ["900000", t("configuration.timeout.15m")], ["1800000", t("configuration.timeout.30m")],
    ["3600000", t("configuration.timeout.1h")], ["0", t("configuration.timeoutNever")]
  ];
  if (!timeoutOptions.some(([key]) => key === String(approval.timeoutMs))) {
    timeoutOptions.push([String(approval.timeoutMs), isEn ? `Current value: ${approval.timeoutMs} ms` : `当前值：${approval.timeoutMs} 毫秒`]);
  }

  const runDiagnostics = async () => {
    if (!connected || checkBusy) return;
    setDiagnosticError(null);
    setCheckBusy(true);
    try {
      setDiagnostics(await daemonRpc.request<Diagnostics>("system.diagnostics", {}));
    } catch (error) {
      setDiagnosticError(error instanceof Error ? error.message : String(error));
    } finally {
      setCheckBusy(false);
    }
  };
  const editableExceptions = !write.blocked && !armedNever && (approval.policy === "by-risk" || approval.policy === "local-auto" || approval.policy === "workspace-auto");

  return (
    <div>
      <SectionDescription desc={t("configuration.desc")} />
      {!connected && <Note>{isEn ? "Connect the local engine to edit these settings." : "连接本机引擎后可修改这些设置。"}</Note>}
      {connected && daemon.ready === false && !daemon.loading && !daemon.saving && (
        <Row label={isEn ? "Engine settings not loaded" : "引擎设置尚未读取"}
          desc={isEn ? "Refresh before making changes." : "刷新成功后才能修改，避免覆盖未知设置。"}>
          <Button onClick={() => void daemon.refresh()}>{t("common.refresh")}</Button>
        </Row>
      )}
      {write.busy && <div role="status"><Note>{isEn ? "Saving engine settings…" : "正在保存引擎设置…"}</Note></div>}
      {write.error && <div role="alert"><Note tone="err">{write.error}</Note></div>}

      <SettingsTabs label={t("configuration.title")}>
        <SettingsTab value="approval" label={t("configuration.approval")}>
          <Card title={t("configuration.approval")}>
            {fullAccess && !activePermissionPreset(sandbox.mode, approval.policy) && (
              <Note tone="warn">{t("composer.permission.customShellHint", { policy: t(approvalLabelKey[approval.policy]) })}</Note>
            )}
            {approval.policy === "workspace-auto" && sandbox.mode === "workspace-write" && <Note>{t("configuration.policy.workspaceAuto")}</Note>}
            {approval.policy === "local-auto" && <Note>{t(fullAccess
              ? "configuration.policy.localAutoActive" : "configuration.policy.localAutoInactive")}</Note>}
            <Row label={t("configuration.policy")} desc={t("configuration.policyDesc")}>
              <Segmented<ApprovalPolicy>
                value={approval.policy} disabled={write.blocked}
                options={[
                  ["always", t("configuration.policy.always")],
                  fullAccess ? ["local-auto", t("configuration.policy.localAuto")] : ["by-risk", t("configuration.policy.byRisk")],
                  ["never", t("configuration.policy.never")]
                ]}
                onChange={changePolicy}
              />
            </Row>
            <FullAccessConfirmDialog open={pendingPolicy === "local-auto" && fullAccess && connected}
              policy={approval.policy} confirmDisabled={write.blocked} onCancel={() => setPendingPolicy(null)}
              onConfirm={() => {
                if (write.blocked || !fullAccess) return;
                setPendingPolicy(null);
                void write.run(() => daemon.update({ sandbox: { mode: "full-access" }, approval: { policy: "local-auto" } }));
              }} />
            <SettingsConfirmDialog
              open={armedNever && connected}
              tone="danger"
              title={t("configuration.policy.never")}
              description={t("configuration.policy.neverWarn")}
              confirmLabel={t("configuration.policy.neverConfirm")}
              confirmDisabled={write.blocked}
              onCancel={() => setPendingPolicy(null)}
              onConfirm={() => {
                setPendingPolicy(null);
                void write.run(() => daemon.update({ approval: { policy: "never" } }));
              }}
            />
            <Row label={t("configuration.reviewer")} desc={t("configuration.reviewerDesc")}>
              <Switch label={t("configuration.reviewer")} checked={approval.reviewer === "codex-guardian"}
                disabled={write.blocked || ((approval.policy !== "by-risk" || daemon.settings.sandbox.mode !== "workspace-write") && approval.reviewer !== "codex-guardian")}
                onChange={(enabled) => void write.run(() => daemon.update({ approval: { reviewer: enabled ? "codex-guardian" : "human" } }))} />
            </Row>
            <Row label={t("general.mode")} desc={t("general.modeDesc")}>
              <Button disabled={write.blocked} onClick={() => onNavigate("general", "permissions")}>{t("configuration.openSandbox")}</Button>
            </Row>
            <Row label={t("configuration.timeout")} desc={t("configuration.timeoutDesc")}>
              <Select label={t("configuration.timeout")} value={String(approval.timeoutMs)} options={timeoutOptions}
                disabled={write.blocked || armedNever}
                onChange={(value) => void write.run(() => daemon.update({ approval: { timeoutMs: Number(value) } }))} />
            </Row>
            <details className="my-2">
              <summary className="cursor-pointer py-2 text-[13px] font-medium text-fg">
                {isEn ? "Advanced approval exceptions" : "高级审批例外"}
              </summary>
              <Row label={t("configuration.allowedPrefixes")} stacked desc={isEn
                ? "One literal command prefix per line. Matching commands skip prompts when the approval policy uses risk rules. This does not add filesystem access."
                : "每行一个命令前缀。按风险判定时，匹配的命令会跳过审批，不会扩大文件访问范围。"}>
                <ListEditor key={`commands-${resetVersion}`} label={t("configuration.allowedPrefixes")} items={approval.allowedCommandPrefixes}
                  placeholder={isEn ? "One prefix per line" : "每行一个前缀"} disabled={!editableExceptions}
                  save={(allowedCommandPrefixes) => write.run(() => daemon.update({ approval: { allowedCommandPrefixes } }))} />
              </Row>
              <Row label={t("configuration.allowedWritePaths")} stacked desc={isEn
                ? "One workspace-relative path per line. These exceptions only skip prompts for writes the sandbox already permits."
                : "每行一个相对工作区的路径。仅豁免已被沙箱允许的写入，不会开放新目录。"}>
                <ListEditor key={`paths-${resetVersion}`} label={t("configuration.allowedWritePaths")} items={approval.allowedWritePaths}
                  placeholder={isEn ? "One relative path per line" : "每行一个相对路径"} disabled={!editableExceptions}
                  save={(allowedWritePaths) => write.run(() => daemon.update({ approval: { allowedWritePaths } }))} />
              </Row>
            </details>
            <Note>{t("configuration.auditNote")}</Note>
          </Card>
        </SettingsTab>
        <SettingsTab value="models" label={t("configuration.models")}>
          <Card title={isEn ? "Task model visibility" : "任务模型可见性"} right={
            <Button onClick={() => void loadModels()} disabled={!connected} busy={catalog.busy}>
              <RefreshCw size={13} aria-hidden="true" />{t("common.refresh")}
            </Button>
          }>
            <Note>{isEn
              ? "Choose which entries appear in the task model picker. This does not delete model credentials or disable a provider."
              : "决定任务模型选择器显示哪些条目，不删除模型凭据，也不会停用供应商。"}</Note>
            {catalog.error && <div role="alert"><Note tone="err">{catalog.error}</Note></div>}
            {catalog.busy && !catalog.snapshot && <Loading />}
            {catalog.snapshot && <>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <TextInput type="search" aria-label={isEn ? "Find a task model" : "搜索任务模型"}
                  className="min-w-32 flex-1" value={filter} onChange={(event) => setFilter(event.target.value)}
                  placeholder={isEn ? "Search by name or ID" : "按名称或 ID 搜索"} />
                <Segmented value={hiddenOnly ? "hidden" : "all"} options={[
                  ["all", isEn ? "All" : "全部"], ["hidden", isEn ? "Hidden" : "已隐藏"]
                ]} onChange={(value) => setHiddenOnly(value === "hidden")} />
              </div>
              {!visibleModels.length && <Note>{isEn ? "No matching models." : "没有匹配的模型。"}</Note>}
              <div className="mt-2 max-h-[340px] overflow-y-auto">
                {visibleModels.map((row) => {
                  const visibility = visibilityState(row, hiddenIds);
                  return <Row key={row.id}
                    label={<span className="block break-all">{row.name}</span>}
                    desc={row.missing ? (isEn ? "No longer in the current directory." : "当前目录已不再提供此条目。") : row.id}>
                    {visibility === "partial" && <span className="text-xs text-fg-muted">{isEn ? "Partially hidden" : "部分隐藏"}</span>}
                    {visibility !== "hidden" && !row.missing && <Button disabled={write.blocked} onClick={() => {
                      void write.run(() => daemon.update({ models: { hiddenIds: updateVisibility(row, hiddenIds, false) } }));
                    }}>{isEn ? "Hide" : "隐藏"}<span className="sr-only"> {row.name}</span></Button>}
                    {visibility !== "visible" && <Button disabled={write.blocked} onClick={() => {
                      void write.run(() => daemon.update({ models: { hiddenIds: updateVisibility(row, hiddenIds, true) } }));
                    }}>{row.missing ? (isEn ? "Clear hidden entry" : "清除隐藏记录") : (isEn ? "Show" : "显示")}<span className="sr-only"> {row.name}</span></Button>}
                  </Row>;
                })}
              </div>
            </>}
            <div className="mt-3 flex flex-wrap gap-2">
              <Button onClick={onManageModels}>{isEn ? "Manage models" : "管理模型"}</Button>
              {hiddenIds.length > 0 && <Button disabled={write.blocked} onClick={() => {
                void write.run(() => daemon.update({ models: { hiddenIds: [] } }));
              }}>{isEn ? "Clear all hidden entries" : "清除全部隐藏记录"}</Button>}
            </div>
          </Card>
        </SettingsTab>
        <SettingsTab value="diagnostics" label={t("configuration.advanced")}>
          <Card title={t("configuration.config")}>
            <Row label={t("import.configPath")} desc={daemon.path || "—"}>
              <Button disabled={!connected || !daemon.path} busy={fileAction.busy} onClick={() => void fileAction.run(
                () => daemonRpc.request("fs.openExternal", { path: daemon.path })
              )}>
                <FileText size={13} aria-hidden="true" />{t("configuration.openConfig")}
              </Button>
            </Row>
            {fileAction.error && <div role="alert"><Note tone="err">{fileAction.error}</Note></div>}
            <Row label={isEn ? "Reset engine settings" : "重置引擎设置"} desc={isEn
              ? "Remove engine overrides and restore environment defaults. Device preferences are unchanged."
              : "清除引擎覆盖项，恢复环境默认值。不影响本机界面偏好。"}>
              <DangerConfirm
                label={t("common.reset")}
                title={isEn ? "Reset engine settings" : "重置引擎设置"}
                description={isEn
                  ? "Remove all engine overrides in settings.json and restore environment defaults. Device preferences are unchanged."
                  : "将清除 settings.json 中所有引擎覆盖项并恢复环境默认值，不影响本机界面偏好。"}
                confirmLabel={t("configuration.resetConfirm")}
                disabled={write.blocked} onConfirm={() => {
                  void write.run(() => daemon.reset()).then((ok) => {
                    if (ok) { setPendingPolicy(null); setResetVersion((version) => version + 1); }
                  });
                }} />
            </Row>
          </Card>

          <Card title={t("configuration.diagnostics")} right={
            <Button onClick={() => void runDiagnostics()} disabled={!connected} busy={checkBusy}>
              <RefreshCw size={13} aria-hidden="true" />{t("configuration.runDiagnostics")}
            </Button>
          }>
            {diagnosticError && <div role="alert"><Note tone="err">{diagnosticError}</Note></div>}
            {connected && diagnostics ? <>
              {[
                ["configuration.diag.version", `${diagnostics.daemonVersion} · ${diagnostics.appVersion}`],
                ["configuration.diag.platform", `${diagnostics.platform} · Node ${diagnostics.node}`],
                ["configuration.diag.sandbox", `${diagnostics.sandbox.mode} · ${diagnostics.approvalPolicy}${diagnostics.sandboxCapabilities ? ` · ${diagnostics.sandboxCapabilities.backend} (${diagnostics.sandboxCapabilities.detail})` : ""}`],
                ...(diagnostics.sandboxPool ? [["configuration.diag.instances", t("configuration.diag.instanceStats", diagnostics.sandboxPool)]] : []),
                ["configuration.diag.home", diagnostics.homeDir],
                ["configuration.diag.db", diagnostics.dbPath],
                ["configuration.diag.counts", Object.values(diagnostics.counts).join(" / ")]
              ].map(([key, value]) => <Row key={key} label={t(key)} desc={value} />)}
              {diagnostics.settingsError && <Note tone="err">{diagnostics.settingsError}</Note>}
              <details className="my-2">
                <summary className="cursor-pointer py-2 text-[13px] font-medium text-fg">
                  {isEn ? "Model channels" : "模型通道"} · {diagnostics.endpoints.length}
                </summary>
                {diagnostics.endpoints.map((endpoint) => <Row key={endpoint.endpointId}
                  label={endpoint.logicalModelId} desc={`${endpoint.endpointId} · ${endpoint.providerType}`}>
                  <span className="text-xs text-fg-muted">{!endpoint.enabled ? (isEn ? "Disabled" : "已停用")
                    : endpoint.status === "healthy" ? (isEn ? "Healthy" : "正常")
                    : endpoint.status === "circuit_open" ? (isEn ? "Temporarily offline" : "暂不可用")
                    : (isEn ? "Degraded" : "降级")}</span>
                </Row>)}
              </details>
            </> : !checkBusy && <Note>{t("configuration.diagHint")}</Note>}
          </Card>
        </SettingsTab>
      </SettingsTabs>
    </div>
  );
}
