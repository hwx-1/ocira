import React, { useEffect, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import type { HookEvent, HookRule } from "@myagent/protocol-sdk";
import { useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { SettingsConfirmDialog } from "../SettingsConfirmDialog";
import { Button, Card, Note, Row, SectionDescription, Select, Switch, TextInput } from "../primitives";
import { environmentTimeout } from "./EnvironmentSection";

const EVENTS: HookEvent[] = ["pre-task", "post-task", "pre-tool", "post-tool"];
type DraftRule = { event: HookEvent; command: string; seconds: string };
const draftsOf = (events: HookRule[]): DraftRule[] =>
  events.map(({ event, command, timeoutMs }) => ({ event, command, seconds: String(timeoutMs / 1000) }));

export function HooksSection() {
  const { t, lang } = useI18n();
  const { daemon, connected } = useSettings();
  const hooks = daemon.settings.hooks;
  const baseline = JSON.stringify(draftsOf(hooks.events));
  const prior = useRef(baseline);
  const [rules, setRules] = useState(() => draftsOf(hooks.events));
  const [armed, setArmed] = useState<"enable" | "save" | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = JSON.stringify(rules) !== baseline;
  const disabled = !connected || daemon.ready === false || daemon.loading || saving;
  const valid = rules.every(rule => rule.command.trim() && environmentTimeout(rule.seconds) !== null);
  useEffect(() => {
    const previous = prior.current;
    prior.current = baseline;
    setRules(current => JSON.stringify(current) === previous ? JSON.parse(baseline) as DraftRule[] : current);
  }, [baseline]);
  useEffect(() => {
    if (!connected) setArmed(null);
  }, [connected]);
  const edit = (next: DraftRule[]) => { setRules(next); setArmed(null); };
  const update = async (patch: Partial<typeof hooks>) => {
    if (disabled) return;
    setSaving(true); setError(null);
    try { await daemon.update({ hooks: patch }); setArmed(null); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setSaving(false); }
  };
  const setRule = (index: number, patch: Partial<DraftRule>) =>
    edit(rules.map((rule, i) => i === index ? { ...rule, ...patch } : rule));
  const commitRules = () => void update({
    events: rules.map(({ command, event, seconds }) => ({
      event, command: command.trim(), timeoutMs: environmentTimeout(seconds)!
    }))
  });
  const save = () => {
    if (!dirty || !valid) return;
    if (hooks.enabled) { setArmed("save"); return; }
    commitRules();
  };

  return <div>
    <SectionDescription desc={t("hooks.desc")} />
    <SettingsConfirmDialog
      open={armed === "enable" && connected && !hooks.enabled}
      tone="danger"
      title={t("hooks.enable")}
      description={t("hooks.warn")}
      confirmLabel={t("hooks.confirmEnable")}
      confirmDisabled={disabled}
      busy={saving}
      onCancel={() => setArmed(null)}
      onConfirm={() => void update({ enabled: true })}
    />
    <SettingsConfirmDialog
      open={armed === "save" && connected && hooks.enabled}
      tone="warn"
      title={lang === "zh" ? "确认保存钩子规则" : "Confirm hook rules"}
      description={t("hooks.warn")}
      confirmLabel={lang === "zh" ? "确认保存生效" : "Confirm and apply"}
      confirmDisabled={disabled || !valid}
      busy={saving}
      onCancel={() => setArmed(null)}
      onConfirm={commitRules}
    />
    <Card>
      <Row label={t("hooks.enable")} desc={t("hooks.enableDesc")}>
        <Switch label={t("hooks.enable")} checked={hooks.enabled} disabled={disabled || (!hooks.enabled && dirty)}
          onChange={next => { if (next) setArmed("enable"); else void update({ enabled: false }); }} />
      </Row>
    </Card>
    <div className="mb-6"><Note tone="warn">{t("hooks.safety")}</Note></div>
    <Card plain title={t("hooks.rules")} right={<Button variant="primary" disabled={disabled || rules.length >= 50}
      onClick={() => edit([...rules, { event: "pre-task", command: "", seconds: "60" }])}>
      <Plus size={13} /> {t("hooks.addRule")}
    </Button>}>
      {!rules.length && <Note>{t("hooks.empty")}</Note>}
      {rules.map((rule, index) => <div key={index} className="settings-panel mb-4 flex flex-wrap items-center gap-3">
        <Select label={lang === "zh" ? `第 ${index + 1} 条触发时机` : `Trigger ${index + 1}`}
          value={rule.event} disabled={disabled}
          options={EVENTS.map(event => [event, t(`hooks.event.${event}`)] as [string, string])}
          onChange={event => setRule(index, { event: event as HookEvent })} />
        <button type="button" className="ml-auto oc-button oc-button--icon size-7" aria-label={t("common.delete")}
          disabled={disabled} onClick={() => edit(rules.filter((_, i) => i !== index))}><Trash2 size={13} /></button>
        <TextInput className="font-code" aria-label={t("hooks.commandPlaceholder")} value={rule.command}
          disabled={disabled} placeholder={t("hooks.commandPlaceholder")} onChange={e => setRule(index, { command: e.target.value })} />
        <span className="ml-auto text-xs text-fg-muted">{t("environment.timeout")}</span>
        <TextInput className="max-w-20" aria-label={t("environment.timeout")} inputMode="decimal" value={rule.seconds}
          disabled={disabled} onChange={e => setRule(index, { seconds: e.target.value })} />
        <span className="text-xs text-fg-muted">{t("hooks.seconds")}</span>
      </div>)}
      {dirty && <div className="mt-2 flex flex-wrap justify-end gap-2">
        <Button disabled={saving} onClick={() => edit(draftsOf(hooks.events))}>{t("common.cancel")}</Button>
        <Button variant="primary" disabled={disabled || !valid} busy={saving} onClick={save}>
          {t("common.save")}
        </Button>
      </div>}
      {!valid && <Note tone="err">{lang === "zh" ? "每条规则须有命令，超时 1 至 600 秒。" : "Enter a command and a 1–600 second timeout for each rule."}</Note>}
      {error && <p role="alert" className="m-0 mt-2 text-xs text-red">{error}</p>}
    </Card>
  </div>;
}
