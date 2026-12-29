import { ToolPolicy } from "./tool-policy.js";
import { createToolSession } from "./tool-session.js";
import { createWorkspaceTools } from "../sandbox/fs-safe.js";
import { PtySandboxRunner } from "../sandbox/pty-runner.js";
import { sanitizeModelToolNames } from "../model-pool/tool-names.js";
import { userQuestionTool } from "./workflow/questions.js";
import { tool } from "ai";
import { expect, test, vi } from "vitest";
import { z } from "zod";
import { createOrdinaryToolProfile, taskToolRestrictions, SELECT_TOOL_PROFILE } from "./tool-profile.js";

const wrapped = (execute = vi.fn(async () => "called")) => tool({ parameters: z.object({}), execute });
const catalog = {
  fs_readFile: wrapped(), fs_editFile: wrapped(), fs_writeFile: wrapped(),
  pty_execCommand: wrapped(), job_output: wrapped(), browser_fetch: wrapped(), browser_open: wrapped(),
  agent_create: wrapped(), agent_publishTask: wrapped(), agent_waitTasks: wrapped(),
  group_readSource: wrapped(), create_document: wrapped()
};
const step = { toolCallId: "select-id", messages: [] };

test("普通诊断隐藏无关能力，实际实现和同步 main 提前装载必要工具", () => {
  const diagnosis = createOrdinaryToolProfile({ catalog, userRequest: "定位失败原因，给出最小修复方案和复现步骤",
    nodeInstruction: "定位 ContextBudgetError；给出最小修复，不执行修改" });
  expect(Object.keys(diagnosis.snapshot()).sort()).toEqual([
    "create_document", "fs_readFile", "group_readSource", SELECT_TOOL_PROFILE
  ].sort());
  const edit = createOrdinaryToolProfile({ catalog, userRequest: "修复设置页代码，不要修改无关文件，不要执行全量测试", nodeInstruction: "更新设置", edit: true });
  expect(edit.snapshot()).toMatchObject({ fs_editFile: catalog.fs_editFile, pty_execCommand: catalog.pty_execCommand });
  expect(edit.snapshot()).not.toHaveProperty("browser_open");
  const sync = createOrdinaryToolProfile({ catalog, userRequest: "同步本地 main", nodeInstruction: "同步 my-agent-platform" });
  expect(sync.snapshot()).toHaveProperty("pty_execCommand");
  expect(sync.snapshot()).not.toHaveProperty("agent_create");
});

test("显式工具保留；选择器仅能启用已授权的组且不执行工具", async () => {
  const profile = createOrdinaryToolProfile({ catalog: { fs_readFile: catalog.fs_readFile, fs_writeFile: catalog.fs_writeFile,
    browser_fetch: catalog.browser_fetch, browser_open: catalog.browser_open },
    userRequest: "请用 browser.fetch 核对", nodeInstruction: "核对事实" });
  const before = profile.snapshot();
  expect(before).toHaveProperty("browser_fetch", catalog.browser_fetch);
  expect(before).not.toHaveProperty("browser_open");
  const choose = before[SELECT_TOOL_PROFILE];
  expect(choose.parameters.safeParse({ profile: "agents" }).success).toBe(false);
  expect(choose.parameters.safeParse({ profile: "computer" }).success).toBe(false);
  expect(choose.parameters.safeParse({ profile: "edit", command: "not an action" }).success).toBe(false);
  await choose.execute!({ profile: "edit" }, step);
  expect(before).not.toHaveProperty("fs_writeFile");
  expect(profile.snapshot()).toHaveProperty("fs_writeFile", catalog.fs_writeFile);
  expect(catalog.fs_writeFile.execute).not.toHaveBeenCalled();
  await choose.execute!({ profile: "none" }, step);
  expect(profile.snapshot()).not.toHaveProperty("fs_writeFile");
});

