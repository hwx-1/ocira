import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EngineSettingsSchema } from "@myagent/protocol-sdk";
import { engineSettings } from "../system/settings.js";
import { createWorkspaceTools, resolveSafePathInRoots } from "./fs-safe.js";
import { WORKSPACE_WRITE_PATH_DENIED } from "./workspace-write-path.js";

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
    if (!fs.existsSync(link)) fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    expect(() => resolveSafePathInRoots(roots(), undefined, "escape/secret.txt")).toThrow(/拒绝访问工作区之外的路径/);
  });

  it("单根字符串入参保持旧行为", () => {
    const resolved = resolveSafePathInRoots(primary, undefined, "a.txt");
    expect(resolved.root.role).toBe("primary");
  });
});

describe("createWorkspaceTools 多根", () => {
  it("hard denies file mutations without asking in read-only and keeps reads available", async () => {
    const settings = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "read-only" } }));
    try {
      const approve = vi.fn(async () => ({ approved: true }));
      const tools = createWorkspaceTools(roots(), "readonly_test", approve);
      const call = { toolCallId: "read-only", messages: [] };
      expect(await tools["fs.readFile"].execute!({ filePath: "a.txt" }, call)).toHaveProperty("content", "primary-a");
      expect(await tools["fs.writeFile"].execute!({ filePath: "guarded.txt", newContent: "new", reason: "fixture" }, call))
        .toMatchObject({ status: "denied", code: "READ_ONLY" });
      expect(await tools["fs.editFile"].execute!({ filePath: "a.txt", oldText: "primary-a", newText: "new", reason: "fixture" }, call))
        .toMatchObject({ status: "denied", code: "READ_ONLY" });
      expect(approve).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(primary, "guarded.txt"))).toBe(false);
    } finally { settings.mockRestore(); }
  });

  it("compares bytes when a concurrent asset replacement preserves both size and mtime", async () => {
    const call = { toolCallId: "asset-race", messages: [] };
    const filename = "reviewed.svg";
    const target = path.join(primary, filename);
    const timestamp = new Date("2025-01-01T00:00:00Z");
    fs.writeFileSync(target, "<svg id='a'/>");
    fs.utimesSync(target, timestamp, timestamp);
    const beforeWrite = vi.fn(() => true);
    const tools = createWorkspaceTools(roots(), "asset-race", async () => {
      fs.writeFileSync(target, "<svg id='b'/>");
      fs.utimesSync(target, timestamp, timestamp);
      return { approved: true, beforeWrite };
    });
    expect(await tools["fs.writeAsset"].execute!({ filePath: filename, text: "<svg/>", reason: "fixture" }, call))
      .toMatchObject({ status: "conflict" });
    expect(beforeWrite).not.toHaveBeenCalled();
    expect(fs.readFileSync(target, "utf8")).toBe("<svg id='b'/>");
  });

  it("uses canonical target for path policies and rechecks read-only after an approval", async () => {
    const settings = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "workspace-write" } }));
    try {
      let answer!: (decision: { approved: boolean }) => void;
      const approval = vi.fn((_req: unknown) => new Promise<{ approved: boolean }>(resolve => { answer = resolve; }));
      const tools = createWorkspaceTools(roots(), "guarded", approval);
      const result = tools["fs.writeFile"].execute!({
        filePath: path.join(primary, "guarded.txt"), newContent: "new", reason: "fixture"
      }, { toolCallId: "mode-changed", messages: [] });
      expect(approval).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ policyPath: "guarded.txt" }) }), 3);
      settings.mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "read-only" } }));
      answer({ approved: true });
      expect(await result).toMatchObject({ status: "denied", code: "READ_ONLY" });
      expect(fs.existsSync(path.join(primary, "guarded.txt"))).toBe(false);
    } finally { settings.mockRestore(); }
  });

  it.each(["workspace-write", "full-access"])("revokes in-flight local writes when switching to %s with risk checks", async mode => {
    const settings = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
      sandbox: { mode: "full-access" }, approval: { policy: "local-auto" }
    }));
    try {
      const approve = vi.fn(async () => ({ approved: true, autoLocal: true as const }));
      const tools = createWorkspaceTools(roots(), "revoked", approve);
      const call = { toolCallId: "mode-changed", messages: [] };
      const writes = [
        tools["fs.writeFile"].execute!({ filePath: "revoked.txt", newContent: "new", reason: "fixture" }, call),
        tools["fs.editFile"].execute!({ filePath: "a.txt", oldText: "primary-a", newText: "new", reason: "fixture" }, call),
        tools["fs.writeAsset"].execute!({ filePath: "revoked.svg", text: "<svg/>", reason: "fixture" }, call)
      ];
      expect(approve).toHaveBeenCalledTimes(3);
      settings.mockReturnValue(EngineSettingsSchema.parse({
        sandbox: { mode }, approval: { policy: mode === "full-access" ? "always" : "by-risk" }
      }));
      for (const result of await Promise.all(writes)) expect(result).toMatchObject({ status: "denied", code: "PERMISSIONS_CHANGED" });
      expect(fs.readFileSync(path.join(primary, "a.txt"), "utf8")).toBe("primary-a");
      for (const name of ["revoked.txt", "revoked.svg"]) expect(fs.existsSync(path.join(primary, name))).toBe(false);
    } finally { settings.mockRestore(); }
  });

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
    expect(await read.execute!({ filePath: "../outside/secret.txt" }, {} as never)).toMatchObject({
      status: "denied", code: "WORKSPACE_READ_PATH_DENIED", error: expect.stringContaining("拒绝访问")
    });
    expect(await read.execute!({ filePath: "a.txt" }, {} as never)).toMatchObject({ content: "primary-a" });
    const write = await tools["fs.writeFile"].execute!({ root: outside, filePath: "a.txt", newContent: "bad", reason: "test" }, {} as never);
    expect(write).toMatchObject({ error: expect.stringContaining("未知的根目录") });
    expect(fs.readFileSync(path.join(primary, "a.txt"), "utf8")).toBe("primary-a");
  });

  it("returns actionable write errors for external, escaping, and symlinked targets without approving or remapping", async () => {
    const approval = vi.fn(async () => ({ approved: true }));
    const tools = createWorkspaceTools(roots(), "task_test", approval);
    const call = { toolCallId: "test", messages: [] };
    const escape = path.join(primary, "write-escape");
    fs.symlinkSync(outside, escape, process.platform === "win32" ? "junction" : "dir");
    const externalFile = path.join(outside, "r4-verify", "replay-check.mts");
    const initialWrite = { filePath: externalFile, newContent: "safe fixture", reason: "test" };
    const denied = {
      code: WORKSPACE_WRITE_PATH_DENIED,
      error: expect.stringContaining("拒绝访问工作区之外的路径"),
      hint: expect.stringContaining("相对 filePath")
    };
    expect(await tools["fs.writeFile"].execute!(initialWrite, call)).toMatchObject(denied);
    expect(await tools["fs.writeFile"].execute!({ ...initialWrite, filePath: "../outside/secret.txt" }, call)).toMatchObject(denied);
    expect(await tools["fs.editFile"].execute!({
      filePath: path.join(outside, "secret.txt"), oldText: "top-secret", newText: "changed", reason: "test"
    }, call)).toMatchObject(denied);
    expect(await tools["fs.writeAsset"].execute!({
      filePath: "write-escape/asset.svg", text: "<svg />", reason: "test"
    }, call)).toMatchObject(denied);
    expect(await tools["fs.writeFile"].execute!({
      ...initialWrite, root: "extra", filePath: path.join(primary, "a.txt")
    }, call)).toMatchObject(denied);
    expect(await tools["fs.writeFile"].execute!({ ...initialWrite, root: outside }, call)).toMatchObject({
      code: WORKSPACE_WRITE_PATH_DENIED, error: expect.stringContaining("可用根目录")
    });
    expect(approval).not.toHaveBeenCalled();
    expect(fs.existsSync(externalFile)).toBe(false);
    expect(fs.existsSync(path.join(primary, ".ocira"))).toBe(false);
    expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("top-secret");

    const inside = ".ocira/verify/replay-check.mts";
    expect(await tools["fs.writeFile"].execute!({ ...initialWrite, filePath: inside }, call)).toMatchObject({
      status: "applied", filePath: inside, root: "primary"
    });
    expect(approval).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(primary, inside), "utf8")).toBe(initialWrite.newContent);
    expect(fs.existsSync(externalFile)).toBe(false);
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
    ).resolves.toMatchObject({ status: "denied", code: "WORKSPACE_READ_PATH_DENIED" });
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

  it("嵌套检索在 Git 和普通目录都使用稳定的相对路径，限定子目录与匹配模式", async () => {
    const repo = path.join(base, "nested");
    fs.mkdirSync(path.join(repo, "agent", "src"), { recursive: true });
    for (const name of ["agent/src/file.ts", "agent/src/data.txt", "other.ts"]) {
      fs.writeFileSync(path.join(repo, name), "search-nested");
    }
    const tools = createWorkspaceTools({ primary: repo, extra: [] }, "nested", async () => ({ approved: true }));
    const search = async (options: { dir?: string; filePattern: string }) => {
      const result = await tools["fs.searchCode"].execute!(
        { query: "search-nested", ...options } as never, {} as never
      ) as { matches: string };
      expect(result.matches).toBe("agent/src/file.ts:1:search-nested");
    };
    await search({ filePattern: "agent/src/*.ts" });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["add", "."], { cwd: repo });
    await search({ dir: "agent/src", filePattern: "*.ts" });
  });

  it("fs.searchCode 在 Git 仓库中统一支持 ERE 分支(|)、JS 正则(\\s)、未跟踪文件与非法正则降级", async () => {
    const repo = path.join(base, "regex-repo");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".gitignore"), "ignored.ts\n");
    fs.writeFileSync(path.join(repo, "src", "a.ts"), "export function attachTaskWorktree() {}\nconst cfg = { tools:   { ok: true } };\n");
    fs.writeFileSync(path.join(repo, "src", "b.ts"), "export function attachWorkerWorktree() {}\nconst raw = 'broken[pattern';\n");
    fs.writeFileSync(path.join(repo, "ignored.ts"), "attachTaskWorktree\n");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["add", ".gitignore", "src/a.ts", "src/b.ts"], { cwd: repo });
    // 新建未跟踪但未被忽略的文件也应被搜到
    fs.writeFileSync(path.join(repo, "src", "fresh.ts"), "export const freshSymbol = 42;\n");

    const tools = createWorkspaceTools({ primary: repo, extra: [] }, "regex-repo", async () => ({ approved: true }));
    const alt = await tools["fs.searchCode"].execute!(
      { query: "attachTaskWorktree|attachWorkerWorktree", dir: "src", filePattern: "*.ts" } as never, {} as never
    ) as { matches: string };
    expect(alt.matches).toContain("src/a.ts:1:");
    expect(alt.matches).toContain("src/b.ts:1:");
    expect(alt.matches).not.toContain("ignored.ts");

    const jsRegex = await tools["fs.searchCode"].execute!(
      { query: "tools:\\s*\\{", dir: "src", filePattern: "*.ts" } as never, {} as never
    ) as { matches: string };
    expect(jsRegex.matches).toContain("src/a.ts:2:");

    const untracked = await tools["fs.searchCode"].execute!(
      { query: "freshSymbol", dir: "src" } as never, {} as never
    ) as { matches: string };
    expect(untracked.matches).toContain("src/fresh.ts:1:");

    const invalid = await tools["fs.searchCode"].execute!(
      { query: "broken[pattern", dir: "src" } as never, {} as never
    ) as { matches: string };
    expect(invalid.matches).toContain("src/b.ts:2:");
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

  it("fs.editFile 与 fs.writeFile 省略 reason 时仍通过参数校验并使用默认说明", async () => {
    const approvals: Array<{ summary: string }> = [];
    const tools = createWorkspaceTools(roots(), "task_test", async (req) => {
      approvals.push({ summary: req.summary });
      return { approved: true };
    });

    const writeParsed = (tools["fs.writeFile"].parameters as { safeParse: (v: unknown) => { success: boolean; data?: Record<string, unknown> } })
      .safeParse({ filePath: "no-reason.txt", newContent: "hello\n" });
    expect(writeParsed.success).toBe(true);
    const writeRes = await tools["fs.writeFile"].execute!(writeParsed.data as never, {} as never);
    expect(writeRes).toMatchObject({ status: "applied", filePath: "no-reason.txt" });

    const editParsed = (tools["fs.editFile"].parameters as { safeParse: (v: unknown) => { success: boolean; data?: Record<string, unknown> } })
      .safeParse({ filePath: "no-reason.txt", oldText: "hello", newText: "world" });
    expect(editParsed.success).toBe(true);
    const editRes = await tools["fs.editFile"].execute!(editParsed.data as never, {} as never);
    expect(editRes).toMatchObject({ status: "applied", filePath: "no-reason.txt", editsApplied: 1 });
    expect(fs.readFileSync(path.join(primary, "no-reason.txt"), "utf8")).toBe("world\n");
    expect(approvals[0].summary).toContain("写入文件");
    expect(approvals[1].summary).toContain("局部编辑文件");
  });
});

