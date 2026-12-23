"use client";

import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Brain,
  Check,
  Keyboard,
  Loader2,
  Monitor,
  Moon,
  Palette,
  Sun,
  UserRound,
  type LucideIcon
} from "lucide-react";
import { CloudMemorySettings } from "./CloudMemorySettings";
import { cloudApi } from "@/lib/cloud-api";
import { CLOUD_SESSION_EVENT, loadCloudSession, saveCloudSession } from "@/lib/cloud-session";
import type { FontSizePref, SendShortcutPref, ThemePref, WebPrefs } from "@/lib/prefs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

interface SettingsPanelProps {
  prefs: WebPrefs;
  signedIn: boolean;
  onSavePrefs: (prefs: WebPrefs) => void;
  onLogin: () => void;
  onGoAccount: () => void;
}

const FONT_SIZES: { value: FontSizePref; label: string; className: string }[] = [
  { value: "s", label: "紧凑", className: "text-xs" },
  { value: "m", label: "标准", className: "text-sm" },
  { value: "l", label: "宽松", className: "text-base" }
];

const THEMES: { value: ThemePref; label: string; icon: LucideIcon }[] = [
  { value: "system", label: "系统", icon: Monitor },
  { value: "light", label: "浅色", icon: Sun },
  { value: "dark", label: "深色", icon: Moon }
];

const SEND_SHORTCUTS: {
  value: SendShortcutPref;
  title: string;
  description: string;
  keys: string;
}[] = [
  {
    value: "enter",
    title: "Enter 发送",
    description: "Shift + Enter 换行",
    keys: "Enter"
  },
  {
    value: "modEnter",
    title: "⌘ / Ctrl + Enter 发送",
    description: "Enter 直接换行，适合输入较长内容",
    keys: "⌘ / Ctrl ↵"
  }
];

const SECTIONS: { id: "profile" | "appearance" | "conversation" | "memory"; label: string; icon: LucideIcon }[] = [
  { id: "profile", label: "个人资料", icon: UserRound },
  { id: "appearance", label: "外观", icon: Palette },
  { id: "conversation", label: "对话", icon: Keyboard },
  { id: "memory", label: "云端记忆", icon: Brain }
];

function SettingsSection({
  id,
  title,
  description,
  children
}: {
  id: string;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <section id={`settings-${id}`} aria-labelledby={`settings-${id}-title`} className="scroll-mt-4">
      <Card>
        <CardHeader className="space-y-1 p-4 pb-3 sm:p-5 sm:pb-3">
          <CardTitle id={`settings-${id}-title`} className="text-sm font-semibold">
            {title}
          </CardTitle>
          <CardDescription className="text-caption leading-5">{description}</CardDescription>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-5 sm:pt-0">{children}</CardContent>
      </Card>
    </section>
  );
}

