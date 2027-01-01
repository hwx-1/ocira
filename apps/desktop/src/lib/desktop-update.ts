/**
 * 桌面端自动更新编排：检查（启动 + 服务端推送 + 手动）→ 自动下载安装 → 就绪 →
 * 空闲时应用（不打断进行中的对话）→ 更新完成后提醒。
 *
 * 发现新版本靠云端实时推送（引擎代理 SSE 订阅后转成 daemon 事件，见 cloud.update.*）：
 * 不再有定时轮询；只有启动时与推送重连成功后各拉取一次以补漏。
 *
 * 这是「更新状态」的唯一来源：UpdateBanner 与侧栏账号栏的更新图标都订阅同一份状态。
 * - 安装/重启前一律以引擎的 updateBusy 为准（宁严不松）：忙或未知时挂起为 pendingApply，
 *   只轮询等待空闲，绝不重新加载窗口、绝不强杀进程。
 * - 重启前写入版本标记，下次启动发现已在运行新版本时，弹出「已更新到 vX.Y.Z」的非阻塞提醒。
 */

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { t } from "./i18n";
import { loadPrefs } from "./prefs";
import { daemonRpc } from "./daemon-rpc";
import { deliverDesktopNotification } from "./desktop-notifications";
import { computeTransferProgress } from "./update-progress";

export type UpdateStatus = "idle" | "checking" | "uptodate" | "available" | "downloading" | "ready" | "error";
export type UpdateWarning = "update.workActive" | "update.stateUnknown";

/** 处于 pendingApply 时检查「对话是否已结束」的间隔（与发现新版本的通道无关） */
export const UPDATE_APPLY_POLL_MS = 15_000;
/** 「已是最新版本」自动收起时长 */
export const UPDATE_UPTODATE_MS = 3_600;
/** 「已更新到 vX」提醒自动收起时长 */
export const UPDATE_NOTICE_MS = 10_000;
const BUSY_TIMEOUT_MS = 3_000;
/** 重启前写入、下次启动读取的版本标记 */
export const UPDATE_MARKER_KEY = "myagent.desktop.updated-to";

export interface UpdateTransfer {
  done: number;
  total: number;
  speed: number;
  etaSeconds: number | null;
}

export interface UpdateLike {
  version: string;
  body?: string;
  close?: () => Promise<void>;
  downloadAndInstall: (onProgress: (done: number, total: number | null) => void) => Promise<void>;
}

export interface DesktopUpdateState {
  /** 当前更新阶段；side bar 的环形图标即按此状态渲染 */
  status: UpdateStatus;
  /** 下载进度 0–100 */
  progress: number;
  /** 发现的新版本号（available/downloading/ready 时有效） */
  version: string | null;
  /** 当前运行的版本号 */
  currentVersion: string;
  /** 可读错误信息（检查 / 下载 / 重启失败） */
  error: string | null;
  /** 自动应用被暂停的原因（对话/任务进行中，或引擎状态未知） */
  warning: UpdateWarning | null;
  /** 更新已就绪但在等待空闲，尚未重启生效 */
  pendingApply: boolean;
  /** 已发出重启请求，正在等待壳层拉起新版本 */
  relaunching: boolean;
  /** 最近一次检查是否由用户手动触发 */
  manual: boolean;
  /** 用户已忽略当前卡片 */
  dismissed: boolean;
  /** 刚刚更新完成、当前运行的版本（启动后短暂存在，用于「已更新到 vX」提醒） */
  updatedTo: string | null;
  transfer: UpdateTransfer | null;
}

export type ApplyOutcome = "applied" | "pending" | "failed" | "idle";

/** A failed or stale engine connection is not proof that work has stopped. */
export async function checkUpdateActivity(
  read = () => daemonRpc.request<{ updateBusy?: boolean }>("system.diagnostics", {})
): Promise<UpdateWarning | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      read(),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), BUSY_TIMEOUT_MS); })
    ]);
    if (result?.updateBusy === false) return null;
    return result?.updateBusy === true ? "update.workActive" : "update.stateUnknown";
  } catch {
    return "update.stateUnknown";
  } finally {
    clearTimeout(timer);
  }
}

