/**
 * Bot 定时自动化前置条件守卫（对标 Orca `automations create --precheck <cmd>`）。
 *
 * 在定时/一次性触发真正唤醒大模型前先执行低成本本机 Shell 预检：
 * - 退出码 0 → 继续唤醒模型执行；
 * - 非 0 / 超时 / 异常 → 零 Token 直接记录 `skipped_precheck`，不启动模型与工作树；
 * - 人工点击「立即运行」（`runNow`）按 Orca 约定跳过 precheck，方便测试或强制覆盖。
 */
import { execFile } from "node:child_process";

export const DEFAULT_PRECHECK_TIMEOUT_SEC = 60;
const MIN_PRECHECK_TIMEOUT_SEC = 5;
const MAX_PRECHECK_TIMEOUT_SEC = 300;
const PRECHECK_MAX_BUFFER_BYTES = 256 * 1024;

export interface PrecheckResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  reason?: string;
}

export function clampPrecheckTimeoutSec(value?: number | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_PRECHECK_TIMEOUT_SEC;
  return Math.max(MIN_PRECHECK_TIMEOUT_SEC, Math.min(MAX_PRECHECK_TIMEOUT_SEC, Math.round(value)));
}

export function runAutomationPrecheck(
  command: string,
  cwd: string | null | undefined,
  timeoutSec?: number | null
): Promise<PrecheckResult> {
  const trimmed = command.trim();
  if (!trimmed) return Promise.resolve({ ok: true, exitCode: 0, timedOut: false });

  const timeoutMs = clampPrecheckTimeoutSec(timeoutSec) * 1000;
  const isWin = process.platform === "win32";
  const shell = isWin ? (process.env.ComSpec || "cmd.exe") : "/bin/sh";
  const args = isWin ? ["/d", "/s", "/c", trimmed] : ["-c", trimmed];

  return new Promise((resolve) => {
    execFile(
      shell,
      args,
      {
        cwd: cwd || process.cwd(),
        timeout: timeoutMs,
        maxBuffer: PRECHECK_MAX_BUFFER_BYTES,
        windowsHide: true
      },
      (err, _stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, exitCode: 0, timedOut: false });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string };
        const timedOut = Boolean(execErr.killed && (execErr.signal === "SIGTERM" || execErr.signal === "SIGKILL"));
        const exitCode = typeof execErr.code === "number" ? execErr.code : null;
        const firstErrLine = (stderr || err.message || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? "";
        const reason = timedOut
          ? `precheck 超时（${Math.round(timeoutMs / 1000)}s），跳过本轮模型执行`
          : `precheck 未通过（exit=${exitCode ?? "err"}）${firstErrLine ? `：${firstErrLine.slice(0, 140)}` : ""}，跳过本轮模型执行`;
        resolve({ ok: false, exitCode, timedOut, reason });
      }
    );
  });
}
