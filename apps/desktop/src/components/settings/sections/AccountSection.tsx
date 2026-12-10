import React from "react";
import { ExternalLink, LogOut, RefreshCw } from "lucide-react";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { Button, Card, Row, SectionHeader, TextInput } from "../primitives";

/** 账户：昵称 / 云端账号 / 本机引擎 / 打开 Web 账户管理 / 退出登录 */
export function AccountSection() {
  useI18n();
  const { prefs, updatePrefs, overview, session, onRefreshLocal, onLogout, onOpenWeb } = useSettings();
  const avatar = (prefs.nickname || session?.user.displayName || overview?.device.name || "M").slice(0, 1).toUpperCase();

  return (
    <div>
      <SectionHeader title={t("account.title")} desc={t("account.desc")} />

      <Card>
        <div className="flex items-start gap-3.5">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-active text-[17px] font-semibold text-fg-muted">
            {avatar}
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <TextInput
              value={prefs.nickname}
              maxLength={24}
              placeholder={t("account.nicknamePlaceholder")}
              onChange={(e) => updatePrefs({ nickname: e.target.value })}
            />
            <div className="text-[11.5px] text-fg-faint">
              {session ? `${session.user.email} · ${t("account.cloud")}` : t("account.notLoggedIn")}
              {overview ? ` · ${t("account.engine")} v${overview.device.version} · ${overview.device.name}` : ""}
            </div>
          </div>
        </div>
      </Card>

      <Card>
        <Row label={t("account.openWeb")}>
          <Button onClick={onOpenWeb}>
            <ExternalLink size={13} />
            {t("account.openWeb")}
          </Button>
        </Row>
        <Row label={t("account.engine")}>
          <Button onClick={onRefreshLocal}>
            <RefreshCw size={13} />
            {t("common.refresh")}
          </Button>
        </Row>
        <Row label={t("account.logout")}>
          <Button variant="danger" onClick={onLogout}>
            <LogOut size={13} />
            {t("account.logout")}
          </Button>
        </Row>
      </Card>
    </div>
  );
}