/** 触发底层原生重启命令（由 Rust 侧等待旧进程退出并释放 macOS Dock 占用后再拉起新版） */
export async function requestDesktopRelaunch(
  call: (cmd: string) => Promise<void> = (cmd) => invoke<void>(cmd),
): Promise<void> {
  await call("relaunch_desktop_app");
}

/** 更新源在部分网络下不可达（GitHub Releases），把底层报错转成可读文案 */
export function updateErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/sending request|dns|timed? ?out|connect|network/i.test(raw)) {
    return t("update.error.network");
  }
  return raw;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** mock 预览演示后端：模拟检查到新版本与下载进度 */
export const mockUpdate: UpdateLike = {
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

export interface DesktopUpdateDeps {
  supported(): boolean;
  mockPreview(): boolean;
  getCurrentVersion(): Promise<string>;
  findUpdate(manual: boolean): Promise<UpdateLike | null>;
  readBusy(): Promise<UpdateWarning | null>;
  relaunch(): Promise<void>;
  notify(title: string, body: string): Promise<boolean>;
  readMarker(): string | null;
  writeMarker(version: string | null): void;
  now(): number;
  /** 订阅服务端更新推送（引擎转发）；返回取消订阅函数 */
  subscribePush?(listener: (event: UpdatePushEvent) => void): () => void;
}

/** 引擎转发的更新推送事件：新版本敲门 + 连接状态（重连成功时补拉一次） */
export type UpdatePushEvent =
  | { type: "cloud.update.available"; version: string; publishedAt: number }
  | { type: "cloud.update.stream"; state: "connected" | "disconnected"; reconnect: boolean };

export interface UpdateController {
  getState(): DesktopUpdateState;
  subscribe(listener: () => void): () => void;
  /** 检查更新；检查到新版本时自动进入下载安装（无需用户确认） */
  checkNow(manual?: boolean): Promise<void>;
  /** 应用已就绪的更新（重启）。有对话进行中则挂起等待，force=true 表示用户明确选择「仍要重启」 */
  applyPending(force?: boolean): Promise<ApplyOutcome>;
  dismiss(): void;
  /** 启动时调用：若上次重启前写入了版本标记且当前版本正是它，则提醒「已更新到 vX.Y.Z」 */
  announceLaunchedUpdate(): Promise<void>;
  /** 启动自动更新编排（启动检查 + 服务端推送 + 手动事件），返回停止函数 */
  start(): () => void;
  /** 仅供测试：清空状态与定时器 */
  reset(): void;
}

const INITIAL_STATE: DesktopUpdateState = {
  status: "idle",
  progress: 0,
  version: null,
  currentVersion: "",
  error: null,
  warning: null,
  pendingApply: false,
  relaunching: false,
  manual: false,
  dismissed: false,
  updatedTo: null,
  transfer: null
};

export function createUpdateController(
  deps: DesktopUpdateDeps,
  options: { applyPollMs?: number } = {}
): UpdateController {
  const applyPollMs = options.applyPollMs ?? UPDATE_APPLY_POLL_MS;
  let state: DesktopUpdateState = { ...INITIAL_STATE };
  const listeners = new Set<() => void>();
  let handle: UpdateLike | null = null;
  let installing = false;
  let applying = false;
  let readyNotified = "";
  /** 已处理过的推送版本：同一个版本事件不重复触发检查与提醒 */
  let lastPushVersion = "";
  let applyTimer: ReturnType<typeof setTimeout> | undefined;
  let uptodateTimer: ReturnType<typeof setTimeout> | undefined;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;

  const emit = () => { for (const listener of [...listeners]) listener(); };
  const patch = (next: Partial<DesktopUpdateState>) => {
    state = { ...state, ...next };
    emit();
  };
  const clearTimers = () => {
    if (applyTimer) { clearTimeout(applyTimer); applyTimer = undefined; }
    if (uptodateTimer) { clearTimeout(uptodateTimer); uptodateTimer = undefined; }
    if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = undefined; }
  };

  /** 下载完成 → ready → 非阻塞提醒（系统通知；界面卡片由 status=ready 渲染）→ 尝试空闲即应用 */
  const announceReady = async (version: string) => {
    if (readyNotified === version) return;
    readyNotified = version;
    try {
      await deps.notify(
        t("update.readyToast.title"),
        t("update.readyToast.body", { version })
      );
    } catch { /* 通知不可用不影响更新流程 */ }
  };

  const applyPending = async (force = false): Promise<ApplyOutcome> => {
    if (applying) return "pending";
    if (state.status !== "ready") return "idle";
    if (applyTimer) { clearTimeout(applyTimer); applyTimer = undefined; }
    applying = true;
    try {
      if (!force) {
        // 权威忙判定：对话/任务进行中或状态未知时，只挂起等待，不重启、不刷新窗口
        const warning = await deps.readBusy();
        if (warning) {
          patch({ pendingApply: true, warning });
          if (!applyTimer) {
            applyTimer = setTimeout(() => {
              applyTimer = undefined;
              if (state.status === "ready") void applyPending(false);
            }, applyPollMs);
          }
          return "pending";
        }
      }
      patch({ pendingApply: false, warning: null, error: null });
      // 重启前写标记：新版本启动成功后据此提醒「已更新到 vX.Y.Z」
      deps.writeMarker(state.version);
      patch({ relaunching: true });
      try {
        await deps.relaunch();
        return "applied";
      } catch (err) {
        deps.writeMarker(null);
        patch({ relaunching: false, pendingApply: false, error: updateErrorMessage(err) });
        return "failed";
      }
    } finally {
      applying = false;
    }
  };

  const install = async (target: UpdateLike) => {
    if (installing) return;
    installing = true;
    patch({ status: "downloading", progress: 0, transfer: null, error: null, warning: null, pendingApply: false, relaunching: false });
    let startedAt = deps.now();
    try {
      await target.downloadAndInstall((done, total) => {
        if (done === 0) startedAt = deps.now();
        if (!total) {
          patch({ transfer: null });
          return;
        }
        const progress = computeTransferProgress(done, total, Math.max(0, deps.now() - startedAt));
        patch({
          progress: Math.min(99, progress.percent),
          transfer: {
            done,
            total,
            speed: progress.speedBytesPerSecond,
            etaSeconds: progress.etaSeconds
          }
        });
      });
      patch({ progress: 100, transfer: null, status: "ready" });
      // 就绪后不主动重启窗口：交给 applyPending 按对话是否进行中决定
      await announceReady(target.version);
      installing = false;
      void applyPending(false);
    } catch (err) {
      installing = false;
      patch({ status: "error", error: updateErrorMessage(err), transfer: null });
    }
  };

  const checkNow = async (manualCheck = false): Promise<void> => {
    if (!deps.supported()) return;
    if (installing || applying || state.status === "downloading") return;
    if (state.status === "ready" && !manualCheck) return;
    clearTimers();
    patch({ status: "checking", manual: manualCheck, error: null, warning: null, dismissed: false, updatedTo: null });
    try {
      const current = await deps.getCurrentVersion().catch(() => state.currentVersion);
      if (current) patch({ currentVersion: current });
      const found = await deps.findUpdate(manualCheck);
      if (!found) {
        if (handle) { void handle.close?.().catch(() => {}); handle = null; }
        if (manualCheck) {
          patch({ status: "uptodate", version: null, pendingApply: false });
          uptodateTimer = setTimeout(() => {
            uptodateTimer = undefined;
            if (state.status === "uptodate") patch({ status: "idle", manual: false });
          }, UPDATE_UPTODATE_MS);
        } else {
          patch({ status: "idle", manual: false });
        }
        return;
      }
      if (handle && handle !== found) void handle.close?.().catch(() => {});
      handle = found;
      patch({ status: "available", version: found.version, progress: 0, transfer: null });
      // 发现新版本即自动下载安装，无需用户点击确认
      await install(found);
    } catch (err) {
      // 不静默失败：任何检查错误都给出可读状态与文案
      patch({ status: "error", error: updateErrorMessage(err), manual: manualCheck });
    }
  };

  /** 启动后若发现「上次重启前记录了版本标记」且当前运行的正是该版本，则提醒已更新 */
  const announceCompletedUpdate = async () => {
    const marker = deps.readMarker();
    if (!marker) return;
    deps.writeMarker(null);
    let current = state.currentVersion;
    try { current = await deps.getCurrentVersion(); } catch { /* 版本不可读时不误报 */ }
    if (!current || current !== marker) return;
    patch({ currentVersion: current, updatedTo: marker, status: "idle", dismissed: false });
    try {
      await deps.notify(
        t("update.updatedToast.title", { version: marker }),
        t("update.updatedToast.body")
      );
    } catch { /* 通知不可用不影响界面提醒 */ }
    noticeTimer = setTimeout(() => {
      noticeTimer = undefined;
      if (state.updatedTo === marker) patch({ updatedTo: null });
    }, UPDATE_NOTICE_MS);
  };

  const dismiss = () => {
    clearTimers();
    patch({ dismissed: true });
    if (state.status === "uptodate") patch({ status: "idle", manual: false });
    if (state.updatedTo) patch({ updatedTo: null });
  };

  /** 服务端推送：新版本敲门只触发一次检查；重连成功后补拉一次以补漏 */
  const onPushEvent = (event: UpdatePushEvent) => {
    if (!loadPrefs().autoCheckUpdate) return;
    if (event.type === "cloud.update.stream") {
      // 首次建连由启动检查覆盖，只有断线重连成功后才需要补一次
      if (event.state === "connected" && event.reconnect) {
        if (state.status !== "checking") void checkNow(false);
      }
      return;
    }
    if (event.type !== "cloud.update.available") return;
    // 同一版本事件去重：重连快照与广播可能重复送达
    if (event.version === lastPushVersion) return;
    lastPushVersion = event.version;
    if (state.status === "checking") return; // 已有检查在途，不并发拉取
    void checkNow(false);
  };

  const start = (): (() => void) => {
    if (!deps.supported()) return () => {};
    void announceCompletedUpdate();
    // 启动时拉取一次；此后新版本由服务端推送通知，不再有定时轮询
    if (loadPrefs().autoCheckUpdate) void checkNow(false);
    const onManual = () => void checkNow(true);
    const stopPush = deps.subscribePush?.(onPushEvent);
    window.addEventListener("myagent:check-update", onManual);
    return () => {
      window.removeEventListener("myagent:check-update", onManual);
      stopPush?.();
    };
  };

  const reset = () => {
    clearTimers();
    state = { ...INITIAL_STATE };
    handle = null;
    installing = false;
    applying = false;
    readyNotified = "";
    lastPushVersion = "";
    emit();
  };

  return {
    getState: () => state,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    checkNow,
    applyPending,
    dismiss,
    announceLaunchedUpdate: announceCompletedUpdate,
    start,
    reset
  };
}

