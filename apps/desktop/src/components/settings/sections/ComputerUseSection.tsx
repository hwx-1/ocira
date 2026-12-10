import React, { useState } from "react";
import { Monitor, RefreshCw, Settings2 } from "lucide-react";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { openExternal } from "../../../lib/cloud-client";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { StringList } from "../StringList";
import { Button, Card, Note, Row, SectionHeader, Switch } from "../primitives";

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

/** 电脑操控：开关 + 授权应用白名单 + 权限自检（非 macOS 直接标注不支持） */
export function ComputerUseSection() {
  useI18n();
  const { daemon, connected } = useSettings();
  const computerUse = daemon.settings.computerUse;
  const [armed, setArmed] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [permissions, setPermissions] = useState<Permissions | null>(null);
  const [testing, setTesting] = useState(false);

  const addFrontApp = async () => {
    setMessage(null);
    try {
      const res = await daemonRpc.request<{ bundleId: string }>("computer.frontApp", {});
      if (computerUse.allowedApps.includes(res.bundleId)) return;
      await daemon.update({ computerUse: { allowedApps: [...computerUse.allowedApps, res.bundleId] } });
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  /** 一键测试：引擎跑真实探针（读前台应用 + 截一张图），把失败原因原样回传 */
  const runTest = async () => {
    setTesting(true);
    setMessage(null);
    try {
      setPermissions(await daemonRpc.request<Permissions>("computer.permissions", {}));
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  if (!IS_MAC) {
    return (
      <div>
        <SectionHeader title={t("computerUse.title")} desc={t("computerUse.desc")} />
        <Card title={t("computerUse.unsupported")}>
          <Note>{t("computerUse.unsupportedDesc")}</Note>
        </Card>
      </div>
    );
  }

  return (
    <div>
      <SectionHeader title={t("computerUse.title")} desc={t("computerUse.desc")} />

      <Card title={t("computerUse.enable")}>
        <Row label={t("computerUse.enable")} desc={t("computerUse.enableDesc")}>
          <Switch
            checked={computerUse.enabled}
            disabled={!connected}
            onChange={(next) => {
              if (next && !computerUse.enabled) setArmed(true);
              else void daemon.update({ computerUse: { enabled: next } });
            }}
          />
        </Row>
        {armed && (
          <Row label={t("computerUse.warn")}>
            <Button
              variant="danger"
              onClick={() => {
                setArmed(false);
                void daemon.update({ computerUse: { enabled: true } });
              }}
            >
              {t("computerUse.confirmEnable")}
            </Button>
            <Button onClick={() => setArmed(false)}>{t("common.cancel")}</Button>
          </Row>
        )}
        <Note tone="warn">{t("computerUse.forcedApproval")}</Note>
      </Card>

      <Card
        title={t("computerUse.apps")}
        right={
          <Button onClick={() => void addFrontApp()} disabled={!connected}>
            <Monitor size={13} />
            {t("computerUse.addFrontApp")}
          </Button>
        }
      >
        <Row label={t("computerUse.allowedApps")} desc={t("computerUse.allowedAppsDesc")} stacked>
          <StringList
            items={computerUse.allowedApps}
            placeholder="com.google.Chrome"
            disabled={!connected}
            onChange={(allowedApps) => void daemon.update({ computerUse: { allowedApps } })}
          />
        </Row>
        {message && <Note tone="err">{message}</Note>}
      </Card>

      <Card
        title={t("computerUse.permissions")}
        right={
          <Button onClick={() => void runTest()} disabled={!connected || testing} busy={testing}>
            <RefreshCw size={13} />
            {t("computerUse.test")}
          </Button>
        }
      >
        <Note>{t("computerUse.permissionsDesc")}</Note>
        {permissions && (
          <>
            <Row label={t("computerUse.accessibility")} desc={permissions.accessibility.reason}>
              <span className={`text-xs ${permissions.accessibility.ok ? "text-green" : "text-red"}`}>
                {permissions.accessibility.ok ? "OK" : "✕"}
              </span>
              {!permissions.accessibility.ok && (
                <Button onClick={() => void openExternal(PRIVACY_PANES.accessibility)}>
                  <Settings2 size={13} />
                  {t("computerUse.openSettings")}
                </Button>
              )}
            </Row>
            <Row label={t("computerUse.screenRecording")} desc={permissions.screenRecording.reason}>
              <span className={`text-xs ${permissions.screenRecording.ok ? "text-green" : "text-red"}`}>
                {permissions.screenRecording.ok ? "OK" : "✕"}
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
        <Note>{t("computerUse.visionNote")}</Note>
      </Card>
    </div>
  );
}
