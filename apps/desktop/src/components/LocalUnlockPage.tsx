import React, { useState } from "react";
import { Eye, EyeOff, KeyRound, Loader2, Lock } from "lucide-react";

interface LocalUnlockPageProps {
  busy: boolean;
  error: string | null;
  onSubmit: (password: string) => void;
}

/** 本机引擎已设置访问密码时的解锁页（密码仅本机校验，scrypt 加盐存储） */
export function LocalUnlockPage({ busy, error, onSubmit }: LocalUnlockPageProps) {
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const displayError = localError ?? error;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (!password) {
      setLocalError("请输入访问密码");
      return;
    }
    onSubmit(password);
  };

  return (
    <div className="flex h-full flex-col items-center justify-center bg-surface px-4 py-6 text-center">
      <div className="w-[348px] max-w-full rounded-2xl border border-line bg-surface p-5.5 text-left shadow-[0_4px_24px_rgba(0,0,0,0.05)]">
        <div className="mb-1.5 flex items-center gap-2">
          <Lock size={16} className="shrink-0 text-fg-muted" />
          <span className="text-sm font-semibold text-fg">解锁本机引擎</span>
        </div>
        <p className="m-0 mb-3.5 text-xs leading-[1.6] text-fg-muted">
          本机 Agent 引擎已设置访问密码，输入后解锁并继续登录云端账号。
        </p>

        <form onSubmit={handleSubmit}>
          <div className="mb-3">
            <label className="mb-1.5 block text-xs text-fg-muted" htmlFor="myagent-password">
              访问密码
            </label>
            <div className="relative">
              <input
                id="myagent-password"
                type={showPassword ? "text" : "password"}
                className="w-full rounded-[10px] border border-line-strong bg-surface py-2 pr-9 pl-3 text-[13px] text-fg outline-none focus:border-fg-faint"
                value={password}
                autoFocus
                autoComplete="current-password"
                placeholder="请输入访问密码"
                onChange={(e) => {
                  setPassword(e.target.value);
                  setLocalError(null);
                }}
                disabled={busy}
              />
              <button
                type="button"
                tabIndex={-1}
                onClick={() => setShowPassword((v) => !v)}
                className="absolute top-1/2 right-2 flex -translate-y-1/2 p-0.5 text-fg-faint hover:text-fg"
                aria-label={showPassword ? "隐藏密码" : "显示密码"}
              >
                {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
            </div>
          </div>

          {displayError && (
            <div className="mb-3 rounded-lg border border-red/30 bg-red-bg px-2.5 py-2 text-xs leading-[1.5] text-red">
              {displayError}
            </div>
          )}

          <button
            type="submit"
            className="flex w-full items-center justify-center gap-2 rounded-full bg-accent px-3.5 py-2.5 text-[13px] font-semibold text-accent-contrast hover:opacity-90 disabled:opacity-60"
            disabled={busy}
          >
            {busy ? <Loader2 size={15} className="animate-spin" /> : <KeyRound size={15} />}
            <span>{busy ? "处理中..." : "解锁并继续"}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
