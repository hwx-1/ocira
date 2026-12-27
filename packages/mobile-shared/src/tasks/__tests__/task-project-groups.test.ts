import assert from "node:assert/strict";
import test from "node:test";
import { groupProjectTasks, matchesTaskFilter, taskProjectPath, taskRecency, taskRecencyLabel, type TaskProjectEntry } from "../task-project-groups";

const entry = (id: string, path: string, overrides: Partial<TaskProjectEntry> = {}): TaskProjectEntry => ({
  id, workspacePath: path, createdAt: 100, updatedAt: 500, ...overrides
});

test("项目按完整路径区分，同名不同目录不混合，较新对话排在前面", () => {
  const groups = groupProjectTasks([
    entry("1", "/work/ocira/", { lastConversationAt: 200 }),
    entry("3", "/personal/ocira", { lastConversationAt: 300 }),
    entry("2", "/work/ocira", { lastConversationAt: 250, updatedAt: 950 })
  ], "desktop", "paired", new Map([["/work/ocira", "工作项目"]]));
  assert.deepEqual(groups.map((group) => group.title), ["ocira", "工作项目"]);
  assert.deepEqual(groups.map((group) => group.latest.at), [300, 250]);
  assert.deepEqual(groups[1].tasks.map((item) => item.id), ["2", "1"]);
});

test("云历史按设备 ID 区分，同设备名和路径不能互相覆盖，也不与实时区共享折叠状态", () => {
  const cloud = groupProjectTasks([
    entry("1", "D:\\work\\project", { deviceId: "a", deviceName: "电脑" }),
    entry("1", "D:/work/project/", { deviceId: "b", deviceName: "电脑" }),
    entry("2", "D:/work/project/", { deviceId: "a", deviceName: "电脑" })
  ], "cloud", "");
  assert.equal(taskProjectPath("D:\\work\\project\\"), "D:/work/project");
  assert.equal(cloud.length, 2);
  assert.equal(cloud.find((group) => group.deviceId === "a")?.tasks.length, 2);
  assert.notEqual(groupProjectTasks([entry("1", "D:/work/project")], "desktop", "a")[0].key, cloud[0].key);
});

test("旧记录明确回退到最近活动，改名或归档时间不会顶替已知的对话时间", () => {
  const old = entry("legacy", "/project", { updatedAt: 1000 });
  const fresh = entry("new", "/project", { lastConversationAt: 200 });
  const [group] = groupProjectTasks([old, fresh], "desktop", "p");
  assert.deepEqual(group.latest, { at: 200, kind: "conversation" });
  assert.match(taskRecencyLabel(taskRecency(old)), /^最近活动/);
  assert.match(taskRecencyLabel(taskRecency(fresh)), /^最近对话/);
});

test("空路径记录收进未归类项目", () => {
  assert.equal(groupProjectTasks([entry("1", "")], "desktop", "p")[0].title, "未归类项目");
});

test("等待用户回答的任务属于进行中，已结束筛选不隐藏待处理项的真实状态", () => {
  for (const status of ["waiting_input", "running", "queued"] as const) {
    assert.equal(matchesTaskFilter(status, "running"), true);
    assert.equal(matchesTaskFilter(status, "done"), false);
    assert.equal(matchesTaskFilter(status, "archived"), true);
  }
  for (const status of ["completed", "failed", "cancelled", "interrupted"] as const) {
    assert.equal(matchesTaskFilter(status, "running"), false);
    assert.equal(matchesTaskFilter(status, "done"), true);
    assert.equal(matchesTaskFilter(status, "all"), true);
  }
});