test("并行协作保留，由宿主继续结算；真实纠偏可加载后续步骤所需工具", async () => {
  const parallel = createOrdinaryToolProfile({ catalog, userRequest: "请并行分工，派发给子智能体", nodeInstruction: "核对" });
  expect(parallel.canDelegate()).toBe(true);
  expect(parallel.snapshot()).toMatchObject({ agent_create: catalog.agent_create, agent_waitTasks: catalog.agent_waitTasks });
  const deferred = createOrdinaryToolProfile({ catalog, userRequest: "列出文件", nodeInstruction: "核对" });
  expect(deferred.canDelegate()).toBe(false);
  await deferred.snapshot()[SELECT_TOOL_PROFILE].execute!({ profile: "agents" }, step);
  await deferred.snapshot()[SELECT_TOOL_PROFILE].execute!({ profile: "none" }, step);
  expect(deferred.canDelegate()).toBe(true);
  deferred.steer(["请运行构建"]);
  expect(deferred.snapshot()).toHaveProperty("pty_execCommand", catalog.pty_execCommand);
});


test("用户明确禁止某类操作时，即使计划提议或模型试图启用也不会公开", async () => {
  const profile = createOrdinaryToolProfile({ catalog: { ...catalog, "agent_test[scope]": wrapped() },
    userRequest: "不要运行命令，请核对 agent.test[scope]", nodeInstruction: "运行构建然后发结论", verify: true });
  const before = profile.snapshot();
  expect(before).not.toHaveProperty("pty_execCommand");
  expect(before["agent_test[scope]"]).toBeDefined();
  const selector = before[SELECT_TOOL_PROFILE];
  expect(selector.parameters.safeParse({ profile: "terminal" }).success).toBe(false);
  await expect(selector.execute!({ profile: "terminal" }, step)).resolves.toHaveProperty("error");
  expect(profile.snapshot()).not.toHaveProperty("pty_execCommand");
});

test("分别 is not a prohibition on child writing or command execution", () => {
  expect(taskToolRestrictions("分别写入 A.txt 和 B.txt。分别运行 命令。")).toMatchObject({ noWrite: false, noTerminal: false });
  expect(taskToolRestrictions("分别写入 A.txt，但别运行 命令。")).toMatchObject({ noWrite: false, noTerminal: true });
  expect(taskToolRestrictions("分别运行，但别写入 文件。")).toMatchObject({ noWrite: true, noTerminal: true });
  expect(taskToolRestrictions("这部分别写入 文件。")).toMatchObject({ noWrite: true, noTerminal: true });
  expect(taskToolRestrictions("禁止分别执行 命令。")).toMatchObject({ noWrite: false, noTerminal: true });
});


const compactCatalog = {
  ...catalog, fs_listDir: wrapped(), fs_searchCode: wrapped(), fs_listRoots: wrapped(),
  user_ask: wrapped(), git_status: wrapped(), computer_click: wrapped(), history_readRound: wrapped(),
  agent_boardStatus: wrapped(), agent_destroy: wrapped(), worker_message: wrapped(), task_spawn: wrapped()
};

test("轻量协调者只预载协作闭环与必要读工具，精确加载不改变旧快照", async () => {
  const profile = createOrdinaryToolProfile({ catalog: compactCatalog, compact: true, edit: true,
    userRequest: "请并行分工，分配给两个子智能体修改文件并运行命令", nodeInstruction: "派发" });
  const before = profile.snapshot();
  expect(Object.keys(before).sort()).toEqual([
    "agent_create", "agent_publishTask", "agent_waitTasks", "fs_readFile", "group_readSource", "history_readRound", SELECT_TOOL_PROFILE
  ].sort());
  const select = before[SELECT_TOOL_PROFILE];
  await expect(select.execute!({ name: "fs.listRoots" }, step)).resolves.toEqual({ loaded: ["fs_listRoots"] });
  expect(before).not.toHaveProperty("fs_listRoots");
  expect(profile.snapshot().fs_listRoots).toBe(compactCatalog.fs_listRoots);
  expect(compactCatalog.fs_listRoots.execute).not.toHaveBeenCalled();
  await select.execute!({ profile: "terminal" }, step);
  expect(profile.snapshot()).not.toHaveProperty("fs_listRoots");
  expect(profile.snapshot().pty_execCommand).toBe(catalog.pty_execCommand);
  await select.execute!({ profile: "none" }, step);
  expect(Object.keys(profile.snapshot())).toEqual(Object.keys(before));
  expect(profile.canDelegate()).toBe(true);
});

