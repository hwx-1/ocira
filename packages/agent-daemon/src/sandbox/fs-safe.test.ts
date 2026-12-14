import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorkspaceTools, resolveSafePathInRoots } from "./fs-safe.js";

let base: string;
let primary: string;
let extra: string;
let outside: string;

beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "fs-safe-"));
  primary = path.join(base, "primary");
  extra = path.join(base, "extra");
  outside = path.join(base, "outside");
  for (const dir of [primary, extra, outside]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(primary, "a.txt"), "primary-a");
  fs.writeFileSync(path.join(extra, "b.txt"), "extra-b");
  fs.writeFileSync(path.join(outside, "secret.txt"), "top-secret");
});

afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

const roots = () => ({ primary, extra: [extra] });

describe("resolveSafePathInRoots", () => {
  it("相对路径落到主根", () => {
    const resolved = resolveSafePathInRoots(roots(), undefined, "a.txt");
    expect(resolved.root.role).toBe("primary");
    expect(resolved.fullPath).toBe(fs.realpathSync(path.join(primary, "a.txt")));
  });

  it("绝对路径落到附加根", () => {
    const resolved = resolveSafePathInRoots(roots(), undefined, path.join(extra, "b.txt"));
    expect(resolved.root.role).toBe("extra");
    expect(resolved.fullPath).toBe(fs.realpathSync(path.join(extra, "b.txt")));
  });

  it("root 参数按根名指定附加根", () => {
    const resolved = resolveSafePathInRoots(roots(), "extra", "b.txt");
    expect(resolved.root.role).toBe("extra");
    expect(resolved.fullPath).toBe(fs.realpathSync(path.join(extra, "b.txt")));
  });

  it("未知 root 报错并回列可用根目录", () => {
    expect(() => resolveSafePathInRoots(roots(), "nope", "a.txt")).toThrow(/未知的根目录/);
    // 模型常把子目录当 root 传进来，报错需带回可用根目录，便于它下一轮自我纠正
    expect(() => resolveSafePathInRoots(roots(), path.join(primary, "src"), "a.txt")).toThrow(/可用根目录/);
  });

  it("越界路径被拒绝", () => {
    expect(() => resolveSafePathInRoots(roots(), undefined, path.join(outside, "secret.txt"))).toThrow(/拒绝访问工作区之外的路径/);
    expect(() => resolveSafePathInRoots(roots(), undefined, "../outside/secret.txt")).toThrow(/拒绝访问工作区之外的路径/);
  });

  it("软链接逃逸被拒绝", () => {
    const link = path.join(primary, "escape");
    if (!fs.existsSync(link)) fs.symlinkSync(outside, link, "dir");
    expect(() => resolveSafePathInRoots(roots(), undefined, "escape/secret.txt")).toThrow(/拒绝访问工作区之外的路径/);
  });

  it("单根字符串入参保持旧行为", () => {
    const resolved = resolveSafePathInRoots(primary, undefined, "a.txt");
    expect(resolved.root.role).toBe("primary");
  });
});

describe("createWorkspaceTools 多根", () => {
  it("fs.readFile 可按 root 读取附加根文件", async () => {
    const tools = createWorkspaceTools(roots(), "task_test", async () => ({ approved: true }));
    const read = tools["fs.readFile"];
    const res = await read.execute!({ filePath: "b.txt", root: "extra" } as never, {} as never);
    expect(res).toMatchObject({ root: "extra", content: "extra-b" });
  });

  it("fs.listRoots 返回主根与附加根", async () => {
    const tools = createWorkspaceTools(roots(), "task_test", async () => ({ approved: true }));
    const res = await tools["fs.listRoots"].execute!({} as never, {} as never);
    expect(res).toMatchObject({
      roots: [
        { name: "primary", role: "primary" },
        { name: "extra", role: "extra" }
      ]
    });
  });

  it("附加根写入仍触发审批并带根标识", async () => {
    const approvals: { summary: string; payload: { rootPath?: string; rootName?: string; filePath: string } }[] = [];
    const tools = createWorkspaceTools(roots(), "task_test", async (req) => {
      approvals.push({ summary: req.summary, payload: req.payload });
      return { approved: true };
    });
    const res = await tools["fs.writeFile"].execute!(
      { filePath: "written.txt", newContent: "hello", reason: "测试", root: "extra" } as never,
      {} as never
    );
    expect(res).toMatchObject({ status: "applied", root: "extra" });
    expect(approvals).toHaveLength(1);
    expect(approvals[0].summary).toContain("[extra]");
    expect(approvals[0].payload.rootName).toBe("extra");
    expect(approvals[0].payload.rootPath).toBe(fs.realpathSync(extra));
    expect(fs.readFileSync(path.join(extra, "written.txt"), "utf8")).toBe("hello");
  });

  it("审批被拒绝时不落盘", async () => {
    const tools = createWorkspaceTools(roots(), "task_test", async () => ({ approved: false, feedback: "先别改" }));
    const res = await tools["fs.writeFile"].execute!(
      { filePath: "rejected.txt", newContent: "nope", reason: "测试" } as never,
      {} as never
    );
    expect(res).toMatchObject({ status: "rejected" });
    expect(fs.existsSync(path.join(primary, "rejected.txt"))).toBe(false);
  });

  it("fs.searchCode 兼容相对子目录并拒绝越界路径", async () => {
    const subDir = path.join(primary, "packages", "sub");
    fs.mkdirSync(subDir, { recursive: true });
    const tools = createWorkspaceTools(roots(), "task_test", async () => ({ approved: true }));
    const res = await tools["fs.searchCode"].execute!(
      { query: "primary-a", root: "packages/sub" } as never,
      {} as never
    );
    expect(res).toMatchObject({ root: "primary" });
    await expect(
      tools["fs.searchCode"].execute!({ query: "secret", root: "../outside" } as never, {} as never)
    ).rejects.toThrow(/拒绝访问工作区之外的路径/);
  });
});
