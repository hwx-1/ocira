import { expect, it } from "vitest";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";

it("does not expose desktop delegation activity on the authenticated WebSocket route", async () => {
  const daemon = await startIsolatedDaemon();
  try {
    await expect(daemon.rpc("system.ping")).resolves.toMatchObject({ status: "alive" });
    await expect(daemon.rpc("task.delegation.read", { taskId: "task_local", boardTaskId: "bt_local" }))
      .rejects.toThrow("子 Agent 活动仅在本机桌面端可查看");
    await expect(daemon.rpc("task.delegation.stop", { taskId: "task_local", boardTaskId: "bt_local", attemptId: "attempt_known" }))
      .rejects.toThrow("子 Agent 停止操作仅限本机桌面端");
    await expect(daemon.rpc("task.delegation.steer", { taskId: "task_local", boardTaskId: "bt_local", attemptId: "attempt_known",
      requestId: "0db62d66-7293-435d-8221-ae06c6a319d5", text: "not available remotely" }))
      .rejects.toThrow("子 Agent 追加指令仅限本机桌面端");
  } finally {
    await daemon.stop();
  }
}, 25_000);