/** 个人设置：云端资料、昵称，以及外观与真实生效的对话偏好。 */
export function SettingsPanel({ prefs, signedIn, onSavePrefs, onLogin, onGoAccount }: SettingsPanelProps) {
  const [nickname, setNickname] = useState(prefs.nickname);
  const [nicknameSaved, setNicknameSaved] = useState(false);
  const [nicknameSaving, setNicknameSaving] = useState(false);
  const [nicknameError, setNicknameError] = useState<string | null>(null);
  const [sessionUser, setSessionUser] = useState(() => (signedIn ? loadCloudSession()?.user ?? null : null));
  const [avatarSaving, setAvatarSaving] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [avatarPreview, setAvatarPreview] = useState<string | null>(null);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const [activeSection, setActiveSection] = useState<(typeof SECTIONS)[number]["id"]>("profile");
  const saveTimer = useRef<number | null>(null);
  const currentNickname = signedIn ? sessionUser?.displayName || "" : prefs.nickname;
  const nicknameDirty = nickname.trim() !== currentNickname;

  useEffect(() => {
    const syncSession = () => setSessionUser(signedIn ? loadCloudSession()?.user ?? null : null);
    syncSession();
    window.addEventListener(CLOUD_SESSION_EVENT, syncSession);
    window.addEventListener("storage", syncSession);
    return () => {
      window.removeEventListener(CLOUD_SESSION_EVENT, syncSession);
      window.removeEventListener("storage", syncSession);
    };
  }, [signedIn]);

  useEffect(() => {
    setNickname(currentNickname);
    // 仅在云端资料或登录态变化时重置草稿；其他偏好更新不覆盖正在输入的昵称。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn, sessionUser?.displayName]);

  useEffect(() => {
    if (!nicknameSaved) return;
    saveTimer.current = window.setTimeout(() => setNicknameSaved(false), 2200);
    return () => {
      if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    };
  }, [nicknameSaved]);

  const scrollToSection = (id: (typeof SECTIONS)[number]["id"]) => {
    setActiveSection(id);
    document.getElementById(`settings-${id}`)?.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      block: "start"
    });
  };

  const saveAvatar = async (file: File) => {
    if (avatarSaving) return;
    setAvatarSaving(true);
    setAvatarError(null);
    try {
      if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
        throw new Error("仅支持 PNG / JPEG / WebP / GIF 图片");
      }
      if (file.size > 8 * 1024 * 1024) {
        throw new Error("头像不能超过 8MB");
      }
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ""));
        reader.onerror = () => reject(new Error("读取图片失败"));
        reader.readAsDataURL(file);
      });
      const uploaded = await cloudApi.uploadAvatar({ name: file.name, mimeType: file.type, data });
      const profile = await cloudApi.updateMyProfile({ avatarAttachmentId: uploaded.id });
      const session = loadCloudSession();
      if (session) saveCloudSession({ ...session, user: profile });
      setSessionUser(profile);
      setAvatarPreview(data);
    } catch (err) {
      setAvatarError(err instanceof Error ? err.message : "头像保存失败，请稍后重试。");
    } finally {
      setAvatarSaving(false);
    }
  };

  const clearAvatar = async () => {
    if (avatarSaving) return;
    setAvatarSaving(true);
    setAvatarError(null);
    try {
      const profile = await cloudApi.updateMyProfile({ avatarAttachmentId: null });
      const session = loadCloudSession();
      if (session) saveCloudSession({ ...session, user: profile });
      setSessionUser(profile);
      setAvatarPreview(null);
    } catch (err) {
      setAvatarError(err instanceof Error ? err.message : "清除头像失败，请稍后重试。");
    } finally {
      setAvatarSaving(false);
    }
  };

  const saveNickname = async () => {
    if (!nicknameDirty || nicknameSaving) return;
    const next = nickname.trim();
    if (signedIn && !next) {
      setNicknameError("云端昵称不能为空，请输入 1–64 个字符。");
      return;
    }

    setNicknameSaving(true);
    setNicknameError(null);
    setNicknameSaved(false);
    try {
      let displayName = next;
      if (signedIn) {
        const profile = await cloudApi.updateMyProfile({ displayName: next });
        displayName = profile.displayName;
        const session = loadCloudSession();
        if (session) saveCloudSession({ ...session, user: profile });
      }
      onSavePrefs({ ...prefs, nickname: displayName });
      setNickname(displayName);
      setNicknameSaved(true);
    } catch (err) {
      setNicknameError(err instanceof Error ? err.message : "昵称保存失败，请稍后重试。");
    } finally {
      setNicknameSaving(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6 sm:px-6 sm:py-8">
      <header className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">个人设置</h1>
          <p className="mt-1 text-caption text-muted-foreground">管理个人资料、显示方式、对话与云端记忆</p>
        </div>
        <Button variant="outline" size="sm" onClick={onGoAccount} className="gap-1.5">
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          打开个人主页
        </Button>
      </header>

      <div className="grid min-w-0 gap-4 md:grid-cols-[152px_minmax(0,1fr)] md:gap-6">
        <nav
          aria-label="设置分组"
          className="flex gap-1 overflow-x-auto rounded-xl border border-border bg-card p-1 md:sticky md:top-6 md:self-start md:flex-col md:overflow-visible"
        >
          {SECTIONS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              aria-current={activeSection === id ? "location" : undefined}
              onClick={() => scrollToSection(id)}
              className={`flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:w-full ${
                activeSection === id
                  ? "bg-secondary text-foreground"
                  : "text-muted-foreground hover:bg-surface hover:text-foreground"
              }`}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {label}
            </button>
          ))}
        </nav>

        <div className="min-w-0 space-y-4">
          <SettingsSection
            id="profile"
            title="个人资料"
            description="云端账号信息由登录账号决定，网页端不提供公开社交资料。"
          >
            {signedIn ? (
              <div className="space-y-3">
                <div className="flex items-center gap-3 rounded-lg border border-border bg-surface/50 p-3">
                  <span className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-full bg-secondary text-body font-medium text-foreground">
                    {avatarPreview || sessionUser?.avatarUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={avatarPreview ?? sessionUser?.avatarUrl ?? ""}
                        alt="头像预览"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      (sessionUser?.displayName || "云").slice(0, 1).toUpperCase()
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-caption font-medium text-foreground">云端头像</p>
                    <p className="mt-0.5 text-caption text-muted-foreground">
                      PNG / JPEG / WebP / GIF，最大 8MB，保存后同步到其他设备。
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <input
                        ref={avatarInputRef}
                        type="file"
                        accept="image/png,image/jpeg,image/webp,image/gif"
                        className="sr-only"
                        onChange={(event) => {
                          const file = event.target.files?.[0];
                          event.target.value = "";
                          if (file) void saveAvatar(file);
                        }}
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={avatarSaving}
                        onClick={() => avatarInputRef.current?.click()}
                        className="h-8 gap-1.5"
                      >
                        {avatarSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                        {avatarSaving ? "上传中…" : "上传头像"}
                      </Button>
                      {(avatarPreview || sessionUser?.avatarUrl) && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={avatarSaving}
                          onClick={() => void clearAvatar()}
                          className="h-8"
                        >
                          移除
                        </Button>
                      )}
                    </div>
                    {avatarError && (
                      <p className="mt-1.5 text-caption text-[color:var(--danger-fg)]" role="alert">
                        {avatarError}
                      </p>
                    )}
                  </div>
                </div>
                <dl className="space-y-2.5 rounded-lg border border-border bg-surface/50 p-3 text-caption">
                  <div className="flex flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-4">
                    <dt className="w-20 shrink-0 text-muted-foreground">云端名称</dt>
                    <dd className="min-w-0 break-words font-medium text-foreground">{sessionUser?.displayName || "云端用户"}</dd>
                  </div>
                  <div className="flex flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-4">
                    <dt className="w-20 shrink-0 text-muted-foreground">{sessionUser?.email ? "邮箱" : "手机号"}</dt>
                    <dd className="min-w-0 break-all text-foreground-secondary">
                      {sessionUser?.email || sessionUser?.phone || "—"}
                    </dd>
                  </div>
                  <div className="flex flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-4">
                    <dt className="w-20 shrink-0 text-muted-foreground">验证状态</dt>
                    <dd>
                      {sessionUser?.emailVerified ? (
                        <Badge variant="success">邮箱已验证</Badge>
                      ) : sessionUser?.phoneVerified ? (
                        <Badge variant="success">手机已验证</Badge>
                      ) : (
                        <Badge variant="warning">未验证</Badge>
                      )}
                    </dd>
                  </div>
                </dl>
              </div>
            ) : (
              <div className="flex flex-col items-start gap-3 rounded-lg border border-border bg-surface/50 p-3 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-caption text-muted-foreground">登录后可查看云端名称、邮箱与验证状态。</p>
                <Button size="sm" variant="outline" onClick={onLogin} className="shrink-0">
                  登录 / 注册
                </Button>
              </div>
            )}

            <form
              className="mt-4 border-t border-border pt-4"
              onSubmit={(event) => {
                event.preventDefault();
                void saveNickname();
              }}
            >
              <label htmlFor="pref-nickname" className="text-caption font-medium text-foreground">
                {signedIn ? "云端昵称" : "本机昵称"}
              </label>
              <p className="mt-1 text-caption leading-5 text-muted-foreground">
                {signedIn
                  ? "用于云端账号与个人主页头像，保存后同步到其他设备。"
                  : "仅用于当前浏览器的个人主页头像展示；登录后可设置云端昵称。"}
              </p>
              <div className="mt-2.5 flex flex-col gap-2 sm:flex-row">
                <Input
                  id="pref-nickname"
                  value={nickname}
                  onChange={(event) => {
                    setNickname(event.target.value);
                    setNicknameSaved(false);
                    setNicknameError(null);
                  }}
                  placeholder={signedIn ? "输入云端昵称（1–64 个字符）" : "留空则使用邮箱首字母"}
                  maxLength={64}
                  autoComplete="nickname"
                  disabled={nicknameSaving}
                  aria-invalid={Boolean(nicknameError)}
                  className="h-9 max-w-sm"
                />
                <Button type="submit" size="sm" disabled={!nicknameDirty || nicknameSaving} className="h-9 shrink-0 gap-1.5">
                  {nicknameSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                  {nicknameSaving ? "保存中…" : "保存昵称"}
                </Button>
              </div>
              <div className="mt-2 min-h-[18px]" aria-live="polite">
                {nicknameSaved && !nicknameDirty && (
                  <span className="inline-flex items-center gap-1 text-caption text-[color:var(--success-fg)]">
                    <Check className="h-3 w-3" aria-hidden="true" />
                    已保存，个人主页立即更新
                  </span>
                )}
                {nicknameError && (
                  <span role="alert" className="text-caption text-[color:var(--danger-fg)]">
                    {nicknameError}
                  </span>
                )}
              </div>
            </form>
          </SettingsSection>

          <SettingsSection id="appearance" title="外观" description="主题与字号立即生效；字号仅缩放当前工作台。">
            <fieldset>
              <legend className="mb-2 text-caption font-medium text-foreground">主题</legend>
              <div className="grid grid-cols-3 gap-2">
                {THEMES.map(({ value, label, icon: Icon }) => {
                  const selected = prefs.theme === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => onSavePrefs({ ...prefs, theme: value })}
                      className={`flex h-9 items-center justify-center gap-1.5 rounded-lg border px-2 text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background ${
                        selected
                          ? "border-foreground/30 bg-secondary text-foreground"
                          : "border-border bg-background text-muted-foreground hover:bg-surface hover:text-foreground"
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span className="truncate">{label}</span>
                    </button>
                  );
                })}
              </div>
              <p className="mt-1.5 text-caption text-muted-foreground">
                {prefs.theme === "system" ? "跟随操作系统的浅色或深色外观。" : `当前固定使用${prefs.theme === "dark" ? "深色" : "浅色"}外观。`}
              </p>
            </fieldset>

            <fieldset className="mt-5 border-t border-border pt-4">
              <legend className="mb-2 text-caption font-medium text-foreground">界面字号</legend>
              <div className="grid grid-cols-3 gap-2">
                {FONT_SIZES.map(({ value, label, className }) => {
                  const selected = prefs.fontSize === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => onSavePrefs({ ...prefs, fontSize: value })}
                      className={`flex h-12 items-center justify-center gap-2 rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background ${
                        selected
                          ? "border-foreground/30 bg-secondary text-foreground"
                          : "border-border bg-background text-muted-foreground hover:bg-surface hover:text-foreground"
                      }`}
                    >
                      <span className={`${className} font-semibold`} aria-hidden="true">
                        A
                      </span>
                      <span className="text-caption font-medium">{label}</span>
                    </button>
                  );
                })}
              </div>
            </fieldset>
          </SettingsSection>

          <SettingsSection
            id="conversation"
            title="对话"
            description="选择输入框的发送方式；中文输入法组词期间的 Enter 不会发送消息。"
          >
            <fieldset>
              <legend className="mb-2 text-caption font-medium text-foreground">发送方式</legend>
              <div className="space-y-2">
                {SEND_SHORTCUTS.map((option) => {
                  const selected = prefs.sendShortcut === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => onSavePrefs({ ...prefs, sendShortcut: option.value })}
                      className={`flex w-full items-center gap-3 rounded-lg border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background ${
                        selected ? "border-foreground/30 bg-secondary/60" : "border-border bg-background hover:bg-surface"
                      }`}
                    >
                      <span
                        className={`grid h-4 w-4 shrink-0 place-items-center rounded-full border ${
                          selected ? "border-foreground" : "border-border-strong"
                        }`}
                        aria-hidden="true"
                      >
                        {selected && <span className="h-2 w-2 rounded-full bg-foreground" />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-body font-medium text-foreground">{option.title}</span>
                        <span className="mt-0.5 block text-caption text-muted-foreground">{option.description}</span>
                      </span>
                      <kbd className="hidden shrink-0 rounded-md border border-border bg-surface px-2 py-1 font-sans text-[11px] text-muted-foreground sm:block">
                        {option.keys}
                      </kbd>
                    </button>
                  );
                })}
              </div>
            </fieldset>
          </SettingsSection>

          <SettingsSection id="memory" title="云端记忆" description="同一账号的网页和手机云端对话共用。与桌面端本地记忆相互独立。">
            {signedIn && sessionUser?.id ? (
              <CloudMemorySettings key={sessionUser.id} owner={sessionUser.id} />
            ) : (
              <Button size="sm" variant="outline" onClick={onLogin}>登录后管理记忆</Button>
            )}
          </SettingsSection>

          <p className="px-1 pb-2 text-caption leading-5 text-muted-foreground">
            外观和发送快捷键只保存在当前浏览器，清除网站数据不会删除云端记忆。
          </p>
        </div>
      </div>
    </div>
  );
}
