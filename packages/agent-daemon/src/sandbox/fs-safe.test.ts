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

  it("越界路径被拒绝，并在报错里回列可用根目录", () => {
    expect(() => resolveSafePathInRoots(roots(), undefined, path.join(outside, "secret.txt"))).toThrow(/拒绝访问工作区之外的路径/);
    expect(() => resolveSafePathInRoots(roots(), undefined, "../outside/secret.txt")).toThrow(/拒绝访问工作区之外的路径/);
    // 报错需带可用根目录，模型才能下一轮自我纠正，而不是反复猜同一路径
    expect(() => resolveSafePathInRoots(roots(), undefined, path.join(outside, "secret.txt"))).toThrow(/可用根目录/);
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

  it("未知 root 作为工具错误回传，不猜测目标目录，也不放宽越界限制", async () => {
    const tools = createWorkspaceTools(roots(), "task_test", async () => { throw new Error("不应进入审批"); });
    const read = tools["fs.readFile"];
    const result = await read.execute!({ root: outside, filePath: "secret.txt" }, {} as never);
    expect(result).toMatchObject({ error: expect.stringContaining("fs.listRoots") });
    expect(result).not.toHaveProperty("content");
    await expect(read.execute!({ filePath: "../outside/secret.txt" }, {} as never)).rejects.toThrow(/拒绝访问/);
    const write = await tools["fs.writeFile"].execute!({ root: outside, filePath: "a.txt", newContent: "bad", reason: "test" }, {} as never);
    expect(write).toMatchObject({ error: expect.stringContaining("未知的根目录") });
    expect(fs.readFileSync(path.join(primary, "a.txt"), "utf8")).toBe("primary-a");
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

  it("fs.readFile 支持行号分段读取大文件并提示下一页", async () => {
    const bigLines = Array.from({ length: 120 }, (_, i) => `line-${i + 1}: ${"x".repeat(300)}`);
    fs.writeFileSync(path.join(primary, "big.txt"), bigLines.join("\n"));
    const tools = createWorkspaceTools(roots(), "task_test", async () => ({ approved: true }));
    const first = await tools["fs.readFile"].execute!({ filePath: "big.txt" } as never, {} as never) as Record<string, unknown>;
    expect(first.totalLines).toBe(120);
    expect(first.truncated).toBe(true);
    expect(String(first.nextHint)).toContain("startLine:");

    const page = await tools["fs.readFile"].execute!(
      { filePath: "big.txt", startLine: 105, endLine: 110 } as never,
      {} as never
    ) as Record<string, unknown>;
    expect(page.startLine).toBe(105);
    expect(page.endLine).toBe(110);
    expect(String(page.content)).toContain("105: line-105:");
    expect(String(page.content)).toContain("110: line-110:");
    expect(String(page.content)).not.toContain("104: line-104:");
  });

  it("fs.editFile 支持精准单处与多处原子修改，并在匹配失败时返回可自纠错误", async () => {
    const target = path.join(primary, "editable.ts");
    fs.writeFileSync(target, "const a = 1;\nconst b = 2;\nconst c = 3;\n");
    const approvals: Array<{ summary: string; payload: { unifiedDiff: string } }> = [];
    const tools = createWorkspaceTools(roots(), "task_test", async (req) => {
      approvals.push({ summary: req.summary, payload: { unifiedDiff: req.payload.unifiedDiff } });
      return { approved: true };
    });

    const missing = await tools["fs.editFile"].execute!(
      { filePath: "editable.ts", oldText: "const z = 9;", newText: "const z = 10;", reason: "miss" } as never,
      {} as never
    );
    expect(missing).toMatchObject({ error: expect.stringContaining("未找到匹配") });
    expect(approvals).toHaveLength(0);

    const applied = await tools["fs.editFile"].execute!(
      {
        filePath: "editable.ts",
        edits: [
          { oldText: "const a = 1;", newText: "const a = 10;" },
          { oldText: "const c = 3;", newText: "const c = 30;" }
        ],
        reason: "update constants"
      } as never,
      {} as never
    );
    expect(applied).toMatchObject({ status: "applied", editsApplied: 2 });
    expect(approvals).toHaveLength(1);
    expect(approvals[0].payload.unifiedDiff).toContain("-const a = 1;");
    expect(approvals[0].payload.unifiedDiff).toContain("+const c = 30;");
    expect(fs.readFileSync(target, "utf8")).toBe("const a = 10;\nconst b = 2;\nconst c = 30;\n");
  });

  it("fs.writeAsset 把 SVG / base64 / data URL 素材真实写入项目并嗅探纠正 MIME", async () => {
    const approvals: Array<{ summary: string; payload: { unifiedDiff: string } }> = [];
    const tools = createWorkspaceTools(roots(), "task_test", async (req) => {
      approvals.push({ summary: req.summary, payload: { unifiedDiff: req.payload.unifiedDiff } });
      return { approved: true };
    });
    const svg = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 4 4\"><rect width=\"4\" height=\"4\"/></svg>";

    const textResult = await tools["fs.writeAsset"].execute!(
      { filePath: "assets/logo.svg", text: svg, reason: "生成 logo" } as never,
      {} as never
    );
    expect(textResult).toMatchObject({ status: "applied", filePath: "assets/logo.svg", mimeType: "image/svg+xml" });
    expect(fs.readFileSync(path.join(primary, "assets", "logo.svg"), "utf8")).toBe(svg);

    // 声明成 image/jpeg 但内容是 PNG：按魔数纠正为 image/png
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from("payload")
    ]);
    const base64Result = await tools["fs.writeAsset"].execute!(
      { filePath: "assets/icon.png", base64: png.toString("base64"), mimeType: "image/jpeg", reason: "生成图标" } as never,
      {} as never
    );
    expect(base64Result).toMatchObject({ status: "applied", mimeType: "image/png", bytes: png.length });
    expect(fs.readFileSync(path.join(primary, "assets", "icon.png")).equals(png)).toBe(true);

    const dataUrlResult = await tools["fs.writeAsset"].execute!(
      {
        filePath: "assets/from-dataurl.png",
        dataUrl: `data:image/png;base64,${png.toString("base64")}`,
        reason: "data URL"
      } as never,
      {} as never
    );
    expect(dataUrlResult).toMatchObject({ status: "applied", mimeType: "image/png" });
    expect(approvals).toHaveLength(3);
    expect(approvals[0].summary).toContain("assets/logo.svg");
    expect(approvals[0].payload.unifiedDiff).toContain("image/svg+xml");

    const empty = await tools["fs.writeAsset"].execute!(
      { filePath: "assets/empty.png", reason: "空内容" } as never,
      {} as never
    );
    expect(empty).toMatchObject({ error: expect.stringContaining("text / base64 / dataUrl") });
    expect(approvals).toHaveLength(3);

    const denied = createWorkspaceTools(roots(), "task_test", async () => ({ approved: false }));
    const rejected = await denied["fs.writeAsset"].execute!(
      { filePath: "assets/denied.svg", text: svg, reason: "被拒绝" } as never,
      {} as never
    );
    expect(rejected).toMatchObject({ status: "rejected" });
    expect(fs.existsSync(path.join(primary, "assets", "denied.svg"))).toBe(false);
  });

  it("fs.listDir 跳过 node_modules 并返回清晰目录树，fs.searchCode 在非 Git 目录可检索", async () => {
    fs.mkdirSync(path.join(primary, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(primary, "node_modules", "pkg", "ignored.ts"), "SEARCH_TARGET_TOKEN");
    fs.mkdirSync(path.join(primary, "src"), { recursive: true });
    fs.writeFileSync(path.join(primary, "src", "feature.ts"), "export const flag = 'SEARCH_TARGET_TOKEN';\n");
    const tools = createWorkspaceTools(roots(), "task_test", async () => ({ approved: true }));

    const listed = await tools["fs.listDir"].execute!({ maxDepth: 2 } as never, {} as never) as { entries: Array<{ path: string }> };
    expect(listed.entries.some((e) => e.path === "src/feature.ts")).toBe(true);
    expect(listed.entries.some((e) => e.path.includes("node_modules"))).toBe(false);

    const searched = await tools["fs.searchCode"].execute!(
      { query: "SEARCH_TARGET_TOKEN", filePattern: "*.ts" } as never,
      {} as never
    ) as { matches: string };
    expect(searched.matches).toContain("src/feature.ts:1:");
    expect(searched.matches).not.toContain("node_modules");
  });
});

/**
 * 工作树隔离任务：主目录是工作树（.git/myagent-worktrees/<taskId>），
 * 源仓库主工作区作为「只读参考根」暴露，让模型能读到用户当前（含未提交）的代码。
 */
describe("createWorkspaceTools 只读参考根（工作树的源仓库）", () => {
  let tmpBase: string;
  let repo: string;
  let worktree: string;

  beforeAll(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "fs-safe-ref-"));
    repo = path.join(tmpBase, "repo");
    worktree = path.join(repo, ".git", "myagent-worktrees", "task_x");
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(repo, "main-only.ts"), "export const local = '主工作区未提交改动';\n");
    fs.writeFileSync(path.join(worktree, "task.ts"), "export const task = 1;\n");
  });

  afterAll(() => {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  const refRoots = () => ({ primary: worktree, extra: [], reference: [repo] });
  const noApproval = async () => {
    throw new Error("不应进入审批");
  };

  it("绝对路径可读取参考根（主工作区）里的当前代码，并可检索", async () => {
    const tools = createWorkspaceTools(refRoots(), "task_test", noApproval);
    const read = await tools["fs.readFile"].execute!(
      { filePath: path.join(repo, "main-only.ts") } as never,
      {} as never
    ) as { root: string; content: string };
    expect(read.root).toBe("repo");
    expect(read.content).toContain("主工作区未提交改动");

    // 主目录仍是工作树：相对路径不会被参考根抢走
    const inWorktree = await tools["fs.readFile"].execute!({ filePath: "task.ts" } as never, {} as never) as { root: string; content: string };
    expect(inWorktree.root).toBe("task_x");
    expect(inWorktree.content).toContain("task = 1");

    // 工作树的绝对路径也仍归主目录（最长前缀匹配），不会被降级成只读
    const absoluteWorktree = await tools["fs.readFile"].execute!(
      { filePath: path.join(worktree, "task.ts") } as never,
      {} as never
    ) as { root: string };
    expect(absoluteWorktree.root).toBe("task_x");

    const searched = await tools["fs.searchCode"].execute!(
      { query: "主工作区未提交改动", root: repo } as never,
      {} as never
    ) as { matches: string };
    expect(searched.matches).toContain("main-only.ts:1:");
  });

  it("参考根禁止写入，且不会进入审批流程；主目录写入不受影响", async () => {
    const tools = createWorkspaceTools(refRoots(), "task_test", noApproval);
    const write = await tools["fs.writeFile"].execute!(
      { filePath: path.join(repo, "main-only.ts"), newContent: "hack", reason: "改主工作区" } as never,
      {} as never
    );
    expect(write).toMatchObject({ error: expect.stringContaining("只读参考根") });
    expect(fs.readFileSync(path.join(repo, "main-only.ts"), "utf8")).toContain("主工作区未提交改动");

    const edit = await tools["fs.editFile"].execute!(
      { filePath: path.join(repo, "main-only.ts"), oldText: "主工作区未提交改动", newText: "x", reason: "改主工作区" } as never,
      {} as never
    );
    expect(edit).toMatchObject({ error: expect.stringContaining("只读参考根") });

    const asset = await tools["fs.writeAsset"].execute!(
      { filePath: path.join(repo, "logo.svg"), text: "<svg/>", reason: "写主工作区" } as never,
      {} as never
    );
    expect(asset).toMatchObject({ error: expect.stringContaining("只读参考根") });

    const writable = createWorkspaceTools(refRoots(), "task_test", async () => ({ approved: true }));
    const applied = await writable["fs.writeFile"].execute!(
      { filePath: "new.ts", newContent: "export {};\n", reason: "写主目录" } as never,
      {} as never
    );
    expect(applied).toMatchObject({ status: "applied", root: "task_x" });
    expect(fs.existsSync(path.join(worktree, "new.ts"))).toBe(true);
  });

  it("fs.listRoots 标出只读参考根及其可写性", async () => {
    const tools = createWorkspaceTools(refRoots(), "task_test", noApproval);
    const res = await tools["fs.listRoots"].execute!({} as never, {} as never) as {
      roots: Array<{ name: string; role: string; writable: boolean }>;
    };
    expect(res.roots.map((r) => ({ role: r.role, writable: r.writable }))).toEqual([
      { role: "primary", writable: true },
      { role: "reference", writable: false }
    ]);
  });

  it("参考根已不存在时静默忽略，不影响主目录", async () => {
    const tools = createWorkspaceTools(
      { primary: worktree, extra: [], reference: [path.join(tmpBase, "gone")] },
      "task_test",
      noApproval
    );
    const res = await tools["fs.listRoots"].execute!({} as never, {} as never) as { roots: Array<{ role: string }> };
    expect(res.roots.map((r) => r.role)).toEqual(["primary"]);
    const read = await tools["fs.readFile"].execute!({ filePath: "task.ts" } as never, {} as never) as { content: string };
    expect(read.content).toContain("task = 1");
  });
});