const isMockPreview = typeof window !== "undefined" && window.location.pathname.includes("mock.html");
const isTauriShell = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

const defaultDeps: DesktopUpdateDeps = {
  supported: () => isTauriShell() || isMockPreview,
  mockPreview: () => isMockPreview,
  getCurrentVersion: async () => {
    if (isMockPreview) return "0.2.29";
    return getVersion();
  },
  findUpdate: async (manual) => {
    if (isMockPreview) {
      if (!manual) return null;
      await sleep(420);
      return mockUpdate;
    }
    const found: Update | null = await check();
    if (!found) return null;
    return {
      version: found.version,
      body: found.body,
      close: () => found.close(),
      downloadAndInstall(onProgress) {
        const progress = new Channel<[number, number | null]>();
        progress.onmessage = ([done, total]) => onProgress(done, total);
        return invoke<void>("install_desktop_update", { rid: found.rid, progress });
      }
    };
  },
  readBusy: () => checkUpdateActivity(),
  relaunch: () => requestDesktopRelaunch(),
  notify: (title, body) => deliverDesktopNotification(title, body),
  readMarker: () => {
    try { return localStorage.getItem(UPDATE_MARKER_KEY); } catch { return null; }
  },
  writeMarker: (version) => {
    try {
      if (version) localStorage.setItem(UPDATE_MARKER_KEY, version);
      else localStorage.removeItem(UPDATE_MARKER_KEY);
    } catch { /* 存储不可用时只是少了下次启动的提醒 */ }
  },
  now: () => Date.now(),
  subscribePush: (listener) => {
    // 更新推送由本机引擎代理订阅（凭证只存在于引擎），桌面端只监听引擎转发的事件
    const off = daemonRpc.onEvent((event) => {
      if (event.type === "cloud.update.available" && typeof event.version === "string") {
        listener({
          type: "cloud.update.available",
          version: event.version,
          publishedAt: typeof event.publishedAt === "number" ? event.publishedAt : 0
        });
        return;
      }
      if (event.type === "cloud.update.stream") {
        listener({
          type: "cloud.update.stream",
          state: event.state === "connected" ? "connected" : "disconnected",
          reconnect: event.reconnect === true
        });
      }
    });
    // 通知引擎拉起 SSE 订阅；最后一个监听者卸载时会调 update.unwatch 断开
    void daemonRpc.request("update.watch", {}).catch(() => undefined);
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      off();
      void daemonRpc.request("update.unwatch", {}).catch(() => undefined);
    };
  }
};

