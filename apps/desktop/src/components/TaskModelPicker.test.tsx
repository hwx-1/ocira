import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { TaskModelOption } from "@myagent/protocol-sdk";
import { TaskModelPicker } from "./TaskModelPicker";
import { taskModelName, taskModelSummary } from "../lib/task-models";

// 在服务端测试中直接展开菜单，仍使用真实 MenuItem 和图标。
vi.mock("./Picker", async (actual) => ({
  ...await actual<typeof import("./Picker")>(),
  Picker: ({ children }: { children: (close: () => void) => unknown }) => children(() => {})
}));

const personal: TaskModelOption = {
  id: "ep-personal-1", displayName: "我的助手", actualModelName: "claude-haiku", source: "byok",
  enabled: true, available: true, capabilities: ["tool_use"],
  personal: { providerType: "anthropic", baseUrl: "https://example.org" }
};

describe("任务与编辑器的紧凑模型菜单", () => {
  it("按平台分组显示图标和纯模型名，识图限制、选中态及管理入口仍生效", () => {
    const html = renderToStaticMarkup(<TaskModelPicker title="模型" label="我的助手" modelId={personal.id} models={[]}
      hasImages taskModels={[personal, { ...personal, personal: undefined, id: "ep-2", source: "official",
        displayName: "不应展示的介绍", upstreamModelIds: ["glm-5.3"], capabilities: ["vision"],
        pricing: { input_per_1k: 10, output_per_1k: 20 } }]} onChange={vi.fn()} onManage={vi.fn()} />);
    expect(html.replace(/<[^>]+>/g, "")).toBe("Auto官方模型glm-5.3我的模型我的助手管理模型");
    expect(html).toContain('data-model-icon="glm"');
    expect(html).toContain('data-model-icon="claude-code"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('disabled=""');
    expect(html).toContain("这个模型不支持图片输入");
    expect(html).not.toContain("example.org");
  });

  it("名称修改后仍能在管理页看到实际型号与图片能力", () => {
    expect(taskModelName(personal)).toBe("我的助手");
    expect(taskModelSummary({ ...personal, capabilities: ["vision"] })).toBe("claude-haiku，支持图片");
  });
});

it("按平台名称归类展示并在平台名称下直接显示纯模型名（不重复「平台名称 · 」前缀）", () => {
  const platformA: TaskModelOption = {
    ...personal,
    personal: undefined,
    id: "ep-platform-a",
    source: "platform",
    platformAccountId: "acct-a",
    platformLabel: "研发中心",
    displayName: "研发模型"
  };
  const platformB: TaskModelOption = {
    ...personal,
    personal: undefined,
    id: "ep-platform-b",
    source: "platform",
    displayName: "业务平台 · 业务模型"
  };
  const html = renderToStaticMarkup(<TaskModelPicker title="模型" label={platformA.displayName} modelId={platformA.id}
    models={[]} taskModels={[platformA, platformB]} onChange={vi.fn()} />);
  expect(html).toContain('aria-label="研发中心"');
  expect(html).toContain('aria-label="业务平台"');
  expect(html).toContain(">研发模型<");
  expect(html).toContain(">业务模型<");
  expect(html).not.toContain("业务平台 · 业务模型");
  expect(html).toContain('aria-pressed="true"');
  expect(taskModelSummary(platformA)).toContain("claude-haiku");
});
