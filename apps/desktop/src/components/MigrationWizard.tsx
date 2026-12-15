import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Archive, ArrowLeft, ArrowRight, Check, ChevronRight, Code2, Command, FileText, FolderOpen,
  History, Import, MousePointer2, RefreshCw, Search, ShieldCheck, Terminal, X
} from "lucide-react";
import { useDialogFocus } from "../lib/dialog-focus";
import {
  canMigrateEditors, editorMigrationRpc as rpc,
  type EditorMigrationItem as Item, type EditorMigrationPreview as Preview,
  type EditorMigrationReceipt as Receipt, type EditorMigrationReviewItem as Review,
  type EditorMigrationSource as Source, type EditorMigrationValue
} from "../lib/editor-migration";
import {
  EDITORS, EDITOR_NAMES, buildScanRequests, initialMigrationSelection, initialScanOptions, needsProject,
  toggleMigrationItem, type ScanOptions, type SourceChoice
} from "../lib/editor-migration-model";
import { canPickFolder, pickFolder } from "../lib/folder-picker";
import { useI18n } from "../lib/i18n";
import { finishMigrationOnboarding } from "../lib/migration-onboarding";
import { formatKeys } from "../lib/shortcuts";
import { Button, DangerConfirm, TextInput } from "./settings/primitives";

type Outcome = "dismissed" | "skipped" | "completed";
type CommonProps = {
  connected: boolean;
  onChanged?: () => void;
  onOpenProject?: (path: string) => void;
  onOpenArchive?: () => void;
};
type Entry = "first" | "settings" | "records" | "review";
type ModalProps = CommonProps & { open: boolean; onClose: (outcome: Outcome) => void };
type Screen = "source" | "preview" | "receipt" | "records" | "review";
type Action = "scan" | "apply" | "undo" | "retry" | "read" | "dismiss" | "folder";

function useCopy() {
  const { lang } = useI18n();
  return (zh: string, en: string) => lang === "en" ? en : zh;
}

const rowClass = "flex w-full min-w-0 items-center gap-3 rounded-lg px-2 py-2 text-left text-[13px] hover:bg-hover";
const hintClass = "m-0 text-xs leading-relaxed text-fg-muted [overflow-wrap:anywhere]";
const markClass = "m-0 size-4 shrink-0 cursor-pointer accent-accent disabled:cursor-default";
const iconFor = { vscode: Code2, cursor: MousePointer2, codex: Terminal };

/** Settings is a launcher, not a scanner. Receipts and reviews load only on request. */
export function MigrationPanel(props: CommonProps & { compact?: boolean }) {
  const l = useCopy();
  const [entry, setEntry] = useState<Entry | null>(null);
  return <section aria-label={l("编辑器迁移", "Editor migration")}>
    <p className={hintClass}>{l("从 VS Code、Cursor 或 Codex 迁移偏好和项目。接入本机模型请使用下方独立入口。",
      "Bring preferences and projects from VS Code, Cursor or Codex. Connect local models separately below.")}</p>
    <div className="mt-2 flex flex-wrap gap-2">
      <Button onClick={() => setEntry("settings")}><Import size={14} aria-hidden />{l("从其他编辑器迁移", "Import from other editors")}</Button>
      <Button onClick={() => setEntry("records")}><History size={14} aria-hidden />{l("导入记录", "Import history")}</Button>
      <Button onClick={() => setEntry("review")}><FileText size={14} aria-hidden />{l("待审阅", "Review queue")}</Button>
    </div>
    {entry && createPortal(<Wizard {...props} entry={entry} onClose={() => setEntry(null)} />, document.body)}
  </section>;
}

export function MigrationModal({ open, ...props }: ModalProps) {
  return open ? <Wizard {...props} entry="first" /> : null;
}