test("仅检索有权工具；纠偏收回后旧选择器、模糊匹配、精确名和未知参数均不能绕过", async () => {
  const controller = new AbortController();
  const profile = createOrdinaryToolProfile({ compact: true, catalog: { ...compactCatalog, mcp_custom_push: wrapped() },
    signal: controller.signal, userRequest: "定位 Agent 模块并发问题，给出方案", nodeInstruction: "" });
  expect(profile.snapshot()).not.toHaveProperty("agent_create");
  expect(profile.snapshot().fs_searchCode).toBe(compactCatalog.fs_searchCode);
  const select = profile.snapshot()[SELECT_TOOL_PROFILE];
  await select.execute!({ profile: "edit" }, step);
  expect(profile.snapshot().fs_writeFile).toBe(catalog.fs_writeFile);
  profile.steer(["只读检查。"]);
  for (const name of ["fs_writeFile", "pty_execCommand", "mcp_custom_push", "worker_message", "task_spawn", "computer_click", "create_document", "constructor"]) {
    for (const args of [{ name }, { query: name }]) await expect(select.execute!(args, step)).resolves.toHaveProperty("error");
    expect(Object.hasOwn(profile.snapshot(), name)).toBe(false);
  }
  for (const args of [{ profile: "edit" }, { query: "git", name: "git_status" }, { name: "git_status", command: "other" }, {}, { query: " " }]) {
    await expect(select.execute!(args, step)).resolves.toHaveProperty("error");
  }
  const current = profile.snapshot()[SELECT_TOOL_PROFILE];
  expect(current.parameters.safeParse({ profile: "terminal" }).success).toBe(false);
  controller.abort();
  await expect(current.execute!({ name: "git_status" }, step)).rejects.toThrow();
});

test("未知扩展默认延迟；目录检索有界且不会序列化未选 schema；超大定义留待明确选择及网关准入", async () => {
  const lazy = vi.fn(() => z.object({}));
  const plugins = Object.fromEntries(Array.from({ length: 100 }, (_, i) =>
    ["mcp_files_" + i, { ...wrapped(), get parameters() { return lazy(); } }]));
  const huge = tool({ description: "大表".repeat(1500), parameters: z.object({}), execute: vi.fn(async () => "called") });
  const profile = createOrdinaryToolProfile({ compact: true, catalog: { ...plugins, mcp_huge: huge },
    userRequest: "读取 mcp_huge", nodeInstruction: "" });
  expect(Object.keys(profile.snapshot())).toEqual([SELECT_TOOL_PROFILE]);
  const select = profile.snapshot()[SELECT_TOOL_PROFILE];
  const result = await select.execute!({ query: "mcp_files" }, step);
  expect(result.matches).toHaveLength(5);
  expect(Object.keys(profile.snapshot())).toEqual([SELECT_TOOL_PROFILE]);
  expect(lazy).not.toHaveBeenCalled();
  await expect(select.execute!({ query: "mcp_files_9" }, step)).resolves.toEqual({ loaded: ["mcp_files_9"] });
  expect(Object.keys(profile.snapshot())).toEqual(["mcp_files_9", SELECT_TOOL_PROFILE]);
  await select.execute!({ name: "mcp_huge" }, step);
  expect(profile.snapshot().mcp_huge).toBe(huge);
  expect(huge.execute).not.toHaveBeenCalled();
});

test("子任务启用必要交接读取和写入，不预载进度、私有历史或上级协作工具", () => {
  const worker = createOrdinaryToolProfile({ compact: true, userRequest: "", nodeInstruction: "写入 A.txt",
    catalog: { fs_readFile: wrapped(), fs_writeFile: wrapped(), agent_reportProgress: wrapped(), agent_readHandoff: wrapped() } });
  expect(Object.keys(worker.snapshot()).sort()).toEqual(["agent_readHandoff", "fs_readFile", "fs_writeFile", SELECT_TOOL_PROFILE].sort());
  expect(worker.canDelegate()).toBe(false);
});

