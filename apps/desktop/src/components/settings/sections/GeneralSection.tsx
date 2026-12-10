import React, { useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { SPEED_PRESETS, type Speed } from "@myagent/protocol-sdk";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { Card, Note, Row, SectionHeader, Segmented, Select, Switch, TextInput } from "../primitives";

/** 失焦或回车才提交：避免每敲一个字符就写一次设置 */
function CommitInput({
  value,
  onCommit,
  placeholder,
  disabled
}: {
  value: string;
  onCommit: (next: string) => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <TextInput
      className="w-[260px]"
      value={draft}
      placeholder={placeholder}
      disabled={disabled}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        if (draft !== value) onCommit(draft.trim());
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
    />
  );
}

/** 一般：权限档位 / 速度 / 语言 / 默认隔离 / 自动更新 / 发送快捷键 / 终端与文件 */
export function GeneralSection() {
  useI18n();
  const { daemon, prefs, updatePrefs, connected } = useSettings();
  const sandbox = daemon.settings.sandbox;
  const execution = daemon.settings.execution;

  const setSpeed = (speed: Speed) => {
    void daemon.update({ execution: { speed, ...SPEED_PRESETS[speed] } });
  };

  return (
    <div>
      <SectionHeader title={t("general.title")} desc={t("general.desc")} />

      <Card title={t("general.permission")}>
        <Row label={t("general.mode")} desc={connected ? undefined : t("nav.engineOffline")}>
          <Segmented
            value={sandbox.mode}
            disabled={!connected}
            options={[
              ["read-only", t("general.permission.readOnly")],
              ["workspace-write", t("general.permission.workspaceWrite")],
              ["full-access", t("general.permission.fullAccess")]
            ]}
            onChange={(mode) => void daemon.update({ sandbox: { mode } })}
          />
        </Row>
        <Row label={t("general.allowNetwork")} desc={t("general.allowNetworkDesc")}>
          <Switch
            checked={sandbox.allowNetwork}
            disabled={!connected || sandbox.mode === "full-access"}
            onChange={(allowNetwork) => void daemon.update({ sandbox: { allowNetwork } })}
          />
        </Row>
        {sandbox.mode === "full-access" && (
          <Note tone="warn">
            <span className="inline-flex items-center gap-1">
              <ShieldAlert size={12} />
              {t("general.permission.fullAccessWarn")}
            </span>
          </Note>
        )}
      </Card>

      <Card title={t("general.speed")}>
        <Row label={t("general.mode")} desc={t("general.speedDesc")}>
          <Segmented
            value={execution.speed}
            disabled={!connected}
            options={[
              ["slow", t("general.speed.slow")],
              ["standard", t("general.speed.standard")],
              ["fast", t("general.speed.fast")]
            ]}
            onChange={setSpeed}
          />
        </Row>
        <Row label={t("general.concurrency")}>
          <div className="flex items-center gap-2 text-xs text-fg-muted">
            <span>
              {execution.maxConcurrentTasks} 任务 / {execution.maxNodesPerTask} 节点
            </span>
          </div>
        </Row>
      </Card>

      <Card title={t("general.interface")}>
        <Row label={t("general.language")}>
          <Select
            value={prefs.language}
            options={[
              ["system", t("general.language.system")],
              ["zh", t("general.language.zh")],
              ["en", t("general.language.en")]
            ]}
            onChange={(language) => updatePrefs({ language: language as typeof prefs.language })}
          />
        </Row>
        <Row label={t("general.defaultIsolation")} desc={t("general.defaultIsolationDesc")}>
          <Segmented
            value={prefs.defaultIsolation}
            options={[
              ["worktree", t("general.defaultIsolation.worktree")],
              ["local", t("general.defaultIsolation.local")]
            ]}
            onChange={(defaultIsolation) => updatePrefs({ defaultIsolation })}
          />
        </Row>
        <Row label={t("general.sendShortcut")}>
          <Select
            value={prefs.sendShortcut}
            options={[
              ["enter", t("general.sendShortcut.enter")],
              ["modEnter", t("general.sendShortcut.modEnter")]
            ]}
            onChange={(sendShortcut) => updatePrefs({ sendShortcut: sendShortcut as typeof prefs.sendShortcut })}
          />
        </Row>
        <Row label={t("general.followUp")} desc={t("general.followUpDesc")}>
          <Segmented
            value={daemon.settings.followUp.mode}
            disabled={!connected}
            options={[
              ["queue", t("general.followUp.queue")],
              ["interrupt", t("general.followUp.interrupt")]
            ]}
            onChange={(mode) => void daemon.update({ followUp: { mode } })}
          />
        </Row>
        <Row label={t("general.showContextUsage")} desc={t("general.showContextUsageDesc")}>
          <Switch
            checked={prefs.showContextUsage}
            onChange={(showContextUsage) => updatePrefs({ showContextUsage })}
          />
        </Row>
        <Row label={t("general.autoUpdate")} desc={t("general.autoUpdateDesc")}>
          <Switch checked={prefs.autoCheckUpdate} onChange={(autoCheckUpdate) => updatePrefs({ autoCheckUpdate })} />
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
            value={daemon.settings.terminal.shell}
            disabled={!connected}
            placeholder="/bin/zsh"
            onCommit={(shell) => void daemon.update({ terminal: { shell } })}
          />
        </Row>
        <Row label={t("general.fileOpener")} desc={t("general.fileOpenerDesc")}>
          <CommitInput
            value={prefs.defaultFileOpener}
            placeholder="Visual Studio Code"
            onCommit={(defaultFileOpener) => updatePrefs({ defaultFileOpener })}
          />
        </Row>
        <Row label={t("general.defaultWorkspace")} desc={t("general.defaultWorkspaceDesc")}>
          <CommitInput
            value={prefs.defaultWorkspace}
            placeholder="~/"
            onCommit={(defaultWorkspace) => updatePrefs({ defaultWorkspace })}
          />
        </Row>
      </Card>
    </div>
  );
}
