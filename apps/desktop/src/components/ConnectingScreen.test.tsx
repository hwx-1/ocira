import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ConnectingScreen } from "./ConnectingScreen";
import type { ConnectionDetail } from "../lib/daemon-rpc";

const markup = (detail: ConnectionDetail, offline = true) => renderToStaticMarkup(
  <ConnectingScreen offline={offline} detail={detail} onRetry={vi.fn()} onLoadLogs={async () => []} />
);

describe("engine connection screen", () => {
  it("explains slow memory upgrades without offering to restart a busy engine", () => {
    const html = markup({ state: "connecting", memoryMigration: true }, false);
    expect(html).toContain("正在升级本地记忆索引");
    expect(html).toContain("保持应用打开");
    expect(html).not.toContain("通常只需几秒钟");
    expect(html).not.toContain("重试连接");
  });
  it.each(["connecting", "restarting"] as const)("shows workspace recovery while %s without suggesting a retry", state => {
    const html = markup({ state, attempt: 1, maxAttempts: 5, workspaceRecovery: true }, false);
    expect(html).toContain("正在恢复任务工作区");
    expect(html).toContain("保持应用打开");
    expect(html).not.toContain("通常只需几秒钟");
    expect(html).not.toContain("自动重启");
    expect(html).not.toContain("重试连接");
    expect(html).not.toContain("引擎日志");
  });
  it("shows why a permission failure is different from a stalled handshake", () => {
    const denied = markup({ state: "failed", diagnostic: "spawn_permission" });
    const timedOut = markup({ state: "failed", diagnostic: "handshake_timeout" });
    expect(denied).toContain("系统拒绝启动本机引擎");
    expect(timedOut).toContain("引擎已启动，但就绪握手超时");
    expect(timedOut).toContain("就绪后会自动连接");
    expect(timedOut).toContain("重试会重启引擎");
    expect(timedOut).toContain("重试连接");
    expect(timedOut).toContain("查看引擎日志");
    expect(timedOut).toContain('aria-expanded="false"');
    expect(timedOut).not.toContain("管理员权限");
  });
  it("stops on a failed backup and shows only the fixed recovery hint", () => {
    const failed = markup({ state: "failed", diagnostic: "backup_failed", reason: "PRIVATE/config", exitCode: 73 });
    expect(failed).toContain("备份未完成，迁移已停止");
    expect(failed).toContain("数据目录权限");
    expect(failed).toContain("重试连接");
    expect(failed).not.toContain("PRIVATE");
    expect(failed).not.toContain("正在自动重启");
  });
  it("offers logs and retry, not forced recovery when another process owns the lock", () => {
    const occupied = markup({ state: "failed", diagnostic: "engine_locked", exitCode: 1 });
    expect(occupied).toContain("本机已有引擎在使用数据目录");
    expect(occupied).toContain("查看引擎日志");
    expect(occupied).toContain("重试连接");
    expect(occupied).toContain("退出码：");
    expect(occupied).not.toContain("清理残留并重启");
  });
});