test("分阶段任务中先只读排查再修复验证不会触发全局只读禁令；验证节点始终保留 pty_execCommand", () => {
  const phased = "先在只读状态下排查审批逻辑，随后修复代码并运行 typecheck 与 vitest 验证";
  expect(taskToolRestrictions(phased)).toEqual({ noWrite: false, noTerminal: false });

  const verifyProfile = createOrdinaryToolProfile({
    compact: true,
    verify: true,
    catalog: compactCatalog,
    userRequest: "列出目录、搜索代码、检查 git status 和 git diff 并确认修复",
    nodeInstruction: "运行真实 typecheck 与测试验证"
  });
  expect(verifyProfile.snapshot()).toHaveProperty("pty_execCommand", compactCatalog.pty_execCommand);
});

test("短窗口验证优先保留本步读写和执行工具，辅助查询不能挤掉已授权的写入", () => {
  const options = {
    catalog: { ...compactCatalog, git_diff: wrapped(), job_status: wrapped() },
    compact: true, verify: true,
    userRequest: "先用 git_status 和 git_diff，修改版本文件并运行测试，生成报告。",
    nodeInstruction: "写入临时回归验证文件，运行 npm test。"
  };
  const tools = Object.keys(createOrdinaryToolProfile(options).snapshot());
  expect(tools).toEqual(expect.arrayContaining([
    "git_status", "git_diff", "create_document", "fs_searchCode", "fs_listDir",
    "pty_execCommand", "fs_editFile", "fs_writeFile"
  ]));
  expect(tools).not.toContain("job_output");
  const restricted = createOrdinaryToolProfile({ ...options, userRequest: "只读检查，不修改任何文件，不运行命令。" }).snapshot();
  expect(restricted).not.toHaveProperty("fs_writeFile");
  expect(restricted).not.toHaveProperty("pty_execCommand");
});

test("小窗口按需加载批量读取工具，保留原有只读范围", async () => {
  const read = wrapped();
  const scoped = { ...compactCatalog, fs_readFiles: read };
  const profile = createOrdinaryToolProfile({ compact: true, catalog: scoped,
    userRequest: "只读检查，对比 api.ts 和 client.ts", nodeInstruction: "" });
  expect(profile.snapshot().fs_readFiles).toBe(read);
  expect(profile.snapshot()).not.toHaveProperty("fs_writeFile");
  const single = createOrdinaryToolProfile({ compact: true, catalog: scoped,
    userRequest: "只读检查，解释 README.md", nodeInstruction: "" });
  expect(single.snapshot()).not.toHaveProperty("fs_readFiles");
  await single.snapshot()[SELECT_TOOL_PROFILE].execute!({ profile: "read" }, step);
  expect(single.snapshot().fs_readFiles).toBe(read);
  expect(read.execute).not.toHaveBeenCalled();
});

test("compact profiles release launch schemas only after a successful full join and can reload them", async () => {
  const result = { completed: true, timedOut: false, tasks: [{ status: "completed" }] };
  const wait = tool({
    parameters: z.object({ taskIds: z.array(z.string()).optional() }),
    execute: vi.fn().mockResolvedValueOnce(result)
      .mockResolvedValueOnce({ ...result, timedOut: true, completed: false })
      .mockResolvedValueOnce({ ...result, tasks: [{ status: "failed" }] })
      .mockResolvedValue(result)
  });
  const profile = createOrdinaryToolProfile({
    catalog: { ...catalog, agent_waitTasks: wait }, compact: true, userRequest: "派发子任务", nodeInstruction: ""
  });
  for (const args of [{ taskIds: ["a"] }, {}, {}]) {
    await profile.snapshot().agent_waitTasks.execute!(args, step);
    expect(profile.snapshot()).toHaveProperty("agent_publishTask");
  }
  await profile.snapshot().agent_waitTasks.execute!({}, step);
  expect(profile.snapshot()).not.toHaveProperty("agent_create");
  expect(profile.snapshot()).not.toHaveProperty("agent_publishTask");
  expect(profile.snapshot()).toHaveProperty("agent_waitTasks");
  await profile.snapshot()[SELECT_TOOL_PROFILE].execute!({ profile: "agents" }, step);
  expect(profile.snapshot()).toHaveProperty("agent_create", catalog.agent_create);
});

