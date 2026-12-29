import React, { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { useI18n } from "../lib/i18n";
import { daemonRpc } from "../lib/daemon-rpc";
import { isMemoryMethodUnsupported, requestMemorySummaries, type MemorySummaryStatus } from "../lib/memory-review-rpc";
import type { ProjectInfo } from "../lib/workspace-types";
import { Button, Note, Row, Select, Switch } from "./settings/primitives";

/** A project switch never enrolls conversations implicitly. Key the control
 * by project so a late RPC cannot change the next project's toggle or counts. */
export function MemorySummarySettings({ projects, expanded = false }: { projects: readonly ProjectInfo[]; expanded?: boolean }) {
  const { t } = useI18n();
  const [selected, setSelected] = useState("");
  const project = projects.find(item => item.path === selected) ?? projects[0];
  if (!project) return null;
  const controls = <>
    <p className="my-2 leading-relaxed text-fg-muted">{t("memory.summary.privacy")}</p>
    <Select label={t("memory.summary.project")} className="w-full max-w-full" value={project.path}
      onChange={setSelected} options={projects.map(item => [item.path, (item.name || "") + " · " + item.path])} />
    <ProjectSummary key={project.path + ":" + project.createdAt} projectPath={project.path} />
  </>;
  if (expanded) return <section data-memory-summaries className="oc-memory-secondary">{controls}</section>;
  return <details className="mb-3 rounded-xl bg-subtle px-3 py-2 text-xs" data-memory-summaries>
    <summary className="cursor-pointer font-semibold text-fg">{t("memory.summary.title")}</summary>
    {controls}
  </details>;
}

function ProjectSummary({ projectPath }: { projectPath: string }) {
  const { t } = useI18n();
  const [state, setState] = useState<MemorySummaryStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"unsupported" | "failed" | null>(null);
  const version = useRef(0);
  const writing = useRef(false);
  const request = useCallback(async (command: "get" | "run" | boolean) => {
    if (writing.current) return;
    const latest = ++version.current;
    if (command !== "get") { writing.current = true; setBusy(true); }
    try {
      const found = await requestMemorySummaries(projectPath, command);
      if (latest !== version.current) return;
      setState(found);
      setError(null);
    } catch (err) {
      if (latest !== version.current) return;
      setState(null);
      setError(isMemoryMethodUnsupported(err) ? "unsupported" : "failed");
    } finally {
      if (command !== "get") { writing.current = false; setBusy(false); }
    }
  }, [projectPath]);
  useEffect(() => {
    void request("get");
    const off = daemonRpc.onEvent(event => {
      if (event.type === "settings.updated" || event.type === "memory.updated" || event.type === "memory.thread_updated") void request("get");
    });
    return () => { ++version.current; off(); };
  }, [request]);
  if (error === "unsupported") return <Note>{t("memory.summary.unsupported")}</Note>;
  if (error) return <div className="flex flex-wrap items-center gap-2 py-2 text-red" role="alert">
    {t("memory.summary.failed")}
    <Button disabled={busy} onClick={() => void request("get")}>{t("common.refresh")}</Button>
  </div>;
  if (!state) return <Note>{t("common.loading")}</Note>;
  return <>
    <Row label={t("memory.summary.enable")} desc={t(state.memoryEnabled ? "memory.summary.hint" : "memory.thread.disabled")}>
      <Switch checked={state.enabled} disabled={busy || (!state.memoryEnabled && !state.enabled)} onChange={value => void request(value)} />
    </Row>
    {state.enabled && <>
      <p className="m-0 leading-relaxed text-fg-muted">{t("memory.summary.how")}</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <span className="flex-1 tabular-nums text-fg-muted" role="status">
          {t("memory.summary.count", { opted: state.optedIn, idle: state.idle, pending: state.pending })}
          {state.lastScan && <span className="mt-1 block">{t("memory.summary.last", { time: new Date(state.lastScan).toLocaleString() })}</span>}
        </span>
        <Button disabled={busy} onClick={() => void request("get")}><RefreshCw size={13} aria-hidden />{t("common.refresh")}</Button>
        <Button disabled={busy || !state.memoryEnabled || state.optedIn < 1} busy={busy} onClick={() => void request("run")}>
          {t("memory.summary.run")}
        </Button>
      </div>
    </>}
  </>;
}
