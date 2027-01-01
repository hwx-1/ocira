import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createUpdateController,
  UPDATE_APPLY_POLL_MS,
  type DesktopUpdateDeps,
  type UpdateLike,
  type UpdatePushEvent,
  type UpdateWarning
} from "./desktop-update";
import { zh } from "../locales/zh";

function fakeUpdate(version = "0.4.0", progressSteps = [50, 100]): UpdateLike {
  return {
    version,
    body: "notes",
    async downloadAndInstall(onProgress) {
      for (const percent of progressSteps) onProgress(percent, 100);
    }
  };
}

function makeDeps(overrides: Partial<DesktopUpdateDeps> = {}) {
  const marker = { value: null as string | null };
  const deps: DesktopUpdateDeps = {
    supported: () => true,
    mockPreview: () => false,
    getCurrentVersion: vi.fn(async () => "0.3.31"),
    findUpdate: vi.fn(async () => null),
    readBusy: vi.fn(async (): Promise<UpdateWarning | null> => null),
    relaunch: vi.fn(async () => {}),
    notify: vi.fn(async () => true),
    readMarker: () => marker.value,
    writeMarker: (version) => { marker.value = version; },
    now: () => Date.now(),
    ...overrides
  };
  return { deps, marker };
}

/** 让挂起的微任务（await 链）走完 */
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

describe("desktop auto update orchestration", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("下载完成后进入 ready 状态并发出带版本号的非阻塞提醒（无需用户点击确认）", async () => {
    const update = fakeUpdate("0.4.0");
    const { deps, marker } = makeDeps({ findUpdate: vi.fn(async () => update) });
    const ctrl = createUpdateController(deps);
    await ctrl.checkNow(false);
    await flush();

    expect(deps.findUpdate).toHaveBeenCalledTimes(1);
    expect(ctrl.getState().status).toBe("ready");
    expect(ctrl.getState().progress).toBe(100);
    expect(ctrl.getState().version).toBe("0.4.0");
    expect(deps.notify).toHaveBeenCalledWith(
      zh["update.readyToast.title"],
      expect.stringContaining("0.4.0")
    );
    // 空闲时自动应用：写标记并请求重启
    expect(deps.relaunch).toHaveBeenCalledTimes(1);
    expect(marker.value).toBe("0.4.0");
    ctrl.reset();
  });

  it("对话进行中不应用更新：挂起为 pendingApply，等空闲后才重启", async () => {
    vi.useFakeTimers();
    let busy: UpdateWarning | null = "update.workActive";
    const { deps, marker } = makeDeps({
      findUpdate: vi.fn(async () => fakeUpdate()),
      readBusy: vi.fn(async () => busy)
    });
    const ctrl = createUpdateController(deps, { applyPollMs: UPDATE_APPLY_POLL_MS });
    await ctrl.checkNow(false);
    await flush();

    // 已就绪，但绝不重启、不打断对话
    expect(ctrl.getState().status).toBe("ready");
    expect(ctrl.getState().pendingApply).toBe(true);
    expect(ctrl.getState().warning).toBe("update.workActive");
    expect(deps.relaunch).not.toHaveBeenCalled();
    expect(marker.value).toBeNull();

    // 对话仍在进行：轮询仍不重启
    await vi.advanceTimersByTimeAsync(UPDATE_APPLY_POLL_MS);
    expect(deps.relaunch).not.toHaveBeenCalled();

    // 对话结束、引擎空闲：自动应用
    busy = null;
    await vi.advanceTimersByTimeAsync(UPDATE_APPLY_POLL_MS);
    await flush();
    expect(deps.relaunch).toHaveBeenCalledTimes(1);
    expect(marker.value).toBe("0.4.0");
    expect(ctrl.getState().pendingApply).toBe(false);
    ctrl.reset();
  });

  it("引擎忙状态未知时同样不重启（宁严不松）", async () => {
    const { deps } = makeDeps({
      findUpdate: vi.fn(async () => fakeUpdate()),
      readBusy: vi.fn(async (): Promise<UpdateWarning | null> => "update.stateUnknown")
    });
    const ctrl = createUpdateController(deps, { applyPollMs: 60_000 });
    await ctrl.checkNow(false);
    await flush();
    expect(ctrl.getState().pendingApply).toBe(true);
    expect(ctrl.getState().warning).toBe("update.stateUnknown");
    expect(deps.relaunch).not.toHaveBeenCalled();
    const applying = ctrl.applyPending(false);
    expect(await applying).toBe("pending");
    expect(deps.relaunch).not.toHaveBeenCalled();
    ctrl.reset();
  });

  it("更新完成后启动应用：弹「已更新到 vX.Y.Z」提醒并清掉标记", async () => {
    const { deps, marker } = makeDeps({ getCurrentVersion: vi.fn(async () => "0.4.0") });
    marker.value = "0.4.0";
    const ctrl = createUpdateController(deps);
    await ctrl.announceLaunchedUpdate();
    await flush();

    expect(deps.notify).toHaveBeenCalledWith(
      expect.stringContaining("0.4.0"),
      zh["update.updatedToast.body"]
    );
    expect(ctrl.getState().updatedTo).toBe("0.4.0");
    expect(marker.value).toBeNull();
    ctrl.reset();
  });

  it("当前版本与标记不符时不误报更新完成", async () => {
    const { deps, marker } = makeDeps({ getCurrentVersion: vi.fn(async () => "0.3.31") });
    marker.value = "0.4.0";
    const ctrl = createUpdateController(deps);
    await ctrl.announceLaunchedUpdate();
    await ctrl.checkNow(false);
    await flush();
    expect(ctrl.getState().updatedTo).toBeNull();
    expect(deps.notify).not.toHaveBeenCalled();
    ctrl.reset();
  });

  it("检查失败不静默：给出可读错误状态", async () => {
    const { deps } = makeDeps({
      findUpdate: vi.fn(async () => { throw new Error("error sending request for url"); })
    });
    const ctrl = createUpdateController(deps);
    await ctrl.checkNow(false);
    expect(ctrl.getState().status).toBe("error");
    expect(ctrl.getState().error).toBe(zh["update.error.network"]);
    ctrl.reset();
  });

  it("重启失败时保留可读错误并回到可重试状态", async () => {
    const { deps, marker } = makeDeps({
      findUpdate: vi.fn(async () => fakeUpdate()),
      relaunch: vi.fn(async () => { throw new Error("helper handshake failed"); })
    });
    const ctrl = createUpdateController(deps);
    await ctrl.checkNow(false);
    await flush();
    expect(ctrl.getState().status).toBe("ready");
    expect(ctrl.getState().error).toBe("helper handshake failed");
    expect(marker.value).toBeNull();
    ctrl.reset();
  });

  it("已就绪后静默周期检查不会覆盖 ready 状态", async () => {
    const { deps } = makeDeps({
      findUpdate: vi.fn(async () => fakeUpdate()),
      readBusy: vi.fn(async (): Promise<UpdateWarning | null> => "update.workActive")
    });
    const ctrl = createUpdateController(deps);
    await ctrl.checkNow(false);
    await flush();
    await ctrl.checkNow(false);
    expect(ctrl.getState().status).toBe("ready");
    expect(deps.findUpdate).toHaveBeenCalledTimes(1);
    ctrl.reset();
  });
});