test("steering updates limits and blocks new delegation across tool snapshots while keeping wait", () => {
  const limits = { noTerminal: false, noWrite: false };
  const controls = createToolSession({ catalog, policy: new ToolPolicy(limits, false) });
  expect(controls.getStepTools!()).toHaveProperty("agent_create");
  controls.onSteering(["不要派发子任务", "只读"]);
  controls.onSteering(["继续"]);
  expect(limits).toEqual({ noTerminal: true, noWrite: true });
  expect(controls.getStepTools!()).not.toHaveProperty("agent_create");
  expect(controls.getStepTools!()).not.toHaveProperty("agent_publishTask");
  expect(controls.getStepTools!()).toHaveProperty("agent_waitTasks");
});

test("真实工具 Schema 下，普通修改、建文件和混合文档任务不会挤掉探索、编辑或文档工具", () => {
  const fsTools = createWorkspaceTools("/tmp", "t-real", async () => ({ approved: true }));
  const pty = new PtySandboxRunner(() => {}, async () => ({ approved: true }));
  const docTool = tool({
    description: "生成本轮可下载的真实文档（pdf）。title 不带路径或扩展名。",
    parameters: z.object({
      format: z.enum(["md", "docx", "pptx", "pdf"]),
      title: z.string().trim().min(1).max(100),
      sections: z.array(z.object({
        heading: z.string().trim().max(120).optional(),
        paragraphs: z.array(z.string().max(1800)).max(14),
        bullets: z.array(z.string().max(600)).max(14).optional()
      })).min(1).max(24)
    }),
    execute: async () => ({ ok: true })
  });
  const base = sanitizeModelToolNames({
    ...fsTools,
    "pty.execCommand": pty.createExecTool("/tmp", "t-real"),
    "user.ask": userQuestionTool({ id: "step_1", title: "t", expertId: "e", instruction: "i", dependsOn: [], isVerificationStep: false, status: "running", retryCount: 0 })
  })!;
  const withDoc = { ...base, create_document: docTool };

  // 1) 编辑 + 排查：保留 fs_listDir、fs_searchCode、fs_editFile、fs_writeFile、pty_execCommand
  const editTools = Object.keys(createOrdinaryToolProfile({
    catalog: base, compact: true, edit: true,
    userRequest: "彻底排查现在的问题并修改代码", nodeInstruction: "排查并修改"
  }).snapshot());
  expect(editTools).toEqual(expect.arrayContaining([
    "fs_readFile", "fs_listDir", "fs_searchCode", "fs_editFile", "fs_writeFile", "pty_execCommand"
  ]));

  // 2) 写文件到项目路径：不要求魔法动词也能直接拿到 fs_writeFile 与 fs_editFile
  const fileWriteTools = Object.keys(createOrdinaryToolProfile({
    catalog: base, compact: true, edit: false,
    userRequest: "把分析结果写到 docs/report.md", nodeInstruction: "输出到 docs/report.md"
  }).snapshot());
  expect(fileWriteTools).toEqual(expect.arrayContaining(["fs_readFile", "fs_listDir", "fs_searchCode", "fs_editFile", "fs_writeFile"]));

  // 3) 纯独立文档生成：暴露 create_document + 探索工具，不暴露干扰性的写文件/终端工具
  const docOnlyTools = Object.keys(createOrdinaryToolProfile({
    catalog: withDoc, compact: true, edit: false,
    userRequest: "生成一份架构说明文档", nodeInstruction: "生成架构文档"
  }).snapshot());
  expect(docOnlyTools).toEqual(expect.arrayContaining(["fs_readFile", "fs_listDir", "fs_searchCode", "create_document"]));
  expect(docOnlyTools).not.toContain("fs_writeFile");
  expect(docOnlyTools).not.toContain("pty_execCommand");

  // 4) 混合任务（修代码 + 生成 PDF）：全部核心工具同时就绪，互不挤压
  const mixedTools = Object.keys(createOrdinaryToolProfile({
    catalog: withDoc, compact: true, edit: true,
    userRequest: "修复导出失败的 bug 并生成一份排查报告 PDF", nodeInstruction: "修复 bug 并生成 PDF"
  }).snapshot());
  expect(mixedTools).toEqual(expect.arrayContaining([
    "fs_readFile", "fs_listDir", "fs_searchCode", "fs_editFile", "fs_writeFile", "pty_execCommand", "create_document"
  ]));
});
