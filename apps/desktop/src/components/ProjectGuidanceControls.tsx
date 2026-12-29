import React, { useCallback, useEffect, useRef, useState } from "react";
import { ProjectGuidanceStatusSchema, type ProjectGuidanceStatus, type ProjectInfo } from "@myagent/protocol-sdk";
import { useI18n } from "../lib/i18n";
import { daemonRpc } from "../lib/daemon-rpc";
import { isMemoryMethodUnsupported } from "../lib/memory-review-rpc";
import { Button, Note, Select } from "./settings/primitives";

type Props = { projects: readonly ProjectInfo[]; connected: boolean; expanded?: boolean };

/** No background scan of all registered folders. Read just the one the
 * owner is inspecting, on demand. Remount on selection/registration change. */
export function ProjectGuidanceControls({ projects, connected, expanded = false }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const project = projects.find(p => p.path === selected) ?? projects[0];
  if (!connected) return null;
  const controls = project ? (
        <div className="mt-2 flex min-w-0 flex-col gap-2">
          <Select value={project.path} options={projects.map(p => [p.path, p.name])} className="max-w-full"
            label={t("guidance.project")} onChange={setSelected} />
          <bdi className="break-all text-fg-muted">{project.path}</bdi>
          <Note>{t("guidance.hint")}</Note>
          <GuidanceSetting key={JSON.stringify([project.path, project.createdAt])} projectPath={project.path} />
        </div>
      ) : <Note>{t("guidance.empty")}</Note>;
  if (expanded) return <section data-project-guidance className="oc-memory-secondary">{controls}</section>;
  return (
    <details data-project-guidance className="min-w-0 rounded-xl bg-subtle px-3 py-2 text-xs"
      onToggle={e => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer font-medium text-fg">{t("guidance.title")}</summary>
      {open && controls}
    </details>
  );
}

function GuidanceSetting({ projectPath }: { projectPath: string }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<ProjectGuidanceStatus>();
  const [error, setError] = useState<"error" | "unsupported">();
  const [busy, setBusy] = useState(true);
  const generation = useRef(0);
  const request = useCallback(async (prior?: ProjectGuidanceStatus) => {
    const version = ++generation.current;
    setBusy(true);
    setError(undefined);
    try {
      const result = ProjectGuidanceStatusSchema.parse(await daemonRpc.request(
        prior ? "project.guidance.update" : "project.guidance.get",
        prior ? { projectPath, revision: prior.revision, enabled: !prior.enabled, confirmed: !prior.enabled } : { projectPath }
      ));
      if (result.projectPath !== projectPath || result.enabled === prior?.enabled) throw new Error("Invalid project guidance response");
      if (generation.current === version) setStatus(result);
    } catch (e) {
      if (generation.current !== version) return;
      setStatus(undefined);
      setError(isMemoryMethodUnsupported(e) ? "unsupported" : "error");
    } finally {
      if (generation.current === version) setBusy(false);
    }
  }, [projectPath]);
  useEffect(() => {
    void request();
    return () => { generation.current++; };
  }, [request]);
  return <>
    {error && <span role="alert" className="text-red">{t("guidance." + error)}</span>}
    {status && <div aria-live="polite" className="flex min-w-0 flex-col gap-1.5">
      <span>{t(status.enabled ? "guidance.on" : "guidance.off")}</span>
      {status.enabled && <>
        {status.root !== projectPath && <bdi className="break-all">{t("guidance.inherit", { path: status.root ?? "" })}</bdi>}
        <Note>{t("guidance.order")}</Note>
        {status.issue ? <span role="alert" className="text-red">{t("guidance." + status.issue)}</span> :
          status.files.length ? <ul className="m-0 list-none p-0 font-mono text-[11px]">
            {status.files.map(file => <li key={file.path} className="flex min-w-0 justify-between gap-2">
              <bdi className="break-all">{file.path}</bdi><span className="shrink-0 text-fg-muted">{file.bytes} B</span>
            </li>)}
          </ul> : <Note>{t("guidance.none")}</Note>}
      </>}
    </div>}
    <div className="flex flex-wrap gap-1.5">
      {status && <Button disabled={busy} variant={status.enabled ? "outline" : "primary"} onClick={() => void request(status)}>
        {t(status.enabled ? "guidance.disable" : "guidance.enable")}
      </Button>}
      <Button disabled={busy} onClick={() => void request()}>{t(busy ? "common.loading" : "common.refresh")}</Button>
    </div>
  </>;
}