describe("fs.readFiles", () => {
  const call = { toolCallId: "batch", messages: [] };
  it("并发打开多个根中的同名文件，按请求顺序返回，支持独立行范围", async () => {
    fs.writeFileSync(path.join(primary, "shared.ts"), "one\ntwo\nthree");
    fs.writeFileSync(path.join(extra, "shared.ts"), "other");
    const approve = vi.fn(async () => ({ approved: true }));
    const read = createWorkspaceTools(roots(), "batch", approve)["fs.readFiles"];
    const open = vi.spyOn(fs.promises, "open");
    try {
      const pending = read.execute!({ files: [
        { filePath: "shared.ts", startLine: 2, endLine: 2 },
        { filePath: "shared.ts", root: "extra" },
        { filePath: path.join(extra, "b.txt"), withLineNumbers: true }
      ] }, call);
      expect(open).toHaveBeenCalledTimes(3);
      expect(await pending).toMatchObject({ succeeded: 3, failed: 0, files: [
        { root: "primary", content: "2: two", totalLines: 3, truncated: false },
        { root: "extra", content: "other" },
        { rootPath: fs.realpathSync(extra), content: "1: extra-b" }
      ] });
      expect(approve).not.toHaveBeenCalled();
    } finally { open.mockRestore(); }
  });

  it("部分失败保留有效结果，越界、链接和显式跨根都不返回内容", async () => {
    fs.symlinkSync(outside, path.join(primary, "batch-link"), process.platform === "win32" ? "junction" : "dir");
    fs.writeFileSync(path.join(extra, "binary"), Buffer.from([0, 1, 2]));
    const read = createWorkspaceTools(roots(), "batch", async () => ({ approved: false }))["fs.readFiles"];
    const result = await read.execute!({ files: [
      { filePath: "../outside/secret.txt" }, { filePath: "batch-link/secret.txt" },
      { filePath: path.join(extra, "b.txt"), root: "primary" }, { filePath: "missing" },
      { filePath: "a.txt", root: "bad" }, { filePath: "binary", root: "extra" },
      { filePath: "a.txt" }
    ] }, call);
    expect(result).toMatchObject({ succeeded: 1, failed: 6 });
    expect(result.files.at(-1)).toMatchObject({ content: "primary-a" });
    for (const item of result.files.slice(0, -1)) {
      expect(item).toHaveProperty("error");
      expect(item).not.toHaveProperty("content");
    }
    expect(JSON.stringify(result)).not.toContain("top-secret");
  });

  it("根目录重名时必须明确选择，搜索子目录也保持所选根", async () => {
    const same = path.join(base, "second", "primary");
    fs.mkdirSync(path.join(same, "src"), { recursive: true });
    fs.writeFileSync(path.join(same, "src/a.txt"), "second-only");
    const tools = createWorkspaceTools({ primary, extra: [same] }, "batch", async () => ({ approved: false }));
    expect(await tools["fs.readFiles"].execute!({ files: [
      { filePath: "a.txt", root: "primary" }, { filePath: "a.txt" }, { root: same, filePath: "src/a.txt" }
    ] }, call)).toMatchObject({ files: [
      { error: expect.stringContaining("重名") }, { content: "primary-a" }, { content: "second-only" }
    ] });
    expect(await tools["fs.searchCode"].execute!({ root: same, dir: "src", query: "second-only" }, call))
      .toMatchObject({ matches: expect.stringContaining("second-only") });
    expect(await tools["fs.searchCode"].execute!({ root: "primary", query: "oops" }, call))
      .toMatchObject({ error: expect.stringContaining("重名") });
  });

  it("一个目录离线不会阻断其它项目，也不会将附加目录提升为主目录", async () => {
    const offline = path.join(base, "offline");
    for (const dirs of [{ primary, extra: [offline, extra] }, { primary: offline, extra: [primary, extra] }]) {
      const read = createWorkspaceTools(dirs, "batch", async () => ({ approved: false }))["fs.readFiles"];
      const result = await read.execute!({ files: [
        { filePath: "a.txt" }, { root: offline, filePath: "a.txt" }, { root: extra, filePath: "b.txt" }
      ] }, call);
      expect(result.files[0]).toMatchObject(dirs.primary === offline ? { error: expect.stringContaining("不可用") } : { content: "primary-a" });
      expect(result.files[1]).toMatchObject({ error: expect.stringContaining("不可用") });
      expect(result.files[2]).toMatchObject({ content: "extra-b" });
    }
  });

  it("限制批次、长行和总上下文，取消后停止读取", async () => {
    const controller = new AbortController();
    const read = createWorkspaceTools(roots(), "batch", async () => ({ approved: false }), controller.signal)["fs.readFiles"];
    fs.writeFileSync(path.join(primary, "long"), "A".repeat(40_000));
    const files = [{ filePath: "long" }, { filePath: "a.txt" }];
    expect(read.parameters.safeParse({ files: [] }).success).toBe(false);
    expect(read.parameters.safeParse({ files: Array(9).fill(files[0]) }).success).toBe(false);
    const result = await read.execute!({ files }, call);
    expect(result.files[0]).toMatchObject({ content: "A".repeat(15_000), truncated: true });
    expect(result.files[1]).toMatchObject({ content: "primary-a", truncated: false });
    controller.abort();
    await expect(read.execute!({ files }, call)).rejects.toThrow();
  });
});

