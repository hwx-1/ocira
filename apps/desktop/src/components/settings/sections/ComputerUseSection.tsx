import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Tabs } from "radix-ui";
import { Accessibility, Camera, CircleAlert, CircleCheck, ExternalLink, Info, RefreshCw, ScreenShare,
  ShieldAlert, ShieldCheck, ShieldOff, SlidersHorizontal, Square, X } from "lucide-react";
import type { RemoteComputerSessionInfo, RemoteScreenshotResult } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { openExternal } from "../../../lib/cloud-client";
import { useI18n } from "../../../lib/i18n";
import { activePermissionPreset, approvalLabelKey } from "../../../lib/permission-presets";
import { useSettings } from "../context";
import { SettingsConfirmDialog } from "../SettingsConfirmDialog";
import { Button, Card, Note, Row, SectionDescription, Segmented, Select, Switch } from "../primitives";
import { useRuntimeSettingsWrite } from "./runtime-settings";
import { ComputerApplications } from "./ComputerApplications";
import { useComputerRead } from "./useComputerRead";
import "../../../styles/permission-settings.css";
import "../../../styles/computer-use.css";

const IS_MAC = typeof navigator !== "undefined" && /Macintosh|Mac OS X/.test(navigator.userAgent) && !/iPhone|iPad/.test(navigator.userAgent);
interface Permissions {
  supported: boolean;
  accessibility: { ok: boolean; reason?: string };
  screenRecording: { ok: boolean; reason?: string };
}
const PRIVACY_PANES = {
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screenRecording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
};

