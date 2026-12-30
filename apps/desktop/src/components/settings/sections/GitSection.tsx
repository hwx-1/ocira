import { GitBranch } from "lucide-react";
import React, { useEffect, useState } from "react";
import type { MergeStrategy } from "@myagent/protocol-sdk";
import { useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { SettingsConfirmDialog } from "../SettingsConfirmDialog";
import { StringList } from "../StringList";
import { useSettingsDraft } from "../use-settings-draft";
import { Button, Card, Note, Row, SectionDescription, Segmented, Switch, TextInput } from "../primitives";

/** Git：分支命名模板 / 合并策略 / PR 自动合并（force push 始终禁用） */
export function GitSection() {
  const { t, lang } = useI18n();
  const { daemon, connected } = useSettings();
  const git = daemon.settings.git;
  const template = useSettingsDraft(git.branchTemplate);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const next = template.draft.trim();
  const validTemplate = Boolean(next) && !/[\s\x00-\x1f\x7f\\~^:?*\[\]]/u.test(next)
    && !/(?:\.\.|@\{|\/\/|^[.\/-]|[.\/]$|(?:^|\/)\.|\.lock(?:\/|$))/u.test(next)
    && !/[{}]/u.test(next.replaceAll("{taskId}", ""));
  const blocked = !connected || daemon.ready === false || daemon.loading || daemon.saving;
  useEffect(() => {
    if (!connected || git.prAutoMerge) setConfirming(false);
  }, [connected, git.prAutoMerge]);
  const save = async (patch: Partial<typeof git>) => {
    if (blocked) return;
    setError(null);
    try {
      await daemon.update({ git: patch });
      if (patch.branchTemplate) template.setDraft(patch.branchTemplate);
      setConfirming(false);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  };

  return (
    <div>
      <SectionDescription desc={t("git.desc")} />

      <Card title={t("git.branch")}>
        <Row label={t("git.branchTemplate")} desc={t("git.branchTemplateDesc")}>
          <div className="flex flex-wrap items-center gap-2">
            <TextInput aria-label={t("git.branchTemplate")} className="w-[225px] max-w-full" value={template.draft}
              disabled={blocked} onChange={e => template.setDraft(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter" && template.dirty && validTemplate) void save({ branchTemplate: next }); }} />
            {template.dirty && <Button disabled={blocked} onClick={template.restore}>{t("common.cancel")}</Button>}
            <Button disabled={blocked || !template.dirty || !validTemplate} onClick={() => void save({ branchTemplate: next })}>{t("common.save")}</Button>
          </div>
        </Row>
        {template.dirty && !validTemplate && <Note tone="err">{lang === "zh" ? "请输入有效的 Git 分支名模板，如 myagent/{taskId}。" : "Enter a valid Git branch template, such as myagent/{taskId}."}</Note>}
      </Card>

      {validTemplate && <div className="settings-example">
        <GitBranch size={20} className="shrink-0" aria-hidden />
        <div>{t("git.example")}<code className="mt-1 block font-code text-xs text-fg-muted">{next.replaceAll("{taskId}", "task-1042")}</code></div>
      </div>}

      <Card title={lang === "zh" ? "受保护分支" : "Protected branches"}>
        <Row
          label={lang === "zh" ? "分支保护名单" : "Protected branch names"}
          desc={lang === "zh"
            ? "合并或推送到这些分支时，系统将强制弹出二次确认，且始终禁止强制推送（默认包含 main、master）。"
            : "Merging or pushing to these branches requires secondary confirmation, and force push is always blocked."}
          stacked
        >
          <StringList
            items={git.protectedBranches ?? ["main", "master"]}
            placeholder="release/prod"
            disabled={blocked}
            onChange={(protectedBranches) => void save({ protectedBranches })}
          />
        </Row>
      </Card>

      <Card title={t("git.merge")}>
        <Row label={t("git.mergeStrategy")} desc={t("git.mergeStrategyDesc")}>
          <Segmented
            value={git.mergeStrategy}
            disabled={blocked}
            options={[
              ["squash", t("git.mergeStrategy.squash")],
              ["merge", t("git.mergeStrategy.merge")],
              ["rebase", t("git.mergeStrategy.rebase")]
            ]}
            onChange={(mergeStrategy) => void save({ mergeStrategy: mergeStrategy as MergeStrategy })}
          />
        </Row>
        <Row label={t("git.prAutoMerge")} desc={t("git.prAutoMergeDesc")}>
          <Switch
            label={t("git.prAutoMerge")}
            checked={git.prAutoMerge}
            disabled={blocked}
            onChange={prAutoMerge => prAutoMerge ? setConfirming(true) : void save({ prAutoMerge: false })}
          />
        </Row>
        <SettingsConfirmDialog
          open={confirming && connected && !git.prAutoMerge}
          tone="warn"
          title={t("git.prAutoMerge")}
          description={lang === "zh"
            ? "允许随后创建的 PR 自动合并？开启后，通过 gh CLI 创建的新 PR 会尝试启用自动合并（仍受仓库保护规则约束）。"
            : "Enable automatic merge for future pull requests? Newly created PRs will attempt to enable auto-merge via gh CLI (subject to repository rules)."}
          confirmLabel={lang === "zh" ? "确认开启" : "Enable"}
          confirmDisabled={blocked}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void save({ prAutoMerge: true })}
        />
        {error && <p role="alert" className="m-0 text-xs text-red">{error}</p>}
      </Card>
      <div className="settings-example">{t("git.forcePushNote")}</div>
    </div>
  );
}
