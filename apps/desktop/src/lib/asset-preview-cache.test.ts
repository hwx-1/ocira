import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("./daemon-rpc", () => ({ daemonRpc: { request } }));

import {
  ASSET_PREVIEW_MAX_ENTRIES,
  assetPreviewCacheSize,
  assetPreviewKey,
  clearAssetPreviewCache,
  peekAssetPreview,
  requestAssetPreview
} from "./asset-preview-cache";

const DATA_URL = "data:image/png;base64,AAAA";

describe("asset-preview-cache", () => {
  beforeEach(() => {
    request.mockReset();
    clearAssetPreviewCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    clearAssetPreviewCache();
  });

  it("缓存键带体积：同一路径但体积不同算两份（素材被重写后重新读取）", () => {
    expect(assetPreviewKey("/p/logo.png", 96)).toBe("/p/logo.png#96");
    expect(assetPreviewKey("/p/logo.png")).toBe("/p/logo.png");
    expect(assetPreviewKey("  ")).toBe("");
  });

  it("同一张图的并发读取只发一次 fs.read，并把结果写进缓存", async () => {
    let release: (value: unknown) => void = () => undefined;
    request.mockReturnValue(new Promise((resolve) => {
      release = resolve;
    }));

    const first = requestAssetPreview("/p/logo.png", { bytes: 96 });
    const second = requestAssetPreview("/p/logo.png", { bytes: 96 });

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("fs.read", { path: "/p/logo.png", encoding: "base64" });
    // 读取中：标记 loading，且不重复发起请求
    expect(peekAssetPreview("/p/logo.png", 96)?.loading).toBe(true);
    expect(second).toBe(first);

    release({ path: "/p/logo.png", dataUrl: DATA_URL });
    await first;
    await second;

    expect(request).toHaveBeenCalledTimes(1);
    expect(peekAssetPreview("/p/logo.png", 96)).toMatchObject({
      dataUrl: DATA_URL,
      loading: false
    });
  });

  it("命中缓存后不再请求；force 才重新读取", async () => {
    request.mockResolvedValue({ path: "/p/logo.png", dataUrl: DATA_URL });
    await requestAssetPreview("/p/logo.png", { bytes: 96 });
    await requestAssetPreview("/p/logo.png", { bytes: 96 });
    expect(request).toHaveBeenCalledTimes(1);

    await requestAssetPreview("/p/logo.png", { bytes: 96, force: true });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("体积变化（文件被重写）会视为新的缓存条目重新读取", async () => {
    request.mockResolvedValue({ path: "/p/logo.png", dataUrl: DATA_URL });
    await requestAssetPreview("/p/logo.png", { bytes: 96 });
    await requestAssetPreview("/p/logo.png", { bytes: 128 });
    expect(request).toHaveBeenCalledTimes(2);
    expect(assetPreviewCacheSize()).toBe(2);
  });

  it("daemon 没有返回 dataUrl 时缓存错误文案，不反复重试", async () => {
    request.mockResolvedValue({ path: "/p/logo.png", content: "", size: 0 });
    await requestAssetPreview("/p/logo.png", { bytes: 96 });
    await requestAssetPreview("/p/logo.png", { bytes: 96 });

    expect(request).toHaveBeenCalledTimes(1);
    expect(peekAssetPreview("/p/logo.png", 96)).toMatchObject({
      error: "这个文件无法预览，点击打开",
      loading: false
    });
    expect(peekAssetPreview("/p/logo.png", 96)?.dataUrl).toBeUndefined();
  });

  it("RPC 抛错时把原因写进缓存，且不会抛出未捕获异常", async () => {
    request.mockRejectedValue(new Error("文件超过 8MB 上限"));
    await expect(requestAssetPreview("/p/big.png", { bytes: 9_000_000 })).resolves.toBeUndefined();
    expect(peekAssetPreview("/p/big.png", 9_000_000)).toMatchObject({
      error: "文件超过 8MB 上限",
      loading: false
    });

    // 用户点「重试」：force 忽略失败结果重新读取
    request.mockResolvedValue({ path: "/p/big.png", dataUrl: DATA_URL });
    await requestAssetPreview("/p/big.png", { bytes: 9_000_000, force: true });
    expect(peekAssetPreview("/p/big.png", 9_000_000)?.dataUrl).toBe(DATA_URL);
    expect(peekAssetPreview("/p/big.png", 9_000_000)?.error).toBeUndefined();
  });

  it("条目数超出上限时按最久未使用淘汰，最近用过的保留", async () => {
    vi.useFakeTimers();
    request.mockImplementation(async (method: string, params: { path: string }) => ({
      path: params.path,
      dataUrl: DATA_URL
    }));

    for (let i = 0; i < ASSET_PREVIEW_MAX_ENTRIES; i += 1) {
      await requestAssetPreview(`/p/a${i}.png`, { bytes: 1 });
      vi.advanceTimersByTime(10);
    }
    expect(assetPreviewCacheSize()).toBe(ASSET_PREVIEW_MAX_ENTRIES);

    // 重新访问第 0 条（命中缓存，刷新 LRU 时间戳）
    await requestAssetPreview("/p/a0.png", { bytes: 1 });
    vi.advanceTimersByTime(10);

    // 再新增一条 → 淘汰最久未使用的第 1 条，第 0 条因为刚被访问过而保留
    await requestAssetPreview("/p/new.png", { bytes: 1 });

    expect(assetPreviewCacheSize()).toBe(ASSET_PREVIEW_MAX_ENTRIES);
    expect(peekAssetPreview("/p/a0.png", 1)?.dataUrl).toBe(DATA_URL);
    expect(peekAssetPreview("/p/a1.png", 1)).toBeUndefined();
    expect(peekAssetPreview("/p/new.png", 1)?.dataUrl).toBe(DATA_URL);
  });

  it("清空缓存后重新读取", async () => {
    request.mockResolvedValue({ path: "/p/logo.png", dataUrl: DATA_URL });
    await requestAssetPreview("/p/logo.png", { bytes: 96 });
    expect(assetPreviewCacheSize()).toBe(1);

    clearAssetPreviewCache();
    expect(assetPreviewCacheSize()).toBe(0);
    expect(peekAssetPreview("/p/logo.png", 96)).toBeUndefined();

    await requestAssetPreview("/p/logo.png", { bytes: 96 });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("空路径直接忽略，不发请求", async () => {
    await requestAssetPreview("", { bytes: 1 });
    await requestAssetPreview("   ", { bytes: 1 });
    expect(request).not.toHaveBeenCalled();
    expect(assetPreviewCacheSize()).toBe(0);
  });
});
