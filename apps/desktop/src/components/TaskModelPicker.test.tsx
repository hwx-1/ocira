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
  it("仅显示图标和名称，识图限制、选中态及管理入口仍生效", () => {
    const html = renderToStaticMarkup(<TaskModelPicker title="模型" label="我的助手" modelId={personal.id} models={[]}
      hasImages taskModels={[personal, { ...personal, personal: undefined, id: "ep-2", source: "official",
        displayName: "不应展示的介绍", upstreamModelIds: ["glm-5.3"], capabilities: ["vision"],
        pricing: { input_per_1k: 10, output_per_1k: 20 } }]} onChange={vi.fn()} onManage={vi.fn()} />);
    expect(html.replace(/<[^>]+>/g, "")).toBe("Autoglm-5.3我的助手管理模型");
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

it("groups connected enterprise models separately and shows their custom platform names", () => {
  const platform: TaskModelOption = { ...personal, personal: undefined, id: "ep-platform-test",
    source: "platform", displayName: "研发中心 · 研发模型" };
  const html = renderToStaticMarkup(<TaskModelPicker title="模型" label={platform.displayName} modelId={platform.id}
    models={[]} taskModels={[platform]} onChange={vi.fn()} />);
  expect(html).toContain('aria-label="平台账号"');
  expect(html).toContain(platform.displayName);
  expect(html).toContain('aria-pressed="true"');
  expect(taskModelSummary(platform)).toContain("claude-haiku");
});