describe("desktop update push subscription (no polling)", () => {
  const host = globalThis as unknown as { window?: unknown };
  const stubWindow = () => {
    host.window = { addEventListener: () => {}, removeEventListener: () => {} };
  };
  afterEach(() => {
    delete host.window;
    vi.useRealTimers();
  });

  it("服务端推送新版本时触发一次检查并提示，同一版本事件不重复提示", async () => {
    stubWindow();
    const update = fakeUpdate("0.5.0");
    let pushed = false;
    const findUpdate = vi.fn(async () => (pushed ? update : null));
    const { deps } = makeDeps({ findUpdate });
    let emit: (event: UpdatePushEvent) => void = () => {};
    const unsubscribePush = vi.fn();
    deps.subscribePush = (listener) => { emit = listener; return unsubscribePush; };
    const ctrl = createUpdateController(deps);
    const stop = ctrl.start();
    await flush();
    // 启动时拉取一次（补漏），此时还没有新版本
    expect(findUpdate).toHaveBeenCalledTimes(1);
    expect(ctrl.getState().status).toBe("idle");

    pushed = true;
    emit({ type: "cloud.update.available", version: "0.5.0", publishedAt: 1000 });
    await flush();
    expect(findUpdate).toHaveBeenCalledTimes(2);
    expect(ctrl.getState().status).toBe("ready");
    expect(deps.notify).toHaveBeenCalledWith(
      zh["update.readyToast.title"],
      expect.stringContaining("0.5.0")
    );

    // 同一版本再次送达（重连快照 / 重复广播）：不重复检查与提醒
    emit({ type: "cloud.update.available", version: "0.5.0", publishedAt: 1000 });
    await flush();
    expect(findUpdate).toHaveBeenCalledTimes(2);
    expect(deps.notify).toHaveBeenCalledTimes(1);

    // 组件卸载：移除监听并取消订阅
    stop();
    expect(unsubscribePush).toHaveBeenCalledTimes(1);
    ctrl.reset();
  });

  it("断线重连成功后补拉一次，首次建连与断线事件不额外拉取", async () => {
    stubWindow();
    const findUpdate = vi.fn(async () => null);
    const { deps } = makeDeps({ findUpdate });
    let emit: (event: UpdatePushEvent) => void = () => {};
    deps.subscribePush = (listener) => { emit = listener; return () => {}; };
    const ctrl = createUpdateController(deps);
    const stop = ctrl.start();
    await flush();
    expect(findUpdate).toHaveBeenCalledTimes(1);

    emit({ type: "cloud.update.stream", state: "connected", reconnect: false });
    emit({ type: "cloud.update.stream", state: "disconnected", reconnect: false });
    await flush();
    expect(findUpdate).toHaveBeenCalledTimes(1);

    emit({ type: "cloud.update.stream", state: "connected", reconnect: true });
    await flush();
    expect(findUpdate).toHaveBeenCalledTimes(2);
    stop();
    ctrl.reset();
  });

  it("不再有定时轮询：时间流逝不会自动触发检查", async () => {
    stubWindow();
    vi.useFakeTimers();
    const findUpdate = vi.fn(async () => null);
    const { deps } = makeDeps({ findUpdate });
    deps.subscribePush = () => () => {};
    const ctrl = createUpdateController(deps);
    const stop = ctrl.start();
    await flush();
    expect(findUpdate).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(findUpdate).toHaveBeenCalledTimes(1);
    stop();
    ctrl.reset();
  });
});
