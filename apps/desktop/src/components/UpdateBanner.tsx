import React, { useCallback, useEffect, useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { ArrowUpCircle, CheckCircle2, Loader2, RefreshCw, X } from "lucide-react";
import { t, useI18n } from "../lib/i18n";
import { loadPrefs } from "../lib/prefs";
import { daemonRpc } from "../lib/daemon-rpc";
import { computeTransferProgress, formatBytes, formatDuration } from "../lib/update-progress";

/** Tauri 壳内才走真实更新器；mock.html 预览走演示后端；纯 web 部署隐藏 */
const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const isMockPreview = typeof window !== "undefined" && window.location.pathname.includes("mock.html");

/** 「已是最新版本」结果的停留时长：到点自动收起，不长期占视线 */
const UPTODATE_MS = 3600;

type Phase = "idle" | "checking" | "uptodate" | "available" | "downloading" | "ready" | "error";
type UpdateWarning = "update.workActive" | "update.stateUnknown";

/** A failed or stale engine connection is not proof that work has stopped. */
export async function checkUpdateActivity(
  read = () => daemonRpc.request<{ updateBusy?: boolean }>("system.diagnostics", {})
): Promise<UpdateWarning | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      read(),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 3_000); })
    ]);
    if (result?.updateBusy === false) return null;
    return result?.updateBusy === true ? "update.workActive" : "update.stateUnknown";
  } catch {
    return "update.stateUnknown";
  } finally {
    clearTimeout(timer);
  }
}

interface UpdateLike {
  version: string;
  body?: string;
  close?: () => Promise<void>;
  downloadAndInstall: (onProgress: (done: number, total: number | null) => void) => Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 触发底层原生重启命令（由 Rust 侧等待旧进程退出并释放 macOS Dock 占用后再拉起新版） */
export async function requestDesktopRelaunch(
  call: (cmd: string) => Promise<void> = (cmd) => invoke<void>(cmd),
): Promise<void> {
  await call("relaunch_desktop_app");
}

/** 更新源在部分网络下不可达（GitHub Releases），把底层报错转成可读文案 */
function updateErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/sending request|dns|timed? ?out|connect|network/i.test(raw)) {
    return t("update.error.network");
  }
  return raw;
}

/** mock 预览演示后端：模拟检查到新版本与下载进度 */
const mockUpdate: UpdateLike = {
  version: "0.3.0",
  body: "演示更新包：群聊协作 + 应用内更新链路",
  async downloadAndInstall(onProgress) {
    onProgress(0, 24_000_000);
    for (let i = 0; i < 10; i++) {
      await sleep(140);
      onProgress((i + 1) * 2_400_000, 24_000_000);
    }
  }
};

/**
 * 更新提示卡片：启动静默检查（可关）或点击侧栏左下角「检查更新」按钮后，
 * 从主区左下角推出卡片 → 下载（带进度）→ 安装 → 一键重启完成更新。
 * 检查过程与结果都在卡片里反馈：检查中 / 已是最新 / 发现新版本 / 失败可重试。
 */
