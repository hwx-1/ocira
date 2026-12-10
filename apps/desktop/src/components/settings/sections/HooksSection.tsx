import React, { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import type { HookEvent, HookRule } from "@myagent/protocol-sdk";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { Button, Card, Note, Row, SectionHeader, Select, Switch, TextInput } from "../primitives";

const EVENTS: HookEvent[] = ["pre-task", "post-task", "pre-tool", "post-tool"];

/** 命令输入：失焦 / 回车才提交；清空时回退到原值（引擎 schema 不接受空命令） */
function CommandInput({ value, disabled, onCommit }: { value: string; disabled?: boolean; onCommit: (next: string) => void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <TextInput
      value={draft}
      disabled={disabled}
      placeholder={t("hooks.commandPlaceholder")}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        const next = draft.trim();
        if (!next) setDraft(value);
        else if (next !== value) onCommit(next);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
    />
  );
}

/** 钩子：任务 / 工具前后执行本机命令；默认关闭，开启需二次确认 */
export function HooksSection() {
  useI18n();
  const { daemon, connected } = useSettings();
  const hooks = daemon.settings.hooks;
  const [armed, setArmed] = useState(false);

  const update = (patch: Partial<typeof hooks>) => void daemon.update({ hooks: { ...hooks, ...patch } });
  const setRule = (index: number, patch: Partial<HookRule>) => {
    const events = hooks.events.map((rule, i) => (i === index ? { ...rule, ...patch } : rule));
    update({ events });
  };

  return (
    <div>
      <SectionHeader title={t("hooks.title")} desc={t("hooks.desc")} />

      <Card title={t("hooks.enable")}>
        <Row label={t("hooks.enable")} desc={t("hooks.enableDesc")}>
          <Switch
            checked={hooks.enabled}
            disabled={!connected}
            onChange={(next) => {
              if (next && !hooks.enabled) setArmed(true);
              else update({ enabled: next });
            }}
          />
        </Row>
        {armed && (
          <Row label={t("hooks.warn")}>
            <Button
              variant="danger"
              onClick={() => {
                setArmed(false);
                update({ enabled: true });
              }}
            >
              {t("hooks.confirmEnable")}
            </Button>
            <Button onClick={() => setArmed(false)}>{t("common.cancel")}</Button>
          </Row>
        )}
        <Note tone="warn">{t("hooks.safety")}</Note>
      </Card>

      <Card
        title={t("hooks.rules")}
        right={
          <Button
            disabled={!connected}
            onClick={() => update({ events: [...hooks.events, { event: "pre-task", command: "true", timeoutMs: 60_000 }] })}
          >
            <Plus size={13} />
            {t("hooks.addRule")}
          </Button>
        }
      >
        {hooks.events.length === 0 && <div className="text-xs text-fg-faint">{t("hooks.empty")}</div>}
        {hooks.events.map((rule, index) => (
          <div key={index} className="flex items-center gap-2 border-t border-line py-2 first:border-t-0">
            <Select
              className="w-[116px] shrink-0"
              value={rule.event}
              disabled={!connected}
              options={EVENTS.map((event) => [event, t(`hooks.event.${event}`)] as [string, string])}
              onChange={(event) => setRule(index, { event: event as HookEvent })}
            />
            <CommandInput
              value={rule.command}
              disabled={!connected}
              onCommit={(command) => setRule(index, { command })}
            />
            <TextInput
              className="w-[84px] shrink-0"
              value={String(Math.round(rule.timeoutMs / 1000))}
              disabled={!connected}
              onChange={(e) => {
                const sec = Number(e.target.value);
                if (Number.isFinite(sec) && sec >= 1) setRule(index, { timeoutMs: Math.min(sec, 600) * 1000 });
              }}
            />
            <span className="shrink-0 text-[11px] text-fg-faint">{t("hooks.seconds")}</span>
            <button
              type="button"
              className="shrink-0 rounded p-1 text-fg-muted hover:bg-hover hover:text-red"
              title={t("common.delete")}
              onClick={() => update({ events: hooks.events.filter((_, i) => i !== index) })}
            >
              <Trash2 size={13} />
            </button>
          </div>
        ))}
      </Card>
    </div>
  );
}
