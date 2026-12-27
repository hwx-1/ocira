import React, { useEffect, useRef, useState } from "react";
import { Check, Loader2, Plus, RefreshCw, RotateCw, Workflow } from "lucide-react";
import type { CollabApi } from "../hooks/useCollab";
import { baseName, relativeTime, type ProjectInfo, type RunTaskInfo, type RunTaskStatus } from "../lib/workspace-types";

const STATUS_LABEL: Record<RunTaskStatus, string> = {
  pending: "等待依赖",
  ready: "可派发",
  dispatched: "已派发",
  completed: "已完成",
  failed: "失败",
  blocked: "已阻塞"
};

const STATUS_CHIP: Record<RunTaskStatus, string> = {
  pending: "bg-active text-fg-muted",
  ready: "bg-active text-fg",
  dispatched: "bg-green-bg text-green",
  completed: "bg-green-bg text-green",
  failed: "bg-red-bg text-red",
  blocked: "bg-amber-bg text-amber"
};

const RUN_LABEL = { active: "进行中", completed: "已完成", failed: "需处理", cancelled: "已取消" };

const INPUT =
  "oc-field w-full rounded-lg px-2 py-1.5 text-xs text-fg";
const CHIP = "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap";
const PRIMARY_BTN =
  "flex items-center justify-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-[12.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50";
const SECONDARY_BTN =
  "oc-button oc-button--compact oc-button--subtle px-3 py-1.5";