/** 应用内单例控制器（UpdateBanner 与账号栏更新图标共用） */
export const desktopUpdate = createUpdateController(defaultDeps);

/** 多个组件同时订阅时只启动一套监听（引用计数） */
let autoUpdateRefs = 0;
let autoUpdateStop: (() => void) | undefined;
function startAutoUpdate(): () => void {
  autoUpdateRefs += 1;
  if (autoUpdateRefs === 1) autoUpdateStop = desktopUpdate.start();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    autoUpdateRefs -= 1;
    if (autoUpdateRefs === 0) {
      autoUpdateStop?.();
      autoUpdateStop = undefined;
    }
  };
}

export interface UseDesktopUpdateResult extends DesktopUpdateState {
  /** 手动触发检查更新（发现新版本会自动下载安装） */
  checkNow: (manual?: boolean) => Promise<void>;
  /** 应用已就绪的更新；对话/任务进行中会挂起为 pendingApply */
  applyPending: (force?: boolean) => Promise<ApplyOutcome>;
  dismiss: () => void;
  /** true 时才支持应用内更新（Tauri 壳或 mock 预览） */
  supported: boolean;
}

/** 订阅更新状态；组件挂载时确保自动更新编排已启动（幂等） */
export function useDesktopUpdate(): UseDesktopUpdateResult {
  const state = useSyncExternalStore(desktopUpdate.subscribe, desktopUpdate.getState, desktopUpdate.getState);
  useEffect(() => startAutoUpdate(), []);
  const checkNow = useCallback((manual = true) => desktopUpdate.checkNow(manual), []);
  const applyPending = useCallback((force = false) => desktopUpdate.applyPending(force), []);
  const dismiss = useCallback(() => desktopUpdate.dismiss(), []);
  return { ...state, checkNow, applyPending, dismiss, supported: defaultDeps.supported() };
}
