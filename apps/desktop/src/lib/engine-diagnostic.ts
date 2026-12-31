export type EngineDiagnostic = "sidecar_missing" | "spawn_failed" | "spawn_permission" | "handshake_timeout" | "handshake_invalid" | "process_exit" | "engine_locked" | "lock_unavailable" | "backup_failed" | "startup_failed";

const diagnoses: Record<EngineDiagnostic, { title: string; next: string }> = {
  backup_failed: { title: "备份未完成，迁移已停止", next: "请核对数据目录权限和可用空间后重试。不要删除原数据库或旧备份。" },
  startup_failed: { title: "本机引擎初始化失败", next: "请在引擎日志中核对失败阶段，再检查数据目录和当前安装版本。已暂停自动重启。" },
  sidecar_missing: { title: "安装包中的本机引擎不可用", next: "请确认安装包完整，或重新安装与当前系统架构匹配的官方版本。" },
  spawn_failed: { title: "系统未能启动本机引擎", next: "请核对安装版本和引擎日志；重试后若仍失败，先保留日志再修复安装。" },
  spawn_permission: { title: "系统拒绝启动本机引擎", next: "请核对系统安全或组织策略是否阻止了引擎。不需要关闭安全保护或额外授予管理员权限。" },
  handshake_timeout: { title: "引擎已启动，但就绪握手超时", next: "引擎可能仍在初始化，就绪后会自动连接。若长时间没有进展，请查看引擎日志，再重试连接。重试会重启引擎。" },
  handshake_invalid: { title: "引擎返回了不兼容的就绪响应", next: "请确认桌面应用和内置引擎来自同一个安装版本，再重新启动应用。" },
  engine_locked: { title: "本机已有引擎在使用数据目录", next: "请正常退出另一个 Ocira 窗口或你手动启动的引擎，然后重试。重试不会强制结束其他进程。" },
  lock_unavailable: { title: "引擎无法读取或创建数据目录锁", next: "请核对当前账号对数据目录的读写权限和磁盘空间。不要手动删除其他进程使用的锁。" },
  process_exit: { title: "本机引擎进程已退出", next: "先看退出码和引擎日志。重启引擎不会自动重做已经发出的写入操作。" }
};

export function normalizeEngineDiagnostic(input: unknown): EngineDiagnostic | undefined {
  return typeof input === "string" && Object.hasOwn(diagnoses, input) ? input as EngineDiagnostic : undefined;
}

export function engineDiagnosticText(input: unknown) {
  const key = normalizeEngineDiagnostic(input);
  return key ? diagnoses[key] : undefined;
}