function Wizard({ entry, connected, onClose, onChanged, onOpenArchive, onOpenProject }: Omit<ModalProps, "open"> & { entry: Entry }) {
  const l = useCopy();
  const { t } = useI18n();
  const [screen, setScreen] = useState<Screen>(entry === "records" || entry === "review" ? entry : "source");
  const [options, setOptions] = useState(initialScanOptions);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [ids, setIds] = useState(new Set<string>());
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [records, setRecords] = useState<Receipt[] | null>(null);
  const [review, setReview] = useState<Review[] | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState("");
  const [expired, setExpired] = useState(false);
  const [completed, setCompleted] = useState(false);
  const heading = useId();
  const scroll = useRef<HTMLDivElement>(null);
  const live = useRef(true);
  const locked = useRef(false);
  const available = connected && canMigrateEditors;
  const pendingWrite = busy === "apply" || busy === "undo" || busy === "retry" || busy === "dismiss";
  const blocked = !available || !!busy;
  const close = () => { if (!pendingWrite) onClose(completed ? "completed" : "dismissed"); };
  const panel = useDialogFocus({ onClose: close, initialFocus: "[data-migration-heading]" });
  const sources = buildScanRequests(options);

  useLayoutEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
    panel.current?.querySelector<HTMLElement>("[data-migration-heading]")?.focus({ preventScroll: true });
  }, [screen, panel]);

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  useEffect(() => {
    if (!preview) return;
    if (!available) { setExpired(true); return; }
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, preview.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [preview, available]);

  async function run(action: Action, task: () => Promise<void>) {
    if (locked.current || !available) return;
    locked.current = true;
    setBusy(action);
    setError("");
    try { await task(); }
    catch (err) {
      if (!live.current) return;
      if (action === "apply") setExpired(true);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      locked.current = false;
      if (live.current) setBusy(null);
    }
  }
  function loadSaved() {
    void run("read", async () => {
      if (entry === "review") {
        const data = await rpc.review();
        if (live.current) setReview(data);
      } else {
        const data = await rpc.receipts();
        if (live.current) setRecords(data);
      }
    });
  }
  useEffect(() => {
    if (available && (entry === "records" || entry === "review")) loadSaved();
  }, [available, entry]);

  const scan = () => {
    if (!sources.length) return;
    void run("scan", async () => {
      const result = await rpc.preview({ sources });
      if (!live.current) return;
      setPreview(result);
      setExpired(!result.token || result.expiresAt <= Date.now());
      setError("");
      setIds(initialMigrationSelection(result.items));
      setScreen("preview");
      if (scroll.current) scroll.current.scrollTop = 0;
    });
  };
  function showReceipt(result: Receipt) {
    const success = !result.undoneAt && result.added > 0 && !result.failed && !result.devicePending && !result.deviceConflicts?.length;
    if (entry === "first") setCompleted(success);
    else if (success) finishMigrationOnboarding("completed");
    setReceipt(result);
    setScreen("receipt");
    setRecords(list => list && list.map(row => row.batchId === result.batchId ? result : row));
    setPreview(null);
    setIds(new Set());
    onChanged?.();
  }
  const apply = () => {
    if (!preview || !ids.size || expired) return;
    if (preview.expiresAt <= Date.now()) { setExpired(true); return; }
    void run("apply", async () => {
      const result = await rpc.apply({ token: preview.token, ids: [...ids] });
      if (!live.current) return;
      showReceipt(result);
    });
  };
  const back = () => {
    setError("");
    setPreview(null);
    setReceipt(null);
    setIds(new Set());
    setScreen(entry === "records" ? "records" : "source");
  };
  const title = {
    source: l("从其他编辑器迁移", "Import from other editors"),
    preview: l("选择要导入的内容", "Choose what to import"),
    receipt: l("导入结果", "Import result"),
    records: l("导入记录", "Import history"),
    review: l("待审阅的规则与技能", "Rules and skills for review")
  }[screen];
  const conflictCount = preview?.items.filter(i => i.status === "conflict" && ids.has(i.id)).length ?? 0;

  return <div className="oc-dialog-backdrop fixed inset-0 z-[120] flex items-center justify-center p-2 sm:p-4" role="presentation"
    onKeyDown={event => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") event.stopPropagation(); }}>
    <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={heading} data-shortcut-recorder data-editor-migration={screen}
      className="oc-dialog-surface flex max-h-[calc(100dvh-2rem)] w-[638px] max-w-full flex-col overflow-hidden">
      <header className="flex shrink-0 items-center gap-3 px-4 pt-4 pb-2 sm:px-6 sm:pt-5">
        <div className="min-w-0 flex-1">
          {entry === "first" && screen === "source" && <p className="m-0 mb-1 text-xs font-medium text-fg-muted">{l("欢迎使用 Ocira", "Welcome to Ocira")}</p>}
          <h2 id={heading} data-migration-heading tabIndex={-1} className="m-0 text-[20px] font-semibold tracking-tight outline-none">{title}</h2>
        </div>
        <button type="button" onClick={close} disabled={pendingWrite} className="oc-button oc-button--icon self-start"
          aria-label={t("common.close")}><X size={17} aria-hidden /></button>
      </header>
      <div ref={scroll} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-2 sm:px-6" aria-busy={!!busy}>
        {screen === "source" && <Sources options={options} update={setOptions} locked={!!busy} pick={(title, change) =>
          void run("folder", async () => { const path = await pickFolder(title); if (path && live.current) change(path); })} />}
        {screen === "preview" && preview && <PreviewItems key={preview.token} preview={preview} ids={ids} locked={blocked || expired}
          toggle={item => setIds(prev => toggleMigrationItem(preview.items, prev, item))} />}
        {screen === "records" && records && <>
          {!records.length && <p className={hintClass}>{l("这台设备还没有导入记录。", "No imports on this device yet.")}</p>}
          {records.map(row => <button type="button" key={row.batchId} className={rowClass} disabled={!!busy}
            onClick={() => { setReceipt(row); setScreen("receipt"); setError(""); }}>
            <span className="flex min-w-0 flex-1 flex-col gap-1"><span>{new Date(row.createdAt).toLocaleString()}</span>
              <span className={hintClass}><Summary receipt={row} /></span></span>
            <ChevronRight size={14} className="shrink-0" aria-hidden />
          </button>)}
        </>}
        {screen === "receipt" && receipt && <Result key={receipt.batchId + String(receipt.undoneAt)} receipt={receipt} blocked={blocked}
          undo={() => void run("undo", async () => { showReceipt(await rpc.undo({ batchId: receipt.batchId })); setCompleted(false); })}
          retry={() => void run("retry", async () => { showReceipt(await rpc.retryDevice(receipt)); })}
          open={onOpenProject && (path => { close(); onOpenProject(path); })}
          archive={onOpenArchive && (() => { close(); onOpenArchive(); })} />}
        {screen === "review" && review && <ReviewQueue items={review} blocked={blocked}
          remove={id => void run("dismiss", async () => {
            await rpc.dismiss({ id });
            setReview(rows => rows && rows.filter(row => row.id !== id));
          })} />}
      </div>
      <div className="shrink-0 px-4 sm:px-6">
        {!available && <p role="status" className="my-1 text-xs text-amber">{!canMigrateEditors
          ? l("请在 Ocira 桌面端使用本机迁移。", "Open the Ocira desktop app to migrate locally.")
          : l("本机引擎未连接，暂时无法迁移。", "The local engine is offline.")}</p>}
        {error && <p role="alert" className="my-1 max-h-20 overflow-auto text-xs text-red [overflow-wrap:anywhere]">{error}
          {expired && l(" 请先查看导入记录，再重新扫描。", " Check import history before scanning again.")}</p>}
        {busy && <p role="status" className="my-1 text-xs text-fg-muted">{busy === "scan" ? l("正在读取所选来源…", "Reading selected sources…")
          : pendingWrite ? l("正在保存本机更改…", "Saving local changes…") : l("正在读取…", "Loading…")}</p>}
        {screen === "preview" && expired && !error && <p role="status" className="my-1 text-xs text-amber">{l("预览已失效，请重新扫描。", "Preview expired. Scan again.")}</p>}
      </div>
      <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-4 pt-3 pb-4 sm:px-6 sm:pb-5">
        {screen === "source" ? <>
          {entry === "first" ? <button type="button" className="oc-button mr-auto" onClick={() => onClose("skipped")}>
            {l("直接开始", "Start fresh")}</button> : <Button onClick={close}>{t("common.cancel")}</Button>}
          <Button variant="primary" onClick={scan} disabled={blocked || !sources.length} busy={busy === "scan"}>
            {l("扫描所选来源", "Scan selected sources")}<ArrowRight size={14} aria-hidden /></Button>
        </> : screen === "preview" ? <>
          <Button disabled={!!busy} onClick={back}><ArrowLeft size={13} aria-hidden />{l("上一步", "Back")}</Button>
          <span role="status" className="mr-auto text-xs text-amber">{conflictCount > 0
            ? l(`将替换 ${conflictCount} 项`, `Replace ${conflictCount}`) : null}</span>
          {expired || !preview?.items.length ? <Button onClick={scan} disabled={blocked}><RefreshCw size={13} aria-hidden />{l("重新扫描", "Rescan")}</Button>
            : <Button variant="primary" disabled={blocked || !ids.size} busy={busy === "apply"} onClick={apply}>
              {l(`确认导入 ${ids.size} 项`, `Import ${ids.size} selected`)}</Button>}
        </> : <>
          {screen === "receipt" ? <Button disabled={!!busy} onClick={back}><ArrowLeft size={13} aria-hidden />
            {entry === "records" ? l("返回记录", "Back to history") : l("继续迁移", "New import")}</Button>
            : <Button onClick={loadSaved} disabled={blocked}><RefreshCw size={13} aria-hidden />{l("刷新", "Refresh")}</Button>}
          <Button variant="primary" disabled={pendingWrite} onClick={close}>{l("完成", "Done")}</Button>
        </>}
      </footer>
    </div>
  </div>;
}

type SourceProps = {
  options: ScanOptions;
  update: React.Dispatch<React.SetStateAction<ScanOptions>>;
  locked: boolean;
  pick: (title: string, change: (path: string) => void) => void;
};

function Sources({ options, update, locked, pick }: SourceProps) {
  const l = useCopy();
  const selected = EDITORS.filter(source => options.choices[source].enabled);
  function change(source: Source, patch: Partial<SourceChoice>) {
    update(prev => ({ ...prev, choices: { ...prev.choices, [source]: { ...prev.choices[source], ...patch } } }));
  }
  function pathInput(source: Source, field: "root" | "historyProjectPath", label: string, hint: string) {
    const title = `${EDITOR_NAMES[source]} · ${label}`;
    const setPath = (path: string) => change(source, { [field]: path });
    return <div className="grid min-w-0 gap-1">
      <div className="text-xs text-fg-muted">{label}</div>
      <div className="flex min-w-0 items-center gap-1">
        <TextInput aria-label={title} type="text" autoComplete="off" spellCheck={false} disabled={locked} placeholder={hint}
          value={options.choices[source][field]} onChange={event => setPath(event.currentTarget.value)} />
        {canPickFolder && <button type="button" className="oc-button oc-button--icon" disabled={locked} aria-label={l("选择文件夹：", "Choose folder: ") + title}
          onClick={() => pick(title, setPath)}><FolderOpen size={15} aria-hidden /></button>}
      </div>
    </div>;
  }

  return <>
    <p className={hintClass}>{l("可多选。扫描后先预览，确认前不会写入。也可直接开始，稍后从「设置 → 导入」继续。",
      "Select one or more sources and preview before saving. You can always return in Settings → Import.")}</p>
    <div className="mt-4 grid gap-1" role="group" aria-label={l("选择来源", "Choose sources")}>
      {EDITORS.map(source => {
        const Icon = iconFor[source];
        const choice = options.choices[source];
        return <div key={source} className={choice.enabled ? "min-w-0 rounded-xl bg-subtle" : "min-w-0"}>
          <label className="flex min-w-0 cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 hover:bg-hover">
            <Icon size={20} strokeWidth={1.8} aria-hidden className="shrink-0" />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium">{EDITOR_NAMES[source]}</span>
              <span className={hintClass}>{source === "codex" ? l("项目、规则与兼容历史；仅预览模型配置", "Projects, rules and supported history. Model settings are preview-only.")
                : source === "cursor" ? l("偏好、快捷键、项目、规则与兼容历史", "Preferences, shortcuts, projects, rules and supported history")
                : l("偏好、快捷键和本地项目", "Preferences, shortcuts and local projects")}</span>
            </span>
            <input type="checkbox" className={markClass} aria-label={EDITOR_NAMES[source]} disabled={locked} checked={choice.enabled}
              onChange={() => change(source, choice.enabled ? initialScanOptions().choices[source] : { enabled: true })} />
          </label>
          {choice.enabled && <div className="grid min-w-0 gap-2 px-3 pb-3 sm:pl-11">
            {source !== "vscode" && <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-2">
              {(["rules", "history"] as const).map(field => {
                const title = field === "rules" ? l("规则与技能", "Rules and skills") : l("历史对话", "Chat history");
                return <label key={field} className="flex cursor-pointer items-center gap-2 text-xs">
                  <input type="checkbox" className={markClass} aria-label={`${EDITOR_NAMES[source]} · ${title}`}
                    checked={choice[field]} disabled={locked} onChange={() => change(source, {
                      [field]: !choice[field], ...(field === "history" && { historyProjectPath: "" })
                    })} />{title}</label>;
              })}
            </div>}
            {choice.history && pathInput(source, "historyProjectPath", l("为无有效项目的历史指定目录（可选）", "Link unbound history to a folder (optional)"),
              l("填写项目绝对路径，留空则跳过未绑定记录", "Absolute project path, or leave blank to skip"))}
            <details>
              <summary className="cursor-pointer text-xs text-fg-muted [overflow-wrap:anywhere]">{l("自定义来源目录", "Custom source folder")}{choice.root ? ` · ${choice.root}` : ""}</summary>
              <div className="mt-2">{pathInput(source, "root", source === "codex" ? l("选择 .codex 或 CODEX_HOME 目录", "Choose .codex or CODEX_HOME")
                : l("选择应用数据目录、User 或单个配置目录", "Choose app data, User or an individual profile"), l("留空使用默认位置", "Default location"))}</div>
            </details>
          </div>}
        </div>;
      })}
    </div>
    <div className="mt-4 flex flex-wrap gap-x-5 gap-y-2 px-1" role="group" aria-label={l("扫描范围", "Scan scope")}>
      {(["preferences", "projects"] as const).map(key => <label key={key} className="flex cursor-pointer items-center gap-2 text-xs">
        <input type="checkbox" className={markClass} disabled={locked} checked={options[key]}
          onChange={() => update(prev => ({ ...prev, [key]: !prev[key] }))} />
        {key === "preferences" ? l("兼容偏好与快捷键", "Supported preferences and shortcuts") : l("本地项目目录", "Local project folders")}
      </label>)}
    </div>
    <div className="mt-3 flex gap-2 px-1"><ShieldCheck className="mt-0.5 shrink-0 text-green" size={15} aria-hidden />
      <p className={hintClass}>{l("仅在本机处理，不迁移密钥、登录或执行权限。项目只登记路径，不复制文件。",
        "Processed locally. No keys, accounts or permissions are migrated. Projects are linked, not copied.")}
        {selected.some(source => source !== "vscode") && l(" 规则与技能仅待审阅，历史只存为本机只读归档，不会加入记忆。",
          " Rules and skills stay inactive. Chats become read-only local archives, not memories.")}</p></div>
  </>;
}

function displayValue(item: Item, value: EditorMigrationValue | undefined, l: ReturnType<typeof useCopy>) {
  if (value == null || value === "") return l("默认", "Default");
  if (item.kind === "shortcut") return formatKeys(String(value));
  const labels = new Map([["system", l("跟随系统", "System")], ["light", l("浅色", "Light")], ["dark", l("深色", "Dark")],
    ["bottom", l("底部", "Bottom")], ["right", l("右侧", "Right")]]);
  return labels.get(String(value)) ?? String(value);
}

export function PreviewItems({ preview, ids, locked, toggle }: {
  preview: Preview; ids: Set<string>; locked: boolean; toggle: (item: Item) => void;
}) {
  const l = useCopy();
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(60);
  const [picked, setPicked] = useState(false);
  const needle = query.trim().toLowerCase();
  const rows = preview.items.filter(row => (!picked || ids.has(row.id)) &&
    (!needle || [row.title, row.projectPath, row.key, row.profile, row.value, EDITOR_NAMES[row.source]].join(" ").toLowerCase().includes(needle)));
  const groups = [
    { kinds: ["preference", "shortcut"], label: l("编辑器偏好", "Preferences"), Icon: Command },
    { kinds: ["project"], label: l("本地项目", "Projects"), Icon: FolderOpen },
    { kinds: ["history", "rule", "skill"], label: l("AI 规则、技能与历史", "AI rules, skills and history"), Icon: Archive }
  ];
  const reasons = {
    ok: l("可用", "Ready"), empty: l("没有记录", "No records"), missing: l("未找到来源", "Not found"),
    denied: l("没有读取权限", "Permission denied"), unsupported: l("不支持的格式", "Unsupported format"), error: l("读取失败", "Read failed")
  };
  const statuses = {
    new: l("新增", "New"), existing: l("已存在", "Already present"), unsupported: l("不兼容", "Unsupported"), conflict: l("保留当前", "Keep current")
  };
  const labels = new Map([
    ["theme", l("主题", "Theme")], ["codeFontSize", l("代码字号", "Code font size")], ["codeFontFamily", l("代码字体", "Code font")],
    ["terminalPosition", l("终端位置", "Terminal position")], ["model", l("默认模型", "Default model")], ["reasoningEffort", l("推理强度", "Reasoning effort")]
  ]);
  const sorted = groups.flatMap(group => rows.filter(item => group.kinds.includes(item.kind))).slice(0, limit);
  return <>
    <div className="flex flex-wrap gap-x-4 gap-y-1">
      {preview.sources.map(source => <div key={source.source} className={source.status === "ok" ? "text-xs text-fg-muted" : "text-xs text-amber"}>
        {EDITOR_NAMES[source.source]} · {reasons[source.status]}
        {source.warnings.length > 0 && <details className="mt-1 text-xs text-amber [overflow-wrap:anywhere]">
          <summary className="cursor-pointer">{l("查看提示", "Show notes")} ({source.warnings.length})</summary>
          {source.warnings.map((text, i) => <p key={i} className="my-1">{text}</p>)}
        </details>}
      </div>)}
    </div>
    {!preview.items.length ? <p className="my-5 text-sm text-fg-muted">{l("暂无可导入内容，请检查来源目录和扫描范围。", "Nothing to import. Check the source folders and scan scope.")}</p>
      : <>
        <p className="mt-3 mb-2 text-xs leading-relaxed text-fg-muted">{l("默认保留 Ocira 已有设置。勾选冲突项会改用所选值；同一设置只能选一个来源。",
          "Your existing settings are kept by default. Select a conflict to replace it. Choose one source per setting.")}</p>
        <div className="flex flex-wrap items-center gap-2">
          <label className="oc-field flex min-w-0 flex-1 basis-36 items-center gap-2 px-2 py-1.5">
            <Search size={13} aria-hidden className="shrink-0 text-fg-muted" />
            <input type="search" aria-label={l("搜索预览", "Search preview")} placeholder={l("搜索名称、目录或来源", "Search name, folder or source")}
              className="oc-field-inner min-w-0 flex-1 text-xs" value={query} onChange={event => { setQuery(event.currentTarget.value); setLimit(60); }} />
          </label>
          <button type="button" className="oc-button oc-button--compact" aria-pressed={picked}
            onClick={() => setPicked(!picked)}>{l("只看已选", "Selected only")} ({ids.size})</button>
        </div>
        {!rows.length && <p className={hintClass}>{l("没有匹配项。", "No matches.")}</p>}
        {groups.map(({ kinds, label, Icon }) => {
          const items = sorted.filter(item => kinds.includes(item.kind));
          return items.length > 0 && <section key={label} className="mt-4 min-w-0">
            <h3 className="m-0 mb-1 flex items-center gap-2 px-2 text-xs font-semibold"><Icon size={13} aria-hidden />{label}</h3>
            {kinds.includes("history") && <p className={hintClass + " px-2"}>{l("规则与技能不会启用；历史只进项目聊天归档，不同步、不参与对话。",
              "Rules and skills stay inactive. History is archived locally, never synced or used for chat.")}</p>}
            {items.map(item => {
              const checked = ids.has(item.id);
              const requiresProject = needsProject(item, preview.items, ids);
              const disabled = locked || requiresProject || item.status === "existing" || item.status === "unsupported";
              const labelKey = item.key?.startsWith("shortcut:") ? `shortcuts.${item.key.slice(9)}` : "";
              const name = (labelKey && t(labelKey) !== labelKey ? t(labelKey) : item.kind === "preference" && labels.get(item.key || "")) || item.title;
              const note = item.kind === "history" ? l("只读归档", "Read-only") : item.kind === "rule" || item.kind === "skill" ? l("待审阅", "For review") : "";
              return <label key={item.id} className={rowClass + (disabled ? " cursor-default" : " cursor-pointer")}>
                <input type="checkbox" className={markClass} checked={checked} disabled={disabled}
                  onChange={() => toggle(item)} />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <span className="block font-medium">{name}</span>
                  <span className="block text-[11px] leading-relaxed text-fg-muted">{[EDITOR_NAMES[item.source], item.profile, note, item.projectPath].filter(Boolean).join(" · ")}</span>
                  {item.value !== undefined && (item.kind === "shortcut" || item.kind === "preference") &&
                    <span className="block text-xs leading-relaxed text-fg-muted">{displayValue(item, item.current, l)} → <strong className="font-medium text-fg">{displayValue(item, item.value, l)}</strong></span>}
                  {requiresProject ? <span className="block text-xs text-amber">{l("请先勾选对应项目", "Select the matching project first")}</span>
                    : item.reason && <span className="block text-[11px] text-fg-muted">{item.reason}</span>}
                </span>
                <span className={item.status === "conflict" ? "text-[11px] text-amber" : "text-[11px] text-fg-muted"}>
                  {checked && item.status === "conflict" ? l("将替换", "Replace") : statuses[item.status]}</span>
              </label>;
            })}
          </section>;
        })}
        {rows.length > limit && <Button onClick={() => setLimit(previous => previous + 60)}>{l("显示更多", "Show more")} ({rows.length - limit})</Button>}
      </>}
  </>;
}

function Summary({ receipt: row }: { receipt: Receipt }) {
  const l = useCopy();
  return <>{row.devicePending ? l("设备偏好待确认", "Device settings pending")
    : row.undoneAt ? l(`已撤销 ${row.undone} 项`, `Reverted ${row.undone}`) : l(`新增 ${row.added} 项`, `Added ${row.added}`)}
    {l(` · 跳过 ${row.skipped} 项 · 失败 ${row.failed} 项`, ` · Skipped ${row.skipped} · Failed ${row.failed}`)}</>;
}

function Result({ receipt, blocked, undo, retry, open, archive }: {
  receipt: Receipt; blocked: boolean; undo: () => void; retry: () => void;
  open?: (path: string) => void; archive?: () => void;
}) {
  const l = useCopy();
  const statuses = { added: l("新增", "Added"), skipped: l("跳过", "Skipped"), failed: l("失败", "Failed"), undone: l("已撤销", "Reverted") };
  return <>
    <p role="status" className="m-0 mb-2 flex items-center gap-2 text-sm">
      {!receipt.failed && !receipt.devicePending && !receipt.deviceConflicts?.length && <Check size={16} className="shrink-0 text-green" aria-hidden />}
      <Summary receipt={receipt} />
    </p>
    {receipt.devicePending && <div className="mb-3 flex flex-wrap items-center gap-2">
      <p className={hintClass}>{l("本机偏好的保存结果还未确认。请检查后重试。", "Some device settings are unconfirmed. Review before retrying.")}</p>
      <Button disabled={blocked} onClick={retry}>{l("重试确认", "Retry confirmation")}</Button>
    </div>}
    {!!receipt.deviceConflicts?.length && <p role="alert" className="my-2 text-xs text-amber [overflow-wrap:anywhere]">
      {l("设置已更改或无法保存，未覆盖：", "Changed or unavailable settings were not overwritten: ")}{receipt.deviceConflicts.join(", ")}</p>}
    {!!receipt.details.length && <ul className="my-3 grid list-none gap-1 p-0">
      {receipt.details.map((detail, index) => <li key={index} className="flex items-start justify-between gap-4 py-1 text-xs">
        <div className="min-w-0 [overflow-wrap:anywhere]">{detail.title}
          {detail.reason && <p className={hintClass}>{detail.reason}</p>}</div>
        <span className={detail.status === "failed" ? "shrink-0 text-red" : "shrink-0 text-fg-muted"}>{statuses[detail.status]}</span>
      </li>)}
    </ul>}
    {!receipt.undoneAt && <>
      <p className={hintClass}>{l("在「设置 → 导入」查看记录和待审阅的规则。导入的历史仅在「项目聊天归档」中可见。",
        "Find records and inactive rules under Settings → Import. Imported history appears only in Project chat archive.")}</p>
      {open && receipt.projects.map(path => <button key={path} type="button" disabled={blocked} onClick={() => open(path)}
        className={rowClass} title={path}><FolderOpen size={14} className="shrink-0" aria-hidden />
        <span className="min-w-0 truncate">{l("打开项目：", "Open project: ")}{path}</span><ChevronRight size={13} className="shrink-0" aria-hidden /></button>)}
      {archive && <button type="button" className="oc-button mt-1" onClick={archive} disabled={blocked}><Archive size={13} aria-hidden />
        {l("查看项目聊天归档", "View project archive")}</button>}
      {!receipt.devicePending && receipt.added > 0 && <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <p className={hintClass + " min-w-0 flex-1 basis-56"}>{l("撤销只移除本次未被修改的内容，不删除项目文件。",
          "Undo affects only unchanged items from this batch. Your project files are never deleted.")}</p>
        <DangerConfirm disabled={blocked} label={l("撤销本次导入", "Undo import")} confirmLabel={l("确认撤销", "Confirm undo")} onConfirm={undo} />
      </div>}
    </>}
  </>;
}

function ReviewQueue({ items, blocked, remove }: { items: Review[]; blocked: boolean; remove: (id: string) => void }) {
  const l = useCopy();
  return <>
    <p className={hintClass}>{l("这里仅保存未启用的纯文本副本。不会载入对话、执行指令或更改权限。移除副本不影响源文件。",
      "Inactive text copies only. These never enter chats, run instructions or change permissions. Removing a copy keeps the original.")}</p>
    {!items.length && <p className="my-3 text-sm text-fg-muted">{l("暂无待审阅内容。", "Nothing to review.")}</p>}
    {items.map(item => <details key={item.id} className="mt-3 min-w-0">
      <summary className="cursor-pointer rounded-lg py-2 text-[13px] font-medium [overflow-wrap:anywhere] hover:bg-hover">
        {EDITOR_NAMES[item.source]} · {item.kind === "rule" ? l("规则", "Rule") : l("技能", "Skill")} · {item.title}
      </summary>
      {item.projectPath && <p className={hintClass}>{item.projectPath}</p>}
      <pre className="max-h-80 select-text overflow-auto whitespace-pre-wrap rounded-lg bg-subtle p-3 font-code text-xs leading-relaxed [overflow-wrap:anywhere]">{item.text}</pre>
      <DangerConfirm disabled={blocked} label={l("移除副本", "Remove copy")} confirmLabel={l("确认移除", "Confirm removal")} onConfirm={() => remove(item.id)} />
    </details>)}
  </>;
}
