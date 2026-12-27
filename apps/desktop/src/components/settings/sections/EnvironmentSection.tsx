import React, { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw, Terminal } from "lucide-react";
import type { ProjectInfo } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { SettingsConfirmDialog } from "../SettingsConfirmDialog";
import { useSettingsDraft } from "../use-settings-draft";
import { Button, Card, Note, Row, SectionDescription, Select, TextArea, TextInput } from "../primitives";

export function environmentTimeout(value: string): number | null {
  const text = value.trim();
  if (!/^\d+(?:\.\d{1,3})?$/u.test(text)) return null;
  const ms = Math.round(Number(text) * 1000);
  return ms >= 1_000 && ms <= 600_000 ? ms : null;
}

function ProjectEnvRow({ path, name }: { path: string; name: string }) {
  const { t, lang } = useI18n();
  const { daemon, connected } = useSettings();
  const config = daemon.settings.environment.projects[path] ?? { setup: "", timeoutMs: 120_000 };
  const setup = useSettingsDraft(config.setup);
  const timeout = useSettingsDraft(String(config.timeoutMs / 1000));
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = setup.dirty || timeout.dirty;
  const ms = environmentTimeout(timeout.draft);
  const disabled = !connected || daemon.ready === false || daemon.loading || saving;
  const save = async () => {
    if (disabled || ms === null) return;
    setSaving(true);
    setError(null);
    try {
      const script = setup.draft.trim();
      await daemon.update({ environment: { projects: { [path]: script ? { setup: script, timeoutMs: ms } : null } } });
      setup.setDraft(script);
      timeout.setDraft(String((script ? ms : 120_000) / 1000));
      setConfirming(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Card plain title={t("environment.setup")}>
      <div className="settings-editor">
        <TextArea rows={7} spellCheck={false} aria-label={t("environment.setupPlaceholder")} value={setup.draft} disabled={disabled}
          placeholder={t("environment.setupPlaceholder")} onChange={e => { setup.setDraft(e.target.value); setConfirming(false); }} />
        <div className="flex items-center gap-2 text-xs text-fg-muted">
          <Terminal size={16} />Shell · {name}
        </div>
      </div>
      <div className="settings-panel mt-4 flex flex-wrap items-center justify-end gap-2 text-[13px]">
        <label className="mr-auto flex flex-wrap items-center gap-2">{t("environment.timeout")}
          <TextInput className="max-w-20" aria-label={t("environment.timeout")} inputMode="decimal" value={timeout.draft} disabled={disabled}
            onChange={e => { timeout.setDraft(e.target.value); setConfirming(false); }} />{t("hooks.seconds")}
        </label>
        {dirty && <Button disabled={saving} onClick={() => { setup.restore(); timeout.restore(); setConfirming(false); setError(null); }}>{t("common.cancel")}</Button>}
        <Button variant="primary" busy={saving} disabled={disabled || !dirty || ms === null}
          onClick={() => setup.draft.trim() && setup.dirty ? setConfirming(true) : void save()}>
          {t("common.save")}
        </Button>
      </div>
      <SettingsConfirmDialog
        open={confirming && connected}
        tone="warn"
        title={lang === "zh" ? "确认保存初始化脚本" : "Confirm setup script"}
        description={lang === "zh"
          ? `此脚本会在「${name}」的任务开始前自动运行。请确认命令和来源可信。`
          : `This script will run automatically before tasks in "${name}". Verify the commands and their source.`}
        confirmLabel={lang === "zh" ? "确认保存脚本" : "Confirm script"}
        confirmDisabled={disabled || ms === null}
        busy={saving}
        onCancel={() => setConfirming(false)}
        onConfirm={() => void save()}
      >
        <pre className="m-0 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-subtle p-3 font-code text-xs text-fg">
          {setup.draft.trim()}
        </pre>
      </SettingsConfirmDialog>
      <Note tone="warn">{lang === "zh" ? "脚本失败或超时会终止任务。请只为信任的项目配置脚本。" : "A failed or timed-out script stops the task. Only configure scripts for trusted projects."}</Note>
      {ms === null && <Note tone="err">{lang === "zh" ? "超时须在 1 至 600 秒之间。" : "Enter a timeout between 1 and 600 seconds."}</Note>}
      {error && <p role="alert" className="m-0 text-xs text-red">{error}</p>}
    </Card>
  );
}

export function EnvironmentSection() {
  const { t } = useI18n();
  const { connected } = useSettings();
  const [selected, setSelected] = useState("");
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const load = useCallback(async () => {
    if (!connected) { setLoading(false); return; }
    const request = ++latest.current;
    setLoading(true); setError(null);
    try {
      const data = await daemonRpc.request<ProjectInfo[]>("project.list", {});
      if (request === latest.current) setProjects(data);
    } catch (err) {
      if (request === latest.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === latest.current) setLoading(false);
    }
  }, [connected]);
  useEffect(() => { void load(); return () => { ++latest.current; }; }, [load]);

  const current = projects.find(p => p.path === selected) ?? projects[0];
  return <div>
    <SectionDescription desc={t("environment.desc")} />
    <Card title={t("environment.projects")} right={<Button onClick={() => void load()} disabled={!connected} busy={loading}>
      <RefreshCw size={13} /> {t("common.refresh")}
    </Button>}>
      {error && <p role="alert" className="m-0 mb-2 text-xs text-red">{error}</p>}
      {!projects.length && !loading && !error && connected && <Note>{t("environment.empty")}</Note>}
      {current && <Row label={current.name} desc={current.path}>
        <Select label={t("environment.projects")} value={current.path} onChange={setSelected}
          options={projects.map(project => [project.path, project.name])} />
      </Row>}
    </Card>
    {projects.map(project => <div key={project.path} hidden={current?.path !== project.path}>
      <ProjectEnvRow path={project.path} name={project.name} />
    </div>)}
  </div>;
}