const MODES = { ordinary: "普通任务", interface: "接口约定", candidate: "隔离候选", integration: "组合验收" };
type Mode = keyof typeof MODES;
const lines = (text: string) => [...new Set(text.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];

export function runContractDraft(mode: Mode, paths: string, commands: string, deps: RunTaskInfo[]) {
  const checks = lines(commands);
  const writePaths = lines(paths);
  if (mode === "ordinary") return {};
  if (mode === "interface") return { contract: { kind: mode } as const };
  if (mode === "candidate") {
    if (deps.length !== 1 || deps[0].contract?.kind !== "interface") return { reason: "请选择一份已确认的接口约定" };
    if (!writePaths.length || !checks.length) return { reason: "请填入可写路径和至少一条检查命令" };
    if (writePaths.length > 16 || checks.length > 8) return { reason: "最多 16 个目标、8 项检查" };
    return { contract: { kind: mode, writePaths, checks } };
  }
  if (deps.length < 2 || deps.length > 8 || deps.some(t => t.contract?.kind !== "candidate")) {
    return { reason: "请选择 2 到 8 个同一接口下的候选" };
  }
  if (new Set(deps.map(t => t.deps[0])).size !== 1) return { reason: "候选需要使用同一份接口约定" };
  const inherited = [...new Set(deps.flatMap(t => t.contract?.kind === "candidate" ? t.contract.checks : []))];
  return { contract: { kind: mode, checks }, inherited };
}

export function RunReceipt({ task }: { task: RunTaskInfo }) {
  const { contract, evidence } = task;
  if (!contract || contract.kind === "interface") return null;
  return <details className="mt-1 text-[11px] text-fg-muted">
    <summary className="cursor-pointer">
      {contract.kind === "candidate" ? "交付范围" : "验收清单"} · {evidence?.passedChecks ?? 0}/{contract.checks.length} 项通过
      {evidence?.commitSha && <code title={evidence.commitSha}> · {evidence.commitSha.slice(0, 10)}</code>}
      {evidence?.delivery === "applied" ? " · 已应用" :
        evidence?.delivery === "task_branch" && (contract.kind === "integration" ? " · 待审阅，尚未应用" : " · 仅在任务分支")}
    </summary>
    {contract.kind === "candidate" && <p className="m-0 mt-1 break-words">只写入：{contract.writePaths.join("、")}</p>}
    {evidence && <>
      <div title={evidence.baseRef}>原始提交：{evidence.baseRef.slice(0, 10)}</div>
      <div>直接输入：{evidence.inputs.map(i => <code key={i.id} className="mr-2" title={i.version}>{i.id} · {i.version.slice(0, 10)}</code>)}</div>
    </>}
    <pre className="m-0 mt-1 whitespace-pre-wrap break-words font-code">{contract.checks.join("\n")}</pre>
  </details>;
}

interface RunsPanelProps {
  collab: CollabApi;
  projects: ProjectInfo[];
}

/** 跨任务 Run / Task DAG 面板：建 Run、加任务（可声明依赖）、看状态与重试链、人工结算 */
export function RunsPanel({ collab, projects }: RunsPanelProps) {
  const [objective, setObjective] = useState("");
  const [projectPath, setProjectPath] = useState(projects[0]?.path ?? "");
  const [spec, setSpec] = useState("");
  const [mode, setMode] = useState<Mode>("ordinary");
  const [paths, setPaths] = useState("");
  const [commands, setCommands] = useState("");
  const [deps, setDeps] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ id: string; action: "complete" | "retry" }>();
  const busyRef = useRef(false);

  const run = collab.runDetail?.run ?? null;
  const tasks = collab.runDetail?.tasks ?? [];
  const choices = tasks.filter(t => mode === "ordinary" ||
    (mode === "candidate" && t.contract?.kind === "interface" && t.status === "completed") ||
    (mode === "integration" && t.contract?.kind === "candidate"));
  const draft = runContractDraft(mode, paths, commands, choices.filter(t => deps.includes(t.id)));
  const doneCount = tasks.filter((task) => task.status === "completed").length;
  const reviewCount = tasks.filter((task) => task.status === "failed" || task.status === "blocked").length;
  useEffect(() => {
    setDeps([]);
    setConfirm(undefined);
    setMode("ordinary");
    setCommands("");
    setPaths("");
    setSpec("");
  }, [run?.id]);

  const withBusy = async (key: string, fn: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(key);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  return (
    <div className="gc-runs flex min-h-0 min-w-0 flex-1">
      <div className="flex w-[260px] shrink-0 flex-col border-r border-line bg-sidebar">
        <div className="flex flex-col gap-1.5 px-2.5 pt-2.5 pb-2">
          <input
            className={INPUT}
            placeholder="Run 目标，如：把登录页拆成两步"
            value={objective}
            onChange={(e) => setObjective(e.target.value)}
          />
          <select className={INPUT} value={projectPath} onChange={(e) => setProjectPath(e.target.value)}>
            {projects.length === 0 && <option value="">先添加项目</option>}
            {projects.map((p) => (
              <option key={p.path} value={p.path}>
                {baseName(p.path)}
              </option>
            ))}
          </select>
          <button
            type="button"
            className={PRIMARY_BTN}
            disabled={!objective.trim() || !projectPath || busy !== null}
            onClick={() =>
              void withBusy("create", async () => {
                const created = await collab.createRun({ objective: objective.trim(), projectPath });
                setObjective("");
                await collab.openRun(created.id);
              })
            }
          >
            {busy === "create" ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />} 新建 Run
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2.5">
          {collab.runs.length === 0 && (
            <div className="px-2 py-1.5 text-xs leading-[1.7] text-fg-faint">
              还没有 Run。可以把同一目标拆成多个任务，按依赖顺序自动派发。
            </div>
          )}
          {collab.runs.map((r) => (
            <button
              type="button"
              key={r.id}
              aria-current={r.id === collab.openRunId}
              className={`flex w-full flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left text-[12.5px] ${
                r.id === collab.openRunId ? "bg-hover text-fg" : "text-fg-muted hover:bg-hover"
              }`}
              onClick={() => void collab.openRun(r.id)}
            >
              <span className="flex items-center gap-1.5">
                <Workflow size={13} className="shrink-0 text-fg-faint" />
                <span className="min-w-0 flex-1 truncate font-medium" title={r.objective}>
                  {r.objective}
                </span>
              </span>
              <span className="flex items-center gap-1.5 text-[11px] text-fg-faint">
                <span className={CHIP + " bg-active"}>{RUN_LABEL[r.status] ?? r.status}</span>
                <span>{r.taskCount} 个任务</span>
                <span className="ml-auto">{relativeTime(r.updatedAt)}</span>
              </span>
            </button>
          ))}
        </div>
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        {error && (
          <div className="mx-4 mt-3 rounded-[10px] border border-red/30 bg-red-bg px-3 py-2 text-[12.5px] text-red">{error}</div>
        )}
        {run ? (
          <>
            <div className="flex flex-wrap items-center gap-2 border-b border-line pl-4 pr-12 py-2.5">
              <Workflow size={15} className="shrink-0 text-fg-muted" />
              <span className="min-w-0 truncate text-[13.5px] font-semibold text-fg" title={run.objective}>
                {run.objective}
              </span>
              <span className={`${CHIP} bg-active text-fg-muted`}>{RUN_LABEL[run.status] ?? run.status}</span>
              <span className="shrink-0 text-[11px] text-fg-muted">已完成 {doneCount}/{tasks.length}{reviewCount ? ` · ${reviewCount} 项需处理` : ""}</span>
              {run.projectPath && <span className={`${CHIP} bg-active text-fg-muted`}>{baseName(run.projectPath)}</span>}
              <div className="flex-1" />
              <button type="button" className={SECONDARY_BTN} onClick={() => void collab.openRun(run.id)}>
                <RefreshCw size={12} /> 刷新
              </button>
            </div>

            <div className="flex max-h-[52%] shrink-0 flex-col gap-1.5 overflow-auto bg-subtle px-4 py-2.5">
              <div role="group" aria-label="交付方式" className="flex flex-wrap items-center gap-1">
                {(Object.keys(MODES) as Mode[]).map(kind =>
                  <button type="button" key={kind} aria-pressed={mode === kind} disabled={busy !== null}
                    className={CHIP + (mode === kind ? " bg-active text-fg" : " text-fg-muted hover:bg-hover")}
                    onClick={() => { setMode(kind); setDeps([]); setPaths(""); setCommands(""); setError(null); }}>
                    {MODES[kind]}
                  </button>)}
              </div>
              <textarea
                rows={2}
                className="oc-field w-full resize-none rounded-lg px-2 py-1.5 text-xs leading-[1.6] text-fg"
                aria-label={mode === "interface" ? "负责人确认的接口约定" : "新任务指令"}
                placeholder={mode === "interface" ? "填写接口、字段、空值与失败示例。确认后作为固定版本，不启动执行者。" :
                  mode === "integration" ? "填写组合验收标准，例：验证正常、空值和失败输入" : "新任务指令（可勾选依赖；无依赖立即派发）"}
                value={spec}
                onChange={(e) => setSpec(e.target.value)}
              />
              {mode === "candidate" && <textarea rows={2} aria-label="可写范围" className={INPUT} value={paths}
                onChange={e => setPaths(e.target.value)} placeholder="主项目相对文件或目录，每行一项，例如 src/export" />}
              {(mode === "candidate" || mode === "integration") && <textarea rows={2} aria-label="验收命令" className={INPUT}
                value={commands} onChange={e => setCommands(e.target.value)}
                placeholder={mode === "candidate" ? "检查命令，每行一条，例如 npm test" : "额外检查（可选），将自动重跑所有上游检查"} />}
              {mode === "integration" && <div className="text-[11px] text-fg-muted">
                只在临时工作树组合并复验。通过后需另行审阅和应用。
                {draft.inherited?.length ? <div className="break-words">自动复验：{draft.inherited.join("、")}</div> : null}
              </div>}
              {draft.reason && <span className="text-[11px] text-fg-muted" role="status">{draft.reason}</span>}
              <div className="flex flex-wrap items-center gap-1.5">
                {choices.map((t) => (
                  <label key={t.id} className="flex items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-[11px] text-fg-muted">
                    <input
                      type={mode === "candidate" ? "radio" : "checkbox"}
                      name="run-dependencies"
                      checked={deps.includes(t.id)}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setDeps(prev => mode === "candidate" ? [t.id] : checked ? [...prev, t.id] : prev.filter(id => id !== t.id));
                      }}
                    />
                    <span title={t.spec} className="max-w-[180px] truncate">{mode !== "ordinary" && t.id + " · "}{t.spec}</span>
                  </label>
                ))}
                <div className="flex-1" />
                <button
                  type="button"
                  className={PRIMARY_BTN}
                  disabled={run.status === "cancelled" || !spec.trim() || !!draft.reason || busy !== null}
                  onClick={() =>
                    void withBusy("task", async () => {
                      await collab.createRunTask({ runId: run.id, spec: spec.trim(), deps, contract: draft.contract });
                      setPaths("");
                      setCommands("");
                      setSpec("");
                      setDeps([]);
                    })
                  }
                >
                  {busy === "task" ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />} {mode === "interface" ? "确认接口版本" : mode === "integration" ? "创建组合验收" : "添加任务"}
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
              {tasks.length === 0 && <div className="py-6 text-center text-xs text-fg-faint">这个 Run 还没有任务</div>}
              <div className="flex flex-col gap-2">
                {tasks.map((t) => (
                  <div key={t.id} className="py-2.5">
                    <div className="flex items-center gap-1.5 text-[11px] text-fg-faint">
                      <span>{t.id}</span>
                      {t.contract && <span>{MODES[t.contract.kind]}</span>}
                      <span className={`${CHIP} ${STATUS_CHIP[t.status]}`}>{STATUS_LABEL[t.status]}</span>
                      {t.attempts > 0 && <span className={CHIP + " bg-active"}>失败 {t.attempts} 次</span>}
                      {t.workerId && (
                        <button
                          type="button"
                          className="underline hover:text-fg"
                          onClick={() => void collab.openWorker(t.workerId!)}
                        >
                          {t.contract ? "审阅工作树" : t.workerId}
                        </button>
                      )}
                      <span className="ml-auto">{relativeTime(t.updatedAt)}</span>
                    </div>
                    <div className="mt-1 text-xs leading-[1.6] break-words whitespace-pre-wrap text-fg">{t.spec}</div>
                    {t.deps.length > 0 && <div className="mt-1 text-[11px] text-fg-faint">依赖：{t.deps.join("、")}</div>}
                    <RunReceipt task={t} />
                    {t.note && <div className="mt-1 text-[11px] text-amber">备注：{t.note}</div>}
                    {t.result && <details className="mt-1 text-[11px] text-fg-muted">
                      <summary className="cursor-pointer">查看交接结果</summary>
                      <p className="m-0 mt-1 whitespace-pre-wrap break-words">{t.result}</p>
                    </details>}
                    {run.status !== "cancelled" && (t.status === "failed" || t.status === "blocked") && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        {confirm?.id === t.id ? <>
                          <span className="text-[11px] text-fg-muted" role="status">
                            {confirm.action === "retry" ? "先核对上次的改动和副作用，确认后再重试。" : "确认已核对产出？下游可能立即开始。"}
                          </span>
                          <button type="button" className={SECONDARY_BTN} disabled={busy !== null} onClick={() =>
                            void withBusy(`run:${t.id}`, async () => {
                              const retry = confirm.action === "retry";
                              await collab.updateRunTask({ id: t.id, status: retry ? "pending" : "completed",
                                note: retry ? "人工确认后重新排队" : "人工核对后标记完成" });
                              setConfirm(undefined);
                            })}>{confirm.action === "retry" ? "确认重试" : "确认完成"}</button>
                          <button type="button" className={SECONDARY_BTN} onClick={() => setConfirm(undefined)}>取消</button>
                        </> : <>
                          {t.status === "failed" && <button type="button" className={SECONDARY_BTN} disabled={busy !== null}
                            onClick={() => setConfirm({ id: t.id, action: "retry" })}>
                            <RotateCw size={12} /> 重试
                          </button>}
                          {!t.contract && <button type="button" className={SECONDARY_BTN} disabled={busy !== null}
                            onClick={() => setConfirm({ id: t.id, action: "complete" })}>
                            <Check size={12} /> 人工确认完成
                          </button>}
                        </>}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </>
        ) : (
          <div className="m-auto flex flex-col items-center gap-2 text-center text-fg-faint">
            <Workflow size={28} />
            <h3 className="m-0 text-[19px] font-semibold text-fg">跨任务 Run / Task DAG</h3>
            <p className="m-0 max-w-[420px] text-[12.5px] leading-[1.7]">
              新建 Run 后添加任务并勾选依赖。上游完成才会派发下游；失败会保留现场，等待你核对后重试。
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
