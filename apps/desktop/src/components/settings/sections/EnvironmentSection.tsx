import React, { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { ProjectInfo } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { Button, Card, Note, Row, SectionHeader, TextArea, TextInput } from "../primitives";

/** 单个项目的初始化脚本：失焦提交，留空 = 不执行 */
function ProjectEnvRow({ path, name }: { path: string; name: string }) {
  const { daemon, connected } = useSettings();
  const config = daemon.settings.environment.projects[path] ?? { setup: "", timeoutMs: 120_000 };
  const [setup, setSetup] = useState(config.setup);
  const [timeoutSec, setTimeoutSec] = useState(String(Math.round(config.timeoutMs / 1000)));

  useEffect(() => {
    setSetup(config.setup);
    setTimeoutSec(String(Math.round(config.timeoutMs / 1000)));
  }, [config.setup, config.timeoutMs]);

  const commit = (nextSetup: string, nextTimeoutSec: number) => {
    const timeoutMs = Math.min(Math.max(Math.round(nextTimeoutSec) || 120, 1), 600) * 1000;
    if (nextSetup === config.setup && timeoutMs === config.timeoutMs) return;
    void daemon.update({ environment: { projects: { [path]: { setup: nextSetup, timeoutMs } } } });
  };

  return (
    <Row label={name} desc={path} stacked>
      <TextArea
        rows={3}
        value={setup}
        disabled={!connected}
        placeholder={t("environment.setupPlaceholder")}
        onChange={(e) => setSetup(e.target.value)}
        onBlur={() => commit(setup.trim(), Number(timeoutSec))}
      />
      <div className="mt-1.5 flex items-center justify-end gap-2 text-xs text-fg-faint">
        <span>{t("environment.timeout")}</span>
        <TextInput
          className="w-[84px]"
          value={timeoutSec}
          disabled={!connected}
          onChange={(e) => setTimeoutSec(e.target.value)}
          onBlur={() => commit(setup.trim(), Number(timeoutSec))}
        />
        <span>{t("hooks.seconds")}</span>
      </div>
    </Row>
  );
}

/** 环境：每个项目一条初始化脚本，任务启动前在执行目录运行 */
export function EnvironmentSection() {
  useI18n();
  const { connected } = useSettings();
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    if (!connected) return;
    setLoading(true);
    try {
      setProjects(await daemonRpc.request<ProjectInfo[]>("project.list", {}));
    } finally {
      setLoading(false);
    }
  }, [connected]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div>
      <SectionHeader title={t("environment.title")} desc={t("environment.desc")} />

      <Card
        title={t("environment.projects")}
        right={
          <Button onClick={() => void load()} disabled={!connected} busy={loading}>
            <RefreshCw size={13} />
            {t("common.refresh")}
          </Button>
        }
      >
        {projects.length === 0 && <div className="text-xs text-fg-faint">{t("environment.empty")}</div>}
        {projects.map((project) => (
          <ProjectEnvRow key={project.path} path={project.path} name={project.name} />
        ))}
        <Note tone="warn">{t("environment.failureNote")}</Note>
      </Card>
    </div>
  );
}