export function UpdateBanner() {
  // 语言切换时重渲染（卡片文案走 i18n）
  useI18n();
  const [phase, setPhase] = useState<Phase>("idle");
  const [manual, setManual] = useState(false);
  const [update, setUpdate] = useState<UpdateLike | null>(null);
  const [current, setCurrent] = useState("");
  const [percent, setPercent] = useState(0);
  const [transfer, setTransfer] = useState<{ done: number; total: number; speed: number; etaSeconds: number | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restartError, setRestartError] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [warning, setWarning] = useState<UpdateWarning | null>(null);
  const [checkingWork, setCheckingWork] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  /** 下载安装期间不允许重新触发检查，否则会丢掉正在进行的下载 */
  const installingRef = useRef(false);
  const restartingRef = useRef(false);

  useEffect(() => () => {
    void update?.close?.().catch(() => {});
  }, [update]);

  const doCheck = useCallback(async (manualCheck = false) => {
    if (!isTauri && !isMockPreview) return;
    if (installingRef.current || restartingRef.current) return;
    setManual(manualCheck);
    setWarning(null);
    setPhase("checking");
    setError(null);
    setRestartError(null);
    setDismissed(false);
    try {
      if (isMockPreview) {
        if (!manualCheck) {
          setPhase("idle");
          return;
        }
        // 演示后端：留一点等待时间，让「检查中」状态可见
        await sleep(420);
        setCurrent("0.2.30");
        setUpdate(mockUpdate);
        setPhase("available");
        return;
      }
      setCurrent(await getVersion());
      const found: Update | null = await check();
      if (found) {
        setUpdate({
          version: found.version,
          body: found.body,
          close: () => found.close(),
          downloadAndInstall(onProgress) {
            const progress = new Channel<[number, number | null]>();
            progress.onmessage = ([done, total]) => onProgress(done, total);
            return invoke<void>("install_desktop_update", { rid: found.rid, progress });
          }
        });
        setPhase("available");
      } else {
        setUpdate(null);
        // 手动检查要给出「已是最新」的反馈；启动静默检查没更新就什么也不显示
        setPhase(manualCheck ? "uptodate" : "idle");
      }
    } catch (err) {
      // 启动自动检查失败多半是断网/更新源不可达：静默跳过，不打扰使用；
      // 只有用户手动点「检查更新」时才把原因显示出来。
      if (!manualCheck) {
        setPhase("idle");
        return;
      }
      setError(updateErrorMessage(err));
      setPhase("error");
    }
  }, []);

  useEffect(() => {
    // 个性化设置可关闭启动自动检查；手动「检查更新」按钮不受影响
    if (loadPrefs().autoCheckUpdate) void doCheck();
    const onManual = () => void doCheck(true);
    window.addEventListener("myagent:check-update", onManual);
    return () => window.removeEventListener("myagent:check-update", onManual);
  }, [doCheck]);

  // 「已是最新版本」短暂展示后自动收起
  useEffect(() => {
    if (phase !== "uptodate") return;
    const timer = setTimeout(() => setPhase("idle"), UPTODATE_MS);
    return () => clearTimeout(timer);
  }, [phase]);

  const proceed = async (override: boolean) => {
    if (isMockPreview || (override && warning)) {
      setWarning(null);
      return true;
    }
    setCheckingWork(true);
    const next = await checkUpdateActivity();
    setCheckingWork(false);
    setWarning(next);
    return !next;
  };

  const install = async (override = false) => {
    if (!update || installingRef.current) return;
    installingRef.current = true;
    if (!await proceed(override)) {
      installingRef.current = false;
      return;
    }
    setPhase("downloading");
    setPercent(0);
    setTransfer(null);
    let startedAt = Date.now();
    try {
      await update.downloadAndInstall((done, total) => {
        if (done === 0) startedAt = Date.now();
        const progress = computeTransferProgress(done, total ?? 0, Date.now() - startedAt);
        setPercent(Math.min(99, progress.percent));
        setTransfer(total ? {
          done,
          total,
          speed: progress.speedBytesPerSecond,
          etaSeconds: progress.etaSeconds
        } : null);
      });
      setPercent(100);
      setTransfer(null);
      setPhase("ready");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase("error");
    } finally {
      installingRef.current = false;
    }
  };

  const restart = async (override = false) => {
    if (restartingRef.current) return;
    if (isMockPreview) {
      window.location.reload();
      return;
    }
    restartingRef.current = true;
    // Downloading can take minutes. Recheck even if installation was approved.
    if (!await proceed(override)) {
      restartingRef.current = false;
      return;
    }
    setRestarting(true);
    setRestartError(null);
    try {
      await requestDesktopRelaunch();
    } catch (err) {
      restartingRef.current = false;
      setRestarting(false);
      setRestartError(err instanceof Error ? err.message : String(err));
    }
  };

  // 静默检查（启动时）不显示「检查中」，避免每次启动都闪一下卡片
  const silentChecking = phase === "checking" && !manual;
  if ((!isTauri && !isMockPreview) || dismissed || phase === "idle" || silentChecking) return null;

  const primaryBtn =
    "flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-accent px-3 text-[12.5px] font-medium text-accent-contrast hover:opacity-90";
  const ghostBtn =
    "flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-subtle px-3 text-[12.5px] text-fg-muted hover:bg-hover hover:text-fg";

  return (
    <div
      role="status"
      aria-live="polite"
      className="thread-enter fixed bottom-3 left-[calc(var(--sidebar-w)_+_12px)] z-[120] w-[336px] max-w-[calc(100vw_-_var(--sidebar-w)_-_24px)] oc-popover p-3 text-fg"
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-px shrink-0" aria-hidden="true">
          {phase === "checking" && <Loader2 size={16} className="animate-spin text-fg-muted" />}
          {phase === "downloading" && <Loader2 size={16} className="animate-spin text-fg-muted" />}
          {phase === "available" && <ArrowUpCircle size={16} className="text-amber" />}
          {phase === "ready" && <CheckCircle2 size={16} className="text-green" />}
          {phase === "uptodate" && <CheckCircle2 size={16} className="text-green" />}
          {phase === "error" && <X size={16} className="text-red" />}
        </span>

        <div className="min-w-0 flex-1">
          {phase === "checking" && (
            <div className="text-[13px] font-medium">{t("update.checking")}</div>
          )}

          {phase === "available" && update && (
            <>
              <div className="text-[13px] font-semibold">
                {t("update.available", { version: update.version })}
              </div>
              {current && (
                <div className="mt-0.5 text-[12px] text-fg-muted">{t("update.current", { version: current })}</div>
              )}
              {update.body && (
                <div className="mt-1.5 line-clamp-3 text-[12px] leading-[1.55] break-words whitespace-pre-wrap text-fg-muted">
                  {update.body}
                </div>
              )}
              {warning && <p role="alert" className="mt-1.5 text-xs leading-5">{t(warning)}</p>}
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                <button type="button" className={primaryBtn} disabled={checkingWork} onClick={() => void install()}>
                  {warning ? t("update.checkActivity") : t("update.download")}
                </button>
                {warning && <button type="button" className={ghostBtn} disabled={checkingWork}
                  onClick={() => void install(true)}>{t("update.installAnyway")}</button>}
              </div>
            </>
          )}

          {phase === "downloading" && (
            <>
              <div className="text-[13px] font-medium">
                {t("update.downloading", { version: update?.version ?? "" })}
              </div>
              <div className="mt-2 flex items-center gap-2">
                <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-active">
                  <span
                    className="block h-full rounded-full bg-accent transition-[width] duration-200"
                    style={{ width: `${percent}%` }}
                  />
                </span>
                <span className="shrink-0 text-[11.5px] text-fg-faint">{percent}%</span>
              </div>
              {transfer && transfer.total > 0 && (
                <div className="mt-1.5 text-[11.5px] leading-[1.5] text-fg-faint">
                  {t("update.progress", {
                    done: formatBytes(transfer.done),
                    total: formatBytes(transfer.total),
                    speed: `${formatBytes(transfer.speed)}/s`,
                    eta: transfer.etaSeconds == null ? "—" : formatDuration(transfer.etaSeconds)
                  })}
                </div>
              )}
            </>
          )}

          {phase === "ready" && (
            <>
              <div className="text-[13px] font-semibold">{t("update.ready", { version: update?.version ?? "" })}</div>
              <div className="mt-0.5 text-[12px] text-fg-muted">{t("update.readyHint")}</div>
              {restartError && (
                <div className="mt-1 text-[12px] leading-[1.5] break-words text-red">{restartError}</div>
              )}
              {warning && <p role="alert" className="mt-1.5 text-xs leading-5">{t(warning)}</p>}
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  className={`${primaryBtn} disabled:opacity-60`}
                  disabled={restarting || checkingWork}
                  onClick={() => void restart()}
                >
                  {restarting ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                  {restarting ? t("update.restarting") : warning ? t("update.checkActivity") : t("update.restart")}
                </button>
                {warning && <button type="button" className={ghostBtn} disabled={checkingWork || restarting}
                  onClick={() => void restart(true)}>{t("update.restartAnyway")}</button>}
              </div>
            </>
          )}

          {phase === "uptodate" && (
            <>
              <div className="text-[13px] font-semibold">{t("update.uptodate")}</div>
              {current && (
                <div className="mt-0.5 text-[12px] text-fg-muted">{t("update.current", { version: current })}</div>
              )}
            </>
          )}

          {phase === "error" && (
            <>
              <div className="text-[13px] font-semibold">{t("update.error")}</div>
              <div className="mt-0.5 text-[12px] leading-[1.55] break-words text-fg-muted">{error}</div>
              <div className="mt-2.5 flex items-center gap-1.5">
                <button type="button" className={ghostBtn} onClick={() => void doCheck(true)}>
                  {t("update.retry")}
                </button>
              </div>
            </>
          )}
        </div>

        {phase !== "downloading" && !restarting && !checkingWork && (
          <button
            type="button"
            className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md text-fg-faint hover:bg-hover hover:text-fg"
            title={t("update.later")}
            aria-label={t("update.later")}
            onClick={() => setDismissed(true)}
          >
            <X size={13} />
          </button>
        )}
      </div>
    </div>
  );
}
