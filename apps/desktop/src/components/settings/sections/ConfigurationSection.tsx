import React, { useCallback, useEffect, useState } from "react";
import { FileText, RefreshCw } from "lucide-react";
import type { ApprovalPolicy, TaskModelOption } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { StringList } from "../StringList";
import { Button, Card, DangerConfirm, Note, Row, SectionHeader, Segmented, Select, Switch } from "../primitives";

interface Diagnostics {
  daemonVersion: string;
  appVersion: string;
  platform: string;
  node: string;
  homeDir: string;
  dbPath: string;
  expertsDir: string;
  settingsPath: string;
  settingsError: string | null;
  sandbox: { mode: string; allowNetwork: boolean };
  approvalPolicy: string;
  hooksEnabled: boolean;
  counts: { tasks: number; archivedTasks: number; memories: number; plugins: number; projects: number };
  endpoints: Array<{ endpointId: string; logicalModelId: string; providerType: string; enabled: boolean; status: string }>;
}

/** 构成：审批三档 + 免审列表 + 模型能力筛选 + 配置文件 / 诊断 / 重置 / 版本 */
export function ConfigurationSection() {
  useI18n();
  const { daemon, connected } = useSettings();
  const approval = daemon.settings.approval;
  const [armedNever, setArmedNever] = useState(false);
  const [models, setModels] = useState<TaskModelOption[]>([]);
  const [diagnostics, setDiagnostics] = useState<Diagnostics | null>(null);
  const [busy, setBusy] = useState<"diag" | "models" | "open" | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const loadModels = useCallback(async () => {
    if (!connected) return;
    setBusy("models");
    try {
      const snap = await daemonRpc.request<{ taskModels: TaskModelOption[] }>("models.snapshot", {});
      setModels(snap.taskModels ?? []);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }, [connected]);

  const loadDiagnostics = useCallback(async () => {
    if (!connected) return;
    setBusy("diag");
    try {
      setDiagnostics(await daemonRpc.request<Diagnostics>("system.diagnostics", {}));
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }, [connected]);

  useEffect(() => {
    void loadModels();
  }, [loadModels]);

  const setPolicy = (policy: ApprovalPolicy) => {
    if (policy === "never" && approval.policy !== "never") {
      setArmedNever(true);
      return;
    }
    setArmedNever(false);
    void daemon.update({ approval: { policy } });
  };

  const hidden = daemon.settings.models.hiddenIds;
  const toggleModel = (id: string, show: boolean) => {
    const next = show ? hidden.filter((entry) => entry !== id) : [...hidden, id];
    void daemon.update({ models: { hiddenIds: next } });
  };

  return (
    <div>
      <SectionHeader title={t("configuration.title")} desc={t("configuration.desc")} />

      <Card title={t("configuration.approval")}>
        <Row label={t("configuration.policy")} desc={t("configuration.policyDesc")}>
          <Segmented
            value={approval.policy}
            disabled={!connected}
            options={[
              ["always", t("configuration.policy.always")],
              ["by-risk", t("configuration.policy.byRisk")],
              ["never", t("configuration.policy.never")]
            ]}
            onChange={setPolicy}
          />
        </Row>
        {armedNever && (
          <Row label={t("configuration.policy.neverWarn")}>
            <Button
              variant="danger"
              onClick={() => {
                setArmedNever(false);
                void daemon.update({ approval: { policy: "never" } });
              }}
            >
              {t("configuration.policy.neverConfirm")}
            </Button>
            <Button onClick={() => setArmedNever(false)}>{t("common.cancel")}</Button>
          </Row>
        )}
        <Row label={t("configuration.timeout")} desc={t("configuration.timeoutDesc")}>
          <Select
            value={String(approval.timeoutMs)}
            disabled={!connected}
            options={[
              ["900000", t("configuration.timeout.15m")],
              ["1800000", t("configuration.timeout.30m")],
              ["3600000", t("configuration.timeout.1h")],
              ["0", t("configuration.timeoutNever")]
            ]}
            onChange={(value) => void daemon.update({ approval: { timeoutMs: Number(value) } })}
          />
        </Row>
        <Row label={t("configuration.allowedPrefixes")} desc={t("configuration.allowedPrefixesDesc")} stacked>
          <StringList
            items={approval.allowedCommandPrefixes}
            placeholder="pnpm test"
            disabled={!connected || approval.policy !== "by-risk"}
            onChange={(allowedCommandPrefixes) => void daemon.update({ approval: { allowedCommandPrefixes } })}
          />
        </Row>
        <Row label={t("configuration.allowedWritePaths")} desc={t("configuration.allowedWritePathsDesc")} stacked>
          <StringList
            items={approval.allowedWritePaths}
            placeholder="docs/"
            disabled={!connected || approval.policy !== "by-risk"}
            onChange={(allowedWritePaths) => void daemon.update({ approval: { allowedWritePaths } })}
          />
        </Row>
        <Note>{t("configuration.auditNote")}</Note>
      </Card>

      <Card
        title={t("configuration.models")}
        right={
          <Button onClick={() => void loadModels()} disabled={!connected} busy={busy === "models"}>
            <RefreshCw size={13} />
            {t("common.refresh")}
          </Button>
        }
      >
        <Row label={t("configuration.modelsDesc")} stacked>
          <div className="flex flex-col gap-1.5">
            {models.length === 0 && <div className="text-xs text-fg-faint">{t("common.empty")}</div>}
            {models.map((model) => (
              <div key={model.id} className="flex items-center gap-2 rounded-lg border border-line bg-surface px-2.5 py-2 text-xs">
                <span className="min-w-0 flex-1 truncate text-fg">{model.displayName}</span>
                <span className="shrink-0 text-[11px] text-fg-faint">{model.source}</span>
                <Switch
                  checked={!hidden.includes(model.id)}
                  disabled={!connected}
                  label={model.displayName}
                  onChange={(show) => toggleModel(model.id, show)}
                />
              </div>
            ))}
          </div>
        </Row>
      </Card>

      <Card title={t("configuration.config")}>
        <Row label={t("import.configPath")}>
          <span className="max-w-[380px] truncate font-code text-[11.5px] text-fg-muted" title={daemon.path}>
            {daemon.path || "—"}
          </span>
          <Button
            disabled={!connected || !daemon.path}
            busy={busy === "open"}
            onClick={() => {
              setBusy("open");
              void daemonRpc
                .request("fs.openExternal", { path: daemon.path })
                .catch((err) => setMessage(err instanceof Error ? err.message : String(err)))
                .finally(() => setBusy(null));
            }}
          >
            <FileText size={13} />
            {t("configuration.openConfig")}
          </Button>
        </Row>
        <Row label={t("configuration.reset")} desc={t("configuration.resetDesc")}>
          <DangerConfirm
            label={t("configuration.reset")}
            confirmLabel={t("configuration.resetConfirm")}
            disabled={!connected}
            onConfirm={() => void daemon.reset()}
          />
        </Row>
      </Card>

      <Card
        title={t("configuration.diagnostics")}
        right={
          <Button onClick={() => void loadDiagnostics()} disabled={!connected} busy={busy === "diag"}>
            <RefreshCw size={13} />
            {t("configuration.runDiagnostics")}
          </Button>
        }
      >
        {diagnostics ? (
          <div className="flex flex-col gap-1 text-xs">
            {(
              [
                ["configuration.diag.version", `${diagnostics.daemonVersion}（应用 ${diagnostics.appVersion}）`],
                ["configuration.diag.platform", `${diagnostics.platform} · Node ${diagnostics.node}`],
                ["configuration.diag.sandbox", `${diagnostics.sandbox.mode} · ${diagnostics.approvalPolicy}`],
                ["configuration.diag.home", diagnostics.homeDir],
                ["configuration.diag.db", diagnostics.dbPath],
                [
                  "configuration.diag.counts",
                  `${diagnostics.counts.tasks} / ${diagnostics.counts.archivedTasks} / ${diagnostics.counts.memories} / ${diagnostics.counts.plugins} / ${diagnostics.counts.projects}`
                ]
              ] as Array<[string, string]>
            ).map(([key, value]) => (
              <div key={key} className="flex items-baseline gap-2 border-t border-line py-1.5 first:border-t-0">
                <span className="w-28 shrink-0 text-fg-faint">{t(key)}</span>
                <span className="min-w-0 flex-1 break-all font-code text-[11.5px] text-fg">{value}</span>
              </div>
            ))}
            {diagnostics.settingsError && <Note tone="err">{diagnostics.settingsError}</Note>}
          </div>
        ) : (
          <div className="text-xs text-fg-faint">{t("configuration.diagHint")}</div>
        )}
      </Card>

      {message && <Note tone="err">{message}</Note>}
    </div>
  );
}