describe("createWorkspaceTools 只读参考根（工作树的源仓库）", () => {
  let tmpBase: string;
  let repo: string;
  let worktree: string;

  beforeAll(() => {
    tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fs-safe-ref-")));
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

  it("写入被 .gitignore 忽略的文件时在结果中明确附带警告", async () => {
    const tools = createWorkspaceTools(
      { primary: worktree, extra: [] },
      "task_ignored_warn",
      {
        approve: async () => ({ approved: true }),
        access: () => "allowed",
        preflightFailure: () => {},
        isGitIgnored: (_root, rel) => rel.startsWith("design/")
      }
    );
    const ignored = await tools["fs.writeFile"].execute!(
      { filePath: "design/spec.md", newContent: "# spec\n", reason: "写设计稿" } as never,
      {} as never
    );
    expect(ignored).toMatchObject({
      status: "applied",
      gitIgnored: true,
      warning: expect.stringContaining(".gitignore")
    });

    const tracked = await tools["fs.writeFile"].execute!(
      { filePath: "docs/spec.md", newContent: "# spec\n", reason: "写文档" } as never,
      {} as never
    ) as Record<string, unknown>;
    expect(tracked.status).toBe("applied");
    expect(tracked.gitIgnored).toBeUndefined();
    expect(tracked.warning).toBeUndefined();
  });
});
