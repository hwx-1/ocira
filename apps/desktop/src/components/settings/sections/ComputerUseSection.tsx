import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Camera, Monitor, RefreshCw, Search, Settings2, ShieldAlert, Square } from "lucide-react";
import type { InstalledAppInfo, RemoteComputerSessionInfo, RemoteScreenshotResult } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { openExternal } from "../../../lib/cloud-client";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { SettingsConfirmDialog } from "../SettingsConfirmDialog";
import { StringList } from "../StringList";
import { Button, Card, Note, Row, SectionDescription, Segmented, Select, Switch, TextInput } from "../primitives";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);

interface Permissions {
  supported: boolean;
  accessibility: { ok: boolean; reason?: string };
  screenRecording: { ok: boolean; reason?: string };
  frontApp?: string;
}

const PRIVACY_PANES = {
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screenRecording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
};

/** 电脑操控：总开关、应用范围（授权白名单 / 任意应用）、已安装应用选择器、系统权限自检、实时测试截屏与活动会话管理 */
export function ComputerUseSection() {
  useI18n();
  const { daemon, connected } = useSettings();
  const computerUse = daemon.settings.computerUse;
  const [armedEnable, setArmedEnable] = useState(false);
  const [armedAnyApp, setArmedAnyApp] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [permissions, setPermissions] = useState<Permissions | null>(null);
  const [testingPerm, setTestingPerm] = useState(false);
  const [apps, setApps] = useState<InstalledAppInfo[]>([]);
  const [loadingApps, setLoadingApps] = useState(false);
  const [appQuery, setAppQuery] = useState("");
  const [shot, setShot] = useState<RemoteScreenshotResult | null>(null);
  const [takingShot, setTakingShot] = useState(false);
  const [sessionInfo, setSessionInfo] = useState<RemoteComputerSessionInfo | null>(null);
  const [stopping, setStopping] = useState(false);
  const blocked = !connected || daemon.ready === false || daemon.loading || daemon.saving;
  const update = async (patch: Partial<typeof computerUse>) => {
    setMessage(null);
    try { await daemon.update({ computerUse: patch }); }
    catch (err) { setMessage(err instanceof Error ? err.message : String(err)); }
  };

  const loadPermissions = useCallback(async () => {
    if (!connected || !IS_MAC) return;
    setTestingPerm(true);
    try {
      setPermissions(await daemonRpc.request<Permissions>("computer.permissions", {}));
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setTestingPerm(false);
    }
  }, [connected]);

  const loadApps = useCallback(async () => {
    if (!connected || !IS_MAC) return;
    setLoadingApps(true);
    try {
      const res = await daemonRpc.request<{ apps: InstalledAppInfo[] }>("computer.listApps", {});
      setApps(res.apps ?? []);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingApps(false);
    }
  }, [connected]);

  const loadSession = useCallback(async () => {
    if (!connected || !IS_MAC) { setSessionInfo(null); return; }
    try {
      setSessionInfo(await daemonRpc.request<RemoteComputerSessionInfo>("computer.sessionStatus", {}));
    } catch {
      setSessionInfo(null);
    }
  }, [connected]);

  useEffect(() => {
    if (!connected || computerUse.enabled) setArmedEnable(false);
  }, [connected, computerUse.enabled]);

  useEffect(() => {
    if (!connected || !computerUse.enabled || computerUse.allowAnyApp) setArmedAnyApp(false);
  }, [connected, computerUse.enabled, computerUse.allowAnyApp]);

  useEffect(() => {
    if (!connected) { setShot(null); setPermissions(null); setApps([]); return; }
    const unsubscribe = daemonRpc.onEvent(event => {
      if (typeof event.type === "string" && event.type.startsWith("computer.session_")) void loadSession();
    });
    void loadPermissions();
    void loadApps();
    void loadSession();
    return unsubscribe;
  }, [connected, loadPermissions, loadApps, loadSession]);

  const toggleApp = (bundleId: string, allow: boolean) => {
    const next = allow
      ? [...new Set([...computerUse.allowedApps, bundleId])]
      : computerUse.allowedApps.filter((id) => id !== bundleId);
    void update({ allowedApps: next });
  };

  const addFrontApp = async () => {
    setMessage(null);
    try {
      const res = await daemonRpc.request<{ bundleId: string }>("computer.frontApp", {});
      if (!res.bundleId || computerUse.allowedApps.includes(res.bundleId)) return;
      await daemon.update({ computerUse: { allowedApps: [...computerUse.allowedApps, res.bundleId] } });
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const runScreenshotTest = async () => {
    setTakingShot(true);
    setMessage(null);
    setShot(null);
    try {
      setShot(await daemonRpc.request<RemoteScreenshotResult>("computer.testScreenshot", {}));
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setTakingShot(false);
      void loadPermissions();
    }
  };

  const stopSession = async () => {
    if (!connected || stopping) return;
    setStopping(true); setMessage(null);
    try {
      await daemonRpc.request("computer.sessionStop", {});
      await loadSession();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally { setStopping(false); }
  };

  const filteredApps = useMemo(() => {
    const kw = appQuery.trim().toLowerCase();
    if (!kw) return apps;
    return apps.filter(
      (app) => app.name.toLowerCase().includes(kw) || app.bundleId.toLowerCase().includes(kw)
    );
  }, [apps, appQuery]);

  if (!IS_MAC) {
    return (
      <div>
        <SectionDescription desc={t("computerUse.desc")} />
        <Card title={t("computerUse.unsupported")}>
          <Note>{t("computerUse.unsupportedDesc")}</Note>
        </Card>
      </div>
    );
  }

  return (
    <div>
      <SectionDescription desc={t("computerUse.desc")} />

      <Note tone="warn">
        <span className="inline-flex items-center gap-1">
          <ShieldAlert size={12} />
          {t("computerUse.forcedApproval")}
        </span>
      </Note>
      <Card title={t("computerUse.scopeTitle")}>
        <Row label={t("computerUse.enable")} desc={t("computerUse.enableDesc")}>
          <Switch
            label={t("computerUse.enable")}
            checked={computerUse.enabled}
            disabled={blocked}
            onChange={(next) => {
              if (next && !computerUse.enabled) setArmedEnable(true);
              else {
                setArmedEnable(false);
                void update({ enabled: next });
              }
            }}
          />
        </Row>
        <SettingsConfirmDialog
          open={armedEnable && connected && !computerUse.enabled}
          tone="danger"
          title={t("computerUse.enable")}
          description={t("computerUse.warn")}
          confirmLabel={t("computerUse.confirmEnable")}
          confirmDisabled={blocked}
          onCancel={() => setArmedEnable(false)}
          onConfirm={() => {
            setArmedEnable(false);
            void update({ enabled: true });
          }}
        />
        <Row label={t("computerUse.scope")} desc={t("computerUse.scopeDesc")}>
          <Segmented
            value={computerUse.allowAnyApp ? "any" : "allowlist"}
            disabled={blocked || !computerUse.enabled}
            options={[
              ["allowlist", t("computerUse.scopeAllowlist")],
              ["any", t("computerUse.scopeAny")]
            ]}
            onChange={(mode) => {
              if (mode === "any") {
                if (!computerUse.allowAnyApp) setArmedAnyApp(true);
                return;
              }
              setArmedAnyApp(false);
              if (computerUse.allowAnyApp) void update({ allowAnyApp: false });
            }}
          />
        </Row>
        <SettingsConfirmDialog
          open={armedAnyApp && connected && computerUse.enabled && !computerUse.allowAnyApp}
          tone="danger"
          title={t("computerUse.scopeAny")}
          description={t("computerUse.anyAppWarn")}
          confirmLabel={t("computerUse.confirmAnyApp")}
          confirmDisabled={blocked}
          onCancel={() => setArmedAnyApp(false)}
          onConfirm={() => {
            setArmedAnyApp(false);
            void update({ allowAnyApp: true });
          }}
        />
        <Row label={t("computerUse.resolution")} desc={t("computerUse.resolutionDesc")}>
          <Select
            value={String(computerUse.screenshotMaxEdge)}
            disabled={blocked || !computerUse.enabled}
            options={[
              ["1024", "1024 px"],
              ["1280", "1280 px"],
              ["1600", "1600 px"],
              ["1920", "1920 px"],
              ...(![1024, 1280, 1600, 1920].includes(computerUse.screenshotMaxEdge)
                ? [[String(computerUse.screenshotMaxEdge), `${computerUse.screenshotMaxEdge} px`] as [string, string]] : [])
            ]}
            onChange={(v) => void update({ screenshotMaxEdge: Number(v) })}
          />
        </Row>
      </Card>

      {sessionInfo?.active && (
        <Card title={t("computerUse.activeSession")}>
          <Row
            label={t("computerUse.sessionActiveLabel")}
            desc={`${sessionInfo.mode === "control" ? t("computerUse.sessionModeControl") : t("computerUse.sessionModeView")}${
              sessionInfo.frontApp ? ` · ${sessionInfo.frontApp}` : ""
            }`}
          >
            <Button variant="danger" disabled={!connected} busy={stopping} onClick={() => void stopSession()}>
              <Square size={12} />
              {t("computerUse.stopSession")}
            </Button>
          </Row>
        </Card>
      )}

      <Card
        title={t("computerUse.apps")}
        right={
          <div className="flex items-center gap-2">
            <Button onClick={() => void loadApps()} disabled={!connected} busy={loadingApps}>
              <RefreshCw size={13} />
              {t("common.refresh")}
            </Button>
            <Button onClick={() => void addFrontApp()} disabled={blocked}>
              <Monitor size={13} />
              {t("computerUse.addFrontApp")}
            </Button>
          </div>
        }
      >
        <div className="mb-3 relative">
          <Search size={13} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-faint" />
          <TextInput
            className="pl-7"
            value={appQuery}
            placeholder={t("computerUse.searchApps")}
            onChange={(e) => setAppQuery(e.target.value)}
          />
        </div>
        {filteredApps.length > 0 ? (
          <div className="mb-3 max-h-[260px] overflow-y-auto divide-y divide-line">
            {filteredApps.map((app) => {
              const allowed = computerUse.allowedApps.includes(app.bundleId);
              return (
                <div key={app.bundleId} className="flex items-center gap-2.5 py-2 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium text-fg">{app.name}</span>
                      {app.running && (
                        <span className="shrink-0 rounded-full bg-green-bg px-1.5 py-0.5 text-[10px] text-green">
                          {t("computerUse.running")}
                        </span>
                      )}
                    </div>
                    <div className="truncate font-code text-[10.5px] text-fg-faint">{app.bundleId}</div>
                  </div>
                  <Switch
                    checked={allowed}
                    disabled={blocked}
                    label={app.name}
                    onChange={(next) => toggleApp(app.bundleId, next)}
                  />
                </div>
              );
            })}
          </div>
        ) : (
          <div className="mb-3 text-xs text-fg-faint">
            {loadingApps ? t("common.loading") : t("computerUse.noApps")}
          </div>
        )}
        <Row label={t("computerUse.allowedApps")} desc={t("computerUse.allowedAppsDesc")} stacked>
          <StringList
            items={computerUse.allowedApps}
            placeholder="com.google.Chrome"
            disabled={blocked}
            onChange={(allowedApps) => void update({ allowedApps })}
          />
        </Row>
      </Card>

      <Card
        title={t("computerUse.permissions")}
        right={
          <div className="flex items-center gap-2">
            <Button onClick={() => void runScreenshotTest()} disabled={!connected || takingShot} busy={takingShot}>
              <Camera size={13} />
              {t("computerUse.testScreenshot")}
            </Button>
            <Button onClick={() => void loadPermissions()} disabled={!connected || testingPerm} busy={testingPerm}>
              <RefreshCw size={13} />
              {t("computerUse.test")}
            </Button>
          </div>
        }
      >
        <Note>{t("computerUse.permissionsDesc")}</Note>
        {permissions && (
          <>
            <Row label={t("computerUse.accessibility")} desc={permissions.accessibility.reason}>
              <span className={`text-xs font-medium ${permissions.accessibility.ok ? "text-green" : "text-red"}`}>
                {permissions.accessibility.ok ? t("computerUse.granted") : t("computerUse.denied")}
              </span>
              {!permissions.accessibility.ok && (
                <Button onClick={() => void openExternal(PRIVACY_PANES.accessibility)}>
                  <Settings2 size={13} />
                  {t("computerUse.openSettings")}
                </Button>
              )}
            </Row>
            <Row label={t("computerUse.screenRecording")} desc={permissions.screenRecording.reason}>
              <span className={`text-xs font-medium ${permissions.screenRecording.ok ? "text-green" : "text-red"}`}>
                {permissions.screenRecording.ok ? t("computerUse.granted") : t("computerUse.denied")}
              </span>
              {!permissions.screenRecording.ok && (
                <Button onClick={() => void openExternal(PRIVACY_PANES.screenRecording)}>
                  <Settings2 size={13} />
                  {t("computerUse.openSettings")}
                </Button>
              )}
            </Row>
          </>
        )}
        {shot && (
          <div className="mt-3 overflow-hidden rounded-lg bg-subtle p-2.5">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-fg-faint">
              <span>
                {shot.logicalWidth} × {shot.logicalHeight}
                {shot.frontApp ? ` · ${shot.frontApp}` : ""}
              </span>
              <button type="button" className="underline hover:text-fg" onClick={() => setShot(null)}>
                {t("common.close")}
              </button>
            </div>
            <img
              src={shot.dataUrl}
              alt="Screen capture preview"
              className="max-h-[260px] w-full rounded object-contain bg-black/5"
            />
          </div>
        )}
        {message && <Note tone="err">{message}</Note>}
      </Card>
    </div>
  );
}
