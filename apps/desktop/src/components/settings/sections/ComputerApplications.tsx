import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ChevronLeft, ChevronRight, List, PanelsTopLeft, Plus, Power, RefreshCw, Search, SearchX, X } from "lucide-react";
import type { InstalledAppInfo } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { useI18n } from "../../../lib/i18n";
import { McpBrandIcon } from "../../McpIcon";
import { useSettings } from "../context";
import { SettingsConfirmDialog } from "../SettingsConfirmDialog";
import { Segmented, Switch, TextInput } from "../primitives";
import { appDirectory, PAGE_SIZE, pageOfApps, validateBundleId, type AppRow } from "./computer-app-list";
import { useComputerRead } from "./useComputerRead";

interface Props {
  blocked: boolean;
  saving: boolean;
  error: string | null;
  toolbar: HTMLElement | null;
  save: (ids: string[]) => Promise<boolean>;
}

function useVisibleAppIcons(enabled: boolean, ids: string[]) {
  const [cache, setCache] = useState(new Map<string, string>());
  const key = JSON.stringify(ids);
  useEffect(() => {
    if (!enabled) { setCache(new Map()); return; }
    let stale = false;
    const missing: string[] = JSON.parse(key).filter((id: string) => !cache.has(id));
    if (!missing.length) return;
    const timer = window.setTimeout(() => {
      void daemonRpc.request<{ icons?: Record<string, string> }>("computer.listApps", { iconIds: missing })
        .then(result => {
          if (stale) return;
          setCache(prev => {
            const next = new Map(prev);
            for (const id of missing) {
              const url = result.icons?.[id];
              next.set(id, url && url.length < 33000 && url.startsWith("data:image/png;base64,") ? url : "");
            }
            while (next.size > 80) next.delete(next.keys().next().value!);
            return next;
          });
        }).catch(() => { /* Native icons are optional on older hosts. */ });
    }, 90);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [enabled, key]);
  return cache;
}

function AppIcon({ row, url }: { row: Pick<AppRow, "name" | "bundleId">; url?: string }) {
  if (url) return <img className="cu-app-icon" src={url} alt="" />;
  if (["com.figma.Desktop", "com.google.Chrome"].includes(row.bundleId))
    return <McpBrandIcon name={row.name} size={34} className="cu-app-icon" />;
  return <span className="cu-app-icon cu-letter" aria-hidden data-tint={row.bundleId.length % 5}>
    {Array.from(row.name)[0]?.toUpperCase()}
  </span>;
}

type Adding = { kind: "manual" | "front"; value: string };
export function ComputerApplications({ blocked, saving, error, toolbar, save }: Props) {
  const { lang, t } = useI18n();
  const en = lang === "en";
  const { daemon, connected } = useSettings();
  const { enabled, allowAnyApp, allowedApps } = daemon.settings.computerUse;
  const [saved, setSaved] = useState(false);
  const [query, setQuery] = useState("");
  const [grantsOnly, setGrantsOnly] = useState(false);
  const [page, setPage] = useState(0);
  const [adding, setAdding] = useState<Adding>();
  const [locating, setLocating] = useState(false);
  const [notice, setNotice] = useState("");
  const [problem, setProblem] = useState("");
  const request = useRef(0);
  const inactive = !enabled || allowAnyApp;
  const scan = useComputerRead<{ apps: InstalledAppInfo[]; supportsIcons?: boolean }>(
    "computer.listApps", connected && (!inactive || saved));
  const rows = useMemo(() => appDirectory(scan.data?.apps ?? [], allowedApps), [scan.data, allowedApps]);
  const grants = rows.filter(row => row.granted);
  const view = pageOfApps(rows, inactive ? "" : query, inactive || grantsOnly, page);
  const icons = useVisibleAppIcons(!!scan.data?.supportsIcons, view.items.map(r => r.bundleId));
  useEffect(() => { if (page !== view.page) setPage(view.page); }, [page, view.page]);
  useEffect(() => {
    setAdding(undefined); setSaved(false); setLocating(false); setProblem(""); setNotice(""); setPage(0);
    return () => { request.current++; };
  }, [connected, enabled, allowAnyApp]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 3500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const front = async () => {
    if (blocked || inactive || locating) return;
    const id = ++request.current;
    setLocating(true); setProblem(""); setNotice("");
    try {
      const result = await daemonRpc.request<{ bundleId: string }>("computer.frontApp", {});
      if (id !== request.current) return;
      const value = result.bundleId?.trim();
      if (!value) throw new Error(en ? "Cannot identify the frontmost application." : "无法识别当前应用。");
      if (allowedApps.includes(value)) { setNotice(value + (en ? " already has access." : " 已在授权名单中。")); return; }
      // Show the exact target before writing. The settings window itself may have focus.
      setAdding({ kind: "front", value });
    } catch (e) {
      if (id === request.current) setProblem(e instanceof Error ? e.message : String(e));
    } finally { if (id === request.current) setLocating(false); }
  };
  const grant = async (bundleId: string, next: boolean) => {
    if (blocked || inactive || !bundleId || allowedApps.includes(bundleId) === next) return;
    setProblem(""); setNotice("");
    const updated = next ? [...new Set([...allowedApps, bundleId])] : allowedApps.filter(id => id !== bundleId);
    if (await save(updated) && adding) {
      setAdding(undefined); setPage(0); setQuery(""); setGrantsOnly(true);
      const target = appDirectory(scan.data?.apps ?? [], updated).filter(r => r.granted).findIndex(r => r.bundleId === bundleId);
      setPage(Math.max(0, Math.floor(target / PAGE_SIZE)));
      setNotice((en ? "Access granted to " : "已授权 ") + bundleId);
    }
  };
  const bundle = adding?.value.trim() ?? "";
  const invalid = adding?.kind === "manual" ? validateBundleId(bundle, rows) : allowedApps.includes(bundle) ? "duplicate" : null;
  const manual = adding?.kind === "manual";
  const addLabel = en ? "Add by Bundle ID" : "通过 Bundle ID 添加";
  const frontRow = rows.find(r => r.bundleId === bundle);
  const issue = invalid && ({
    invalid: en ? "Enter a valid identifier such as com.apple.Safari." : "请输入有效的 Bundle ID，例如 com.apple.Safari。",
    duplicate: en ? "This app already has access." : "这个应用已在授权名单中。",
    case: en ? "Match the capitalization of the installed app’s identifier." : "请按已安装应用的 Bundle ID 大小写填写。"
  })[invalid];
  const reset = () => { setPage(0); setGrantsOnly(false); setQuery(""); };

  const actions = inactive ? (saved && <button className="cu-btn" onClick={() => { setSaved(false); setPage(0); }}>
    <ArrowLeft size={15} />{en ? "Back" : "返回"}</button>) : <>
    <button className="cu-icon" disabled={!connected || scan.loading} aria-label={en ? "Refresh apps" : "刷新应用列表"}
      title={en ? "Refresh apps" : "刷新应用列表"} onClick={() => void scan.refresh()}>
      <RefreshCw size={15} className={scan.loading ? "motion-safe:animate-spin" : ""} /></button>
    <button type="button" className="cu-btn" onClick={() => void front()} disabled={blocked || locating}>
      <Plus size={15} />{locating ? t("common.loading") : t("computerUse.addFrontApp")}</button>
  </>;
  const scopeHint = allowAnyApp ? (en ? "Switch back to allowed apps only to apply this list." :
    "单个应用的开关暂不生效。切换回「仅授权应用」后恢复原有名单。") :
    (en ? "Re-enable computer use to apply this list." : "重新开启电脑操控后，授权名单将重新生效。");
  return <>
    {toolbar && createPortal(actions, toolbar)}
    {notice && <p role="status" className="cu-feedback">{notice}</p>}
    {(problem || scan.error) && <p role="alert" className="cu-feedback text-red">{problem || scan.error}</p>}
    {inactive && !saved ? <div className="cu-box cu-saved">
      <span className="cu-symbol">{enabled ? <PanelsTopLeft size={21} /> : <Power size={20} />}</span>
      <div><strong>{enabled ? (en ? "Any foreground app is allowed" : "当前允许操控任意前台应用") :
        (en ? "App list saved" : "名单已保留")}</strong>
        <p>{!enabled && allowAnyApp ? (en ? "The saved scope allows any application when re-enabled." : "重新开启后将沿用「允许任意应用」。") : scopeHint}</p>
        <small>{en ? grants.length + " saved apps" : "已保存 " + grants.length + " 个应用"}</small>
      </div>
      <button className="cu-btn" onClick={() => { setSaved(true); setPage(0); }}>
        <List size={15} />{en ? "View list" : "查看名单"}</button>
    </div> : <>
      {inactive ? <p className="cu-feedback">{!enabled ? (en ? "Computer use is off. Saved apps are read-only." : "电脑操控已关闭，已保存的名单仅供查看。") : scopeHint}</p> :
        <div className="cu-filters">
          <label className="cu-search">
            <Search size={16} aria-hidden />
            <input type="text" value={query} placeholder={en ? "Search app names or Bundle IDs" : "搜索应用名称或 Bundle ID"}
              aria-label={t("computerUse.searchApps")} onChange={e => { setQuery(e.target.value); setPage(0); }} />
            {query && <button aria-label={en ? "Clear search" : "清空搜索"} onClick={() => { setQuery(""); setPage(0); }}><X size={14} /></button>}
          </label>
          <Segmented value={grantsOnly ? "allowed" : "all"} label={t("computerUse.apps")}
            options={[["all", en ? "All apps" : "全部应用"], ["allowed", t("computerUse.granted")]]}
            onChange={v => { setGrantsOnly(v === "allowed"); setPage(0); }} />
        </div>}
      <div className="cu-box cu-table" role="table" aria-label={t("computerUse.apps")} aria-busy={scan.loading}>
        <div role="row" className="cu-head">
          <span role="columnheader">{en ? "Application" : "应用名称"}</span>
          <span role="columnheader">Bundle ID</span>
          <span role="columnheader">{en ? "Status" : "运行状态"}</span>
          <span role="columnheader">{en ? "Access" : "授权"}</span>
        </div>
        {view.items.map(row => <div role="row" key={row.bundleId} className="cu-item">
          <span role="cell" className="cu-app"><AppIcon row={row} url={icons.get(row.bundleId)} />
            <span title={row.name}>{row.name}</span></span>
          <code role="cell" title={row.bundleId}>{row.bundleId}</code>
          <span role="cell" className="cu-state" data-running={row.running}>
            {row.running === undefined ? (en ? "Not detected" : "未检测到") : row.running ? t("computerUse.running") : (en ? "Not running" : "未运行")}
          </span>
          <span role="cell" className="cu-grant">
            <Switch checked={row.granted} label={(en ? "Allow " : "授权 ") + row.name}
              disabled={blocked || inactive || locating} onChange={next => void grant(row.bundleId, next)} />
          </span>
        </div>)}
      </div>
      {!view.items.length && <div className="cu-empty"><SearchX size={23} />
        {scan.loading ? t("common.loading") : query ? t("computerUse.noApps") :
          grantsOnly || inactive ? (en ? "No apps have been granted access." : "尚未授权任何应用") : t("computerUse.noApps")}
        {query && <button className="cu-btn" onClick={reset}>{en ? "Clear filters" : "清空筛选"}</button>}
      </div>}
      <div className="cu-paging">
        {!inactive && <button className="cu-link" onClick={() => { setProblem(""); setAdding({ kind: "manual", value: "" }); }}
          disabled={blocked || locating}><Plus size={14} />{addLabel}</button>}
        {!!view.total && <div><span aria-live="polite">{view.start + 1}–{view.start + view.items.length} / {view.total}</span>
          <button className="cu-btn" aria-label={en ? "Previous page" : "上一页"} disabled={!view.page} onClick={() => setPage(view.page - 1)}><ChevronLeft size={14} /></button>
          <button className="cu-btn" aria-label={en ? "Next page" : "下一页"} disabled={view.page === view.last} onClick={() => setPage(view.page + 1)}><ChevronRight size={14} /></button>
        </div>}
      </div>
    </>}
    <SettingsConfirmDialog open={!!adding && connected && !inactive} title={manual ? addLabel : (en ? "Allow this app?" : "授权当前应用？")}
      description={en ? "Local tasks and chats will be able to control this app under the current approval policy." : "授权后，本机任务和对话可按当前审批策略操控此应用。"}
      confirmLabel={en ? "Add and allow" : "添加并授权"} tone="primary" busy={saving}
      confirmDisabled={blocked || !bundle || !!invalid} onCancel={() => setAdding(undefined)}
      onConfirm={() => { if (!invalid) void grant(bundle, true); }}>
      {manual ? <label className="grid gap-2 text-[13px]">Bundle ID
        <TextInput spellCheck={false} value={adding.value} autoComplete="off" placeholder="com.apple.Safari"
          aria-invalid={!!bundle && !!invalid} onChange={e => setAdding({ kind: "manual", value: e.target.value })} />
      </label> : adding && <div className="cu-target">
        <AppIcon row={frontRow ?? { name: bundle.split(".").at(-1) || bundle, bundleId: bundle }} url={icons.get(bundle)} />
        <span>{frontRow?.name}<code>{bundle}</code></span>
      </div>}
      {((issue && bundle) || error) && <p role="alert" className="mt-2 text-xs text-red">{issue || error}</p>}
    </SettingsConfirmDialog>
  </>;
}