export function ComputerUseSection() {
  const { t, lang } = useI18n();
  const en = lang === "en";
  const { daemon, connected, headingActions, tabRequest, onNavigate } = useSettings();
  const { computerUse, sandbox, approval } = daemon.settings;
  const { enabled, allowAnyApp, allowedApps, screenshotMaxEdge } = computerUse;
  const [armed, setArmed] = useState<"enable" | "any">();
  const [tab, setTab] = useState(tabRequest?.value === "system" ? "system" : "apps");
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const [message, setMessage] = useState("");
  const [shot, setShot] = useState<RemoteScreenshotResult>();
  const [takingShot, setTakingShot] = useState(false);
  const [stopping, setStopping] = useState(false);
  const shotId = useRef(0);
  const write = useRuntimeSettingsWrite(IS_MAC && connected && daemon.ready !== false && !daemon.loading && !daemon.saving);
  const permissions = useComputerRead<Permissions>("computer.permissions", IS_MAC && connected);
  const session = useComputerRead<RemoteComputerSessionInfo>("computer.sessionStatus", IS_MAC && connected);
  const sessionInfo = session.data;
  const update = (patch: Partial<typeof computerUse>) => write.run(() => daemon.update({ computerUse: patch }));
  useEffect(() => {
    if (tabRequest) setTab(tabRequest.value === "system" ? "system" : "apps");
  }, [tabRequest]);
  useEffect(() => { setArmed(undefined); }, [connected, enabled, allowAnyApp, sandbox.mode, approval.policy]);
  useEffect(() => {
    setMessage(""); setShot(undefined); setTakingShot(false);
    return () => { shotId.current++; };
  }, [connected, tab]);
  useEffect(() => {
    if (!IS_MAC || !connected) return;
    return daemonRpc.onEvent(event => {
      if (typeof event.type === "string" && event.type.startsWith("computer.session_")) void session.refresh();
    });
  }, [connected, session.refresh]);
  useEffect(() => {
    if (!connected || !IS_MAC || tab !== "system") return;
    const onFocus = () => { void permissions.refresh(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [connected, tab, permissions.refresh]);

  const test = async () => {
    if (!connected || takingShot) return;
    if (permissions.data && !permissions.data.screenRecording.ok) {
      setMessage(en ? "Grant Screen Recording in System Settings, then refresh before testing." : "请先在系统设置中允许屏幕录制，刷新检测后再测试。");
      return;
    }
    const id = ++shotId.current;
    setTakingShot(true); setMessage(""); setShot(undefined);
    try {
      const result = await daemonRpc.request<RemoteScreenshotResult>("computer.testScreenshot", {});
      if (id === shotId.current) setShot(result);
    } catch (err) {
      if (id === shotId.current) setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      if (id === shotId.current) { setTakingShot(false); void permissions.refresh(); }
    }
  };
  const stop = async () => {
    if (!connected || stopping) return;
    setStopping(true); setMessage("");
    try {
      await daemonRpc.request("computer.sessionStop", {});
      await session.refresh();
    } catch (err) { setMessage(err instanceof Error ? err.message : String(err)); }
    finally { setStopping(false); }
  };
  if (!IS_MAC || permissions.data?.supported === false) return <>
    <SectionDescription desc={t("computerUse.desc")} />
    <Card title={t("computerUse.unsupported")}><Note>{t("computerUse.unsupportedDesc")}</Note></Card>
  </>;

  const readOnly = sandbox.mode === "read-only";
  const automatic = activePermissionPreset(sandbox.mode, approval.policy) === "full-access";
  const denied = !automatic && approval.policy === "never";
  const warn = enabled && !readOnly && (automatic || allowAnyApp);
  const Icon = !enabled || readOnly ? ShieldOff : warn ? ShieldAlert : ShieldCheck;
  const policy = !enabled ? (en ? "Computer use is off" : "电脑操控已关闭") :
    readOnly ? (en ? "Read-only mode" : "只读模式") :
    automatic ? t("general.permission.fullAccess") + (allowAnyApp ? (en ? " · Any app" : " · 任意应用") : "") :
    t(approvalLabelKey[approval.policy]);
  const scope = allowAnyApp ? (en ? "any foreground app" : "任意前台应用") : (en ? "allowed apps" : "已授权应用");
  const detail = !enabled ? (en ? "Your saved scope will be restored when enabled." : "重新开启后使用已保存的范围。") :
    readOnly ? (en ? "Read-only tasks cannot control apps. Review your permissions preset." : "只读模式下，本机任务无法操控应用。可在权限预设中调整。") :
    denied ? (en ? "Computer actions that need approval are denied." : "需要审批的电脑操控请求会被拒绝。") :
    (automatic ? (en ? "Local tasks can control " + scope + " without asking. " : "可直接操控" + scope + "，无需逐项确认。") :
      (en ? "Local control requires per-action approval. " : "本机操作需逐项确认。")) +
    (en ? "Remote control requires separate approval." : "远程操控仍需单独授权。");
  const toggle = <><span>{enabled ? (en ? "On" : "已开启") : (en ? "Off" : "已关闭")}</span>
    <Switch checked={enabled} disabled={write.blocked} label={t("computerUse.enable")}
      onChange={next => next ? setArmed("enable") : void update({ enabled: false })} /></>;
  const needs = permissions.data && [permissions.data.accessibility, permissions.data.screenRecording].filter(p => !p.ok).length;
  const edges = [...new Set([1024, 1280, 1600, 1920, screenshotMaxEdge])].sort((a,b) => a-b);
  const anyWarning = en ? "In Full access, local tasks and chats can control any foreground app, type text and send window captures to the vision model. The saved app list will not restrict access." :
    "完全访问下，本机任务和对话可直接操控任意前台应用，包括输入文字和发送窗口截图给视觉模型。原名单会保留，但不限制本次授权。";
  return <div className="cu-root">
    <p>{enabled ? t("computerUse.desc") : (en ? "Local tasks and chats cannot control your computer. Your app list is saved." :
      "关闭后，本机任务和对话无法操控电脑。已保存的授权名单会保留。")}</p>
    {headingActions ? createPortal(toggle, headingActions) : <div className="cu-row">{toggle}</div>}
    {write.error && !armed && <p className="cu-feedback text-red" role="alert">{write.error}</p>}
    <div className="cu-box">
      <div className="cu-row">
        <span className="cu-symbol" data-warn={warn}><Icon size={19} /></span>
        <div><strong>{policy}</strong><p>{detail}</p></div>
        {enabled && <button className="cu-btn" onClick={() => readOnly ? onNavigate("general", "permissions") : onNavigate("configuration", "approval")}>
          <SlidersHorizontal size={15} />{readOnly ? (en ? "Permissions" : "管理权限预设") : (en ? "Adjust approvals" : "调整审批策略")}
        </button>}
      </div>
      <div className="cu-row"><b>{t("computerUse.scope")}</b>
        <Segmented label={t("computerUse.scope")} value={allowAnyApp ? "any" : "allowed"} disabled={write.blocked || !enabled}
          options={[["allowed", en ? "Allowed apps only" : "仅授权应用"], ["any", t("computerUse.scopeAny")]]}
          onChange={next => {
            if (!allowAnyApp && next === "any") setArmed("any");
            else if (allowAnyApp && next === "allowed") void update({ allowAnyApp: false });
          }} />
      </div>
      <div className="cu-row">
        <span><b>{t("computerUse.resolution")}</b><small>{en ? "Longest edge" : "图片长边上限"}</small></span>
        <Select value={String(screenshotMaxEdge)} label={t("computerUse.resolution")} disabled={write.blocked || !enabled}
          options={edges.map(edge => [String(edge), edge + " px"])}
          onChange={v => void update({ screenshotMaxEdge: Number(v) })} />
      </div>
    </div>
    <SettingsConfirmDialog open={!!armed && connected} tone="danger" busy={write.busy}
      title={armed === "any" ? (en ? "Allow control of any app?" : "允许操控任意应用？") : (en ? "Enable computer use?" : "开启电脑操控？")}
      description={armed === "any" || allowAnyApp ? anyWarning : t("computerUse.warn")}
      confirmLabel={armed === "any" ? t("computerUse.scopeAny") : t("computerUse.enable")}
      confirmDisabled={write.blocked} onCancel={() => setArmed(undefined)}
      onConfirm={() => {
        if (armed === "enable" && !enabled) void update({ enabled: true });
        if (armed === "any" && enabled && !allowAnyApp) void update({ allowAnyApp: true });
      }}>
      {write.error && <span role="alert" className="text-xs text-red">{write.error}</span>}
    </SettingsConfirmDialog>

    {sessionInfo?.active && <Card title={t("computerUse.activeSession")} className="mt-4">
      <Row label={t("computerUse.sessionActiveLabel")} desc={[
        t(sessionInfo.mode === "control" ? "computerUse.sessionModeControl" : "computerUse.sessionModeView"),
        sessionInfo.frontApp
      ].filter(Boolean).join(" · ")}>
        <Button variant="danger" disabled={!connected} busy={stopping} onClick={() => void stop()}>
          <Square size={12} />{t("computerUse.stopSession")}
        </Button>
      </Row>
    </Card>}
    {session.error && <p role="alert" className="cu-feedback">{session.error} <button className="cu-link" onClick={() => void session.refresh()}>{t("common.refresh")}</button></p>}
    {message && <p role="alert" className="cu-feedback">{message}</p>}
    <Tabs.Root value={tab} onValueChange={setTab}>
      <div className="cu-nav">
        <Tabs.List aria-label={t("computerUse.title")}>
          <Tabs.Trigger value="apps">{t("computerUse.apps")} <small>{new Set(allowedApps).size}</small></Tabs.Trigger>
          <Tabs.Trigger value="system">{t("computerUse.permissions")}
            {needs !== undefined && (needs ? <small className="cu-badge">{needs + (en ? " pending" : " 项待授权")}</small> :
              <CircleCheck size={15} className="text-green" aria-label={t("computerUse.granted")} />)}
          </Tabs.Trigger>
        </Tabs.List>
        <div ref={setToolbar} className="cu-tools">
          {tab === "system" && <>
            <button className="cu-link" disabled={!connected || takingShot || permissions.loading} onClick={() => void test()}>
              <Camera size={15} />{t("computerUse.testScreenshot")}</button>
            <button className="cu-btn" disabled={!connected || permissions.loading} onClick={() => { setMessage(""); void permissions.refresh(); }}>
              <RefreshCw size={15} className={permissions.loading ? "motion-safe:animate-spin" : ""} />{t("computerUse.test")}</button>
          </>}
        </div>
      </div>
      <Tabs.Content value="apps">
        <ComputerApplications toolbar={toolbar} blocked={write.blocked} error={write.error} saving={write.busy}
          save={ids => update({ allowedApps: ids })} />
      </Tabs.Content>
      <Tabs.Content value="system">
        {permissions.error && <p className="cu-feedback text-red" role="alert">{permissions.error}</p>}
        {permissions.data ? <div className="cu-box cu-device">
          {(["accessibility", "screenRecording"] as const).map(key => {
            const item = permissions.data![key];
            return <div className="cu-row" key={key}>
              {key === "accessibility" ? <Accessibility size={19} /> : <ScreenShare size={19} />}
              <div><strong>{t("computerUse." + key)}</strong><p>{key === "accessibility" ?
                (en ? "Let Ocira operate the mouse and keyboard." : "允许 Ocira 操作鼠标和键盘。") :
                (en ? "Let Ocira capture app windows." : "允许 Ocira 截取应用窗口。")}</p>
                {!item.ok && item.reason && <details className="text-xs text-fg-muted"><summary>{en ? "Details" : "查看原因"}</summary>{item.reason}</details>}
              </div>
              <span className={"cu-flags " + (item.ok ? "text-green" : "text-red")}>
                {item.ok ? <CircleCheck size={15} /> : <CircleAlert size={15} />}{t(item.ok ? "computerUse.granted" : "computerUse.denied")}
              </span>
              {!item.ok && <button className="cu-btn" onClick={() => void openExternal(PRIVACY_PANES[key]).catch(e => setMessage(String(e)))}>
                <ExternalLink size={14} />{t("computerUse.openSettings")}</button>}
            </div>;
          })}
        </div> : permissions.loading && <p role="status">{t("common.loading")}</p>}
        {permissions.data && <p className="permission-caption"><Info size={16} />{needs ? t("computerUse.permissionsDesc") :
          (en ? "System access is ready. Try a test capture." : "系统权限已就绪。你可以测试截屏，检查当前窗口是否可见。")}</p>}
        {shot && <figure className="cu-preview">
          <figcaption>{shot.logicalWidth} × {shot.logicalHeight}{shot.frontApp && " · " + shot.frontApp}
            <button className="cu-icon" aria-label={t("common.close")} onClick={() => setShot(undefined)}><X size={15} /></button>
          </figcaption>
          <img src={shot.dataUrl} alt={t("computerUse.testScreenshot")} />
        </figure>}
      </Tabs.Content>
    </Tabs.Root>
  </div>;
}
