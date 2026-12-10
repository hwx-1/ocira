import React, { useEffect, useState } from "react";
import type { MergeStrategy } from "@myagent/protocol-sdk";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { Card, Note, Row, SectionHeader, Segmented, Switch, TextInput } from "../primitives";

/** Git：分支命名模板 / 合并策略 / PR 自动合并（force push 始终禁用） */
export function GitSection() {
  useI18n();
  const { daemon, connected } = useSettings();
  const git = daemon.settings.git;
  const [template, setTemplate] = useState(git.branchTemplate);

  useEffect(() => setTemplate(git.branchTemplate), [git.branchTemplate]);

  return (
    <div>
      <SectionHeader title={t("git.title")} desc={t("git.desc")} />

      <Card title={t("git.branch")}>
        <Row label={t("git.branchTemplate")} desc={t("git.branchTemplateDesc")}>
          <TextInput
            className="w-[260px]"
            value={template}
            disabled={!connected}
            onChange={(e) => setTemplate(e.target.value)}
            onBlur={() => {
              const next = template.trim();
              if (next && next !== git.branchTemplate) void daemon.update({ git: { branchTemplate: next } });
              else setTemplate(git.branchTemplate);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
          />
        </Row>
      </Card>

      <Card title={t("git.merge")}>
        <Row label={t("git.mergeStrategy")} desc={t("git.mergeStrategyDesc")}>
          <Segmented
            value={git.mergeStrategy}
            disabled={!connected}
            options={[
              ["squash", t("git.mergeStrategy.squash")],
              ["merge", t("git.mergeStrategy.merge")],
              ["rebase", t("git.mergeStrategy.rebase")]
            ]}
            onChange={(mergeStrategy) => void daemon.update({ git: { mergeStrategy: mergeStrategy as MergeStrategy } })}
          />
        </Row>
        <Row label={t("git.prAutoMerge")} desc={t("git.prAutoMergeDesc")}>
          <Switch
            checked={git.prAutoMerge}
            disabled={!connected}
            onChange={(prAutoMerge) => void daemon.update({ git: { prAutoMerge } })}
          />
        </Row>
        <Note>{t("git.forcePushNote")}</Note>
      </Card>
    </div>
  );
}
