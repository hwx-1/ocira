import React, { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { BillingOverview, CloudSession } from "@myagent/protocol-sdk";
import {
  cloudLogin,
  cloudLogout,
  cloudOverview,
  cloudRedeem,
  loadCloudSession,
  notifyCloudChanged,
  saveOverviewCache
} from "../lib/cloud-client";
import { applyPrefs, loadPrefs, notifyPrefsChanged, savePrefs, type DesktopPrefs } from "../lib/prefs";
import { formatCount, type AccountOverview } from "../lib/workspace-types";

interface SettingsViewProps {
  overview: AccountOverview | null;
  disabled: boolean;
  onRefreshLocal: () => void;
}

const ACCENTS: Array<{ id: DesktopPrefs["accent"]; label: string; color: string }> = [
  { id: "ink", label: "墨黑", color: "#0d0d0d" },
  { id: "blue", label: "湖蓝", color: "#0969da" },
  { id: "green", label: "松绿", color: "#1a7f37" },
  { id: "purple", label: "绛紫", color: "#8250df" }
];

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <div className="quota-stat">
      <strong>{value}</strong>
      <span>{label}</span>
    </div>
  );
}

/** Codex 式个人页：账户 / 额度与用量（云计费 + 本地引擎）/ 个性化设置 */
export function SettingsView({ overview, disabled, onRefreshLocal }: SettingsViewProps) {
  const [prefs, setPrefs] = useState<DesktopPrefs>(() => loadPrefs());
  const [session, setSession] = useState<CloudSession | null>(() => loadCloudSession());
  const [cloud, setCloud] = useState<BillingOverview | null>(null);
  const [cloudLoading, setCloudLoading] = useState(false);
  const [cloudError, setCloudError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [redeemCode, setRedeemCode] = useState("");
  const [redeemBusy, setRedeemBusy] = useState(false);
  const [redeemMsg, setRedeemMsg] = useState<string | null>(null);

  const update = useCallback((patch: Partial<DesktopPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      savePrefs(next);
      applyPrefs(next);
      notifyPrefsChanged();
      return next;
    });
  }, []);

  const refreshCloud = useCallback(
    async (target: CloudSession | null, relayUrl: string) => {
      if (!target) return;
      setCloudLoading(true);
      setCloudError(null);
      try {
        const ov = await cloudOverview(relayUrl, target);
        setCloud(ov);
        saveOverviewCache(ov);
        notifyCloudChanged();
      } catch (err) {
        setCloudError(err instanceof Error ? err.message : String(err));
      } finally {
        setCloudLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    const current = loadCloudSession();
    if (current) void refreshCloud(current, loadPrefs().cloudRelayUrl);
  }, [refreshCloud]);

  const handleLogin = async () => {
    setLoginBusy(true);
    setCloudError(null);
    try {
      const next = await cloudLogin(prefs.cloudRelayUrl, email.trim(), password, "Mac 桌面端");
      setSession(next);
      setPassword("");
      await refreshCloud(next, prefs.cloudRelayUrl);
    } catch (err) {
      setCloudError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoginBusy(false);
    }
  };

  const handleRedeem = async () => {
    if (!session) return;
    setRedeemBusy(true);
    setRedeemMsg(null);
    setCloudError(null);
    try {
      const result = await cloudRedeem(prefs.cloudRelayUrl, session, redeemCode.trim());
      setRedeemMsg(
        result.kind === "plan"
          ? `兑换成功：已开通套餐，余额 ${formatCount(result.balance)} 算力点`
          : `兑换成功：+${formatCount(result.credits)} 算力点，余额 ${formatCount(result.balance)}`
      );
      setRedeemCode("");
      await refreshCloud(session, prefs.cloudRelayUrl);
    } catch (err) {
      setCloudError(err instanceof Error ? err.message : String(err));
    } finally {
      setRedeemBusy(false);
    }
  };

  const handleUnlink = async () => {
    if (!session) return;
    await cloudLogout(prefs.cloudRelayUrl, session);
    setSession(null);
    setCloud(null);
    notifyCloudChanged();
  };

  const refreshAll = () => {
    onRefreshLocal();
    if (session) void refreshCloud(session, prefs.cloudRelayUrl);
  };

  const periodPct = cloud
    ? Math.min(100, Math.round((cloud.usage30d.credits / Math.max(1, cloud.plan.periodCredits)) * 100))
    : 0;
  const nextGrantAt = cloud ? cloud.periodStartedAt + cloud.plan.periodDays * 86400_000 : 0;
  const avatarLetter = (prefs.nickname || session?.user.displayName || overview?.device.name || "M").slice(0, 1).toUpperCase();

  return (
    <div className="settings-view">
      <div className="settings-inner">
        <header className="settings-head">
          <h2>个人设置</h2>
          <p>账户额度、云账户与外观个性化。偏好仅保存在本机，修改立即生效。</p>
        </header>

        <section className="settings-card">
          <h3>账户</h3>
          <div className="settings-account-row">
            <span className="account-avatar settings-avatar">{avatarLetter}</span>
            <div className="settings-account-fields">
              <input
                className="dropdown-input"
                value={prefs.nickname}
                maxLength={24}
                placeholder="昵称（显示在左下角账户栏）"
                onChange={(e) => update({ nickname: e.target.value })}
              />
              <div className="settings-meta">
                {session ? `${session.user.email} · 已绑定云账户` : "未绑定云账户"}
                {overview ? ` · 本地引擎 v${overview.device.version} · ${overview.device.name}` : ""}
                {overview?.cloud.linked ? " · 设备已接入云中继" : ""}
              </div>
            </div>
          </div>
        </section>

        <section className="settings-card">
          <div className="settings-card-head">
            <h3>额度与用量</h3>
            <button type="button" className="btn btn-outline" onClick={refreshAll} disabled={disabled || cloudLoading}>
              <RefreshCw size={13} className={cloudLoading ? "spin" : undefined} />
              刷新
            </button>
          </div>

          {session && cloud ? (
            <div className="quota-block">
              <div className="quota-top">
                <span className="quota-plan">{cloud.plan.name}</span>
                <span className="quota-balance">
                  {formatCount(cloud.balance)}
                  <em>算力点余额</em>
                </span>
                {cloud.planExpiresAt !== null && (
                  <span className="settings-meta">套餐到期 {new Date(cloud.planExpiresAt).toLocaleDateString()}</span>
                )}
              </div>
              <div className="quota-bar">
                <span style={{ width: `${periodPct}%` }} />
              </div>
              <div className="settings-meta">
                本周期已用 {formatCount(cloud.usage30d.credits)} / {formatCount(cloud.plan.periodCredits)} 算力点（{periodPct}%） · 下次发放{" "}
                {new Date(nextGrantAt).toLocaleDateString()}
              </div>
              <div className="quota-grid">
                <Stat value={formatCount(cloud.usage30d.requests)} label="请求数（30 天）" />
                <Stat value={formatCount(cloud.usage30d.inputTokens)} label="输入 token" />
                <Stat value={formatCount(cloud.usage30d.outputTokens)} label="输出 token" />
                <Stat value={formatCount(cloud.usage30d.credits)} label="消耗算力点" />
              </div>
              <div className="quota-redeem">
                <input
                  className="dropdown-input"
                  value={redeemCode}
                  placeholder="兑换码（开通套餐 / 充值算力点）"
                  onChange={(e) => setRedeemCode(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={redeemBusy || redeemCode.trim().length < 6}
                  onClick={() => void handleRedeem()}
                >
                  兑换
                </button>
                <button type="button" className="btn btn-outline" onClick={() => void handleUnlink()}>
                  解绑
                </button>
              </div>
              {redeemMsg && <div className="settings-note ok">{redeemMsg}</div>}
            </div>
          ) : session ? (
            <div className="quota-block">
              <div className="settings-meta">{cloudLoading ? "正在读取云端额度…" : "云端额度读取失败"}</div>
            </div>
          ) : (
            <div className="quota-block">
              <p className="settings-note">绑定云账户后显示算力点额度、周期用量与模型费率；兑换码可开通套餐或充值算力点。</p>
              <div className="quota-login">
                <input
                  className="dropdown-input"
                  type="email"
                  value={email}
                  placeholder="云账户邮箱"
                  onChange={(e) => setEmail(e.target.value)}
                />
                <input
                  className="dropdown-input"
                  type="password"
                  value={password}
                  placeholder="密码"
                  onChange={(e) => setPassword(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={loginBusy || disabled || !email.trim() || !password}
                  onClick={() => void handleLogin()}
                >
                  绑定云账户
                </button>
              </div>
              <input
                className="dropdown-input"
                value={prefs.cloudRelayUrl}
                placeholder="云中继地址 https://…"
                onChange={(e) => update({ cloudRelayUrl: e.target.value })}
              />
            </div>
          )}
          {cloudError && <div className="settings-note err">{cloudError}</div>}

          <div className="quota-local">
            <div className="settings-subhead">本地引擎（BYOK 免费，不占云额度）</div>
            {overview ? (
              <>
                <div className="quota-grid">
                  <Stat value={formatCount(overview.usage30d.requests)} label="请求数（30 天）" />
                  <Stat value={formatCount(overview.usage30d.inputTokens)} label="输入 token" />
                  <Stat value={formatCount(overview.usage30d.outputTokens)} label="输出 token" />
                  <Stat value={`${Math.round(overview.usage30d.successRate * 100)}%`} label="成功率" />
                </div>
                {overview.byModel.length > 0 && (
                  <div className="quota-models">
                    {overview.byModel.map((m) => (
                      <div className="quota-model-row" key={m.modelId}>
                        <span className="quota-model-name">{m.modelId}</span>
                        <span>{m.requests} 次</span>
                        <span>
                          {formatCount(m.inputTokens)} / {formatCount(m.outputTokens)} token
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                <div className="settings-meta">
                  任务累计 {overview.tasks.total} · 进行中 {overview.tasks.active} · 近 30 天完成 {overview.tasks.done30d}
                </div>
              </>
            ) : (
              <div className="settings-meta">引擎未连接，暂无本地用量</div>
            )}
          </div>
        </section>

        <section className="settings-card">
          <h3>个性化</h3>
          <div className="settings-row">
            <span className="settings-label">主题</span>
            <div className="seg">
              {(
                [
                  ["system", "跟随系统"],
                  ["light", "浅色"],
                  ["dark", "深色"]
                ] as Array<[DesktopPrefs["theme"], string]>
              ).map(([id, label]) => (
                <button
                  type="button"
                  key={id}
                  className={`seg-item${prefs.theme === id ? " active" : ""}`}
                  onClick={() => update({ theme: id })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="settings-row">
            <span className="settings-label">强调色</span>
            <div className="swatches">
              {ACCENTS.map((a) => (
                <button
                  type="button"
                  key={a.id}
                  title={a.label}
                  className={`swatch${prefs.accent === a.id ? " active" : ""}`}
                  style={{ background: a.color }}
                  onClick={() => update({ accent: a.id })}
                />
              ))}
            </div>
          </div>
          <div className="settings-row">
            <span className="settings-label">字号</span>
            <div className="seg">
              {(
                [
                  ["s", "小"],
                  ["m", "标准"],
                  ["l", "大"]
                ] as Array<[DesktopPrefs["fontSize"], string]>
              ).map(([id, label]) => (
                <button
                  type="button"
                  key={id}
                  className={`seg-item${prefs.fontSize === id ? " active" : ""}`}
                  onClick={() => update({ fontSize: id })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="settings-row">
            <span className="settings-label">默认隔离</span>
            <div className="seg">
              {(
                [
                  ["worktree", "工作树隔离"],
                  ["local", "直连目录"]
                ] as Array<[DesktopPrefs["defaultIsolation"], string]>
              ).map(([id, label]) => (
                <button
                  type="button"
                  key={id}
                  className={`seg-item${prefs.defaultIsolation === id ? " active" : ""}`}
                  onClick={() => update({ defaultIsolation: id })}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="settings-meta">新任务默认值</span>
          </div>
          <div className="settings-row">
            <span className="settings-label">自动检查更新</span>
            <button
              type="button"
              role="switch"
              aria-checked={prefs.autoCheckUpdate}
              className={`toggle${prefs.autoCheckUpdate ? " on" : ""}`}
              onClick={() => update({ autoCheckUpdate: !prefs.autoCheckUpdate })}
            >
              <span />
            </button>
            <span className="settings-meta">启动时检查新版本（手动检查不受影响）</span>
          </div>
        </section>
      </div>
    </div>
  );
}