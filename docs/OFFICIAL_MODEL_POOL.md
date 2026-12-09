# 内置模型池：官方目录与供给机制（两步走）

> 目标：用户开箱即用，不必人人自配 Key；同时守住安全红线——**平台厂商 Key 绝不下发到用户本地**。

---

## 一、分层设计

| 层 | 内容 | 位置 |
| :--- | :--- | :--- |
| 目录层（展示） | 出厂官方逻辑模型目录：名称/简介/能力标签/价格档（免费·低价·标准·旗舰），无 Key 时展示「待激活」而非消失 | `gateway.ts` bootstrap + `protocol-sdk` `LogicalModelSchema`（`official` / `description` / `priceTier`） |
| 供给层（Key） | 官方通道注入：env Key 或 `official-models.json`，通道标记 `official`，用户不可删除、仅可禁用 | `gateway.ts` `loadOfficialChannels()` |
| 兜底层（零 Key） | 本地 Ollama 自动注册 + 本机 Agent CLI 一键接入（local-cli，复用用户订阅登录态） | `local-agents.ts` / `local-cli-runner.ts` |

出厂目录（7 个官方条目）：`claude-sonnet`（旗舰）、`deepseek-coder`（低价主力）、`gpt-4o`（标准多模态）、`local-ollama`（免费本地）、`glm-flash`（免费档）、`kimi-k2`（低价长上下文）、`qwen-coder`（低价编码）。

## 二、第一步：本地官方 Key（自用模式，当前已落地）

运营方（你自己）在 Daemon 侧配置一次，所有接入的 Web / CLI / 移动端开箱即用：

1. 复制 `packages/agent-daemon/official-models.example.json` 为 Daemon 工作目录下的 `official-models.json`（或用 `OFFICIAL_MODELS_CONFIG` 环境变量指定路径）。
2. 在 `channels` 中填入你的厂商 Key（格式与「新增通道」一致，走同一套 zod 校验）。
3. 重启 Daemon。通道以 `ep-official-*` 注册并标记「官方供给」。

兼容既有 env 供给：`ANTHROPIC_API_KEY` / `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `OLLAMA_BASE_URL` 同样注册为官方通道。

**边界**：Key 明文存于这台机器（env / 配置文件 / SQLite），仅适用于自用或可信小团队。给不可信用户分发 = 公开你的账单。

## 三、第二步：official-cloud 云网关（商业模式）

已配对的 Daemon 用现有设备凭证同步 Cloud Relay 官方目录，并在桌面端显示可用模型。

```text
用户客户端 ──(用户 token)──> 本地 Daemon ──(OpenAI 兼容 + Bearer 用户token)──> 云网关 ──(平台厂商 Key)──> 厂商 API
```

- 平台厂商 Key 配在 Cloud Relay。设备同步和推理使用 `CLOUD_DEVICE_TOKEN`。旧的手工 `official-cloud` 通道可继续用于此前的模型入口。
- 云网关按模型费率结算算力点，同型号可配置多个等价通道。
- 桌面 Agent 按轮次保存用户选择和实际通道。新任务默认 Auto，续跑默认沿用该任务上轮的选择。

## 四、行为约定

- 官方通道：不可删除（RPC 层拒绝），可禁用；重启后按配置重新注入。
- 官方目录条目：`builtIn + official`，不可删除；用户自定义模型在目录与选择器中分区展示（「官方推荐」/「我的模型」）。
- 选择器中无启用通道的模型标注「待激活：去模型池配 Key」并禁选，引导用户去供给而非静默失败。
- 免费引导位：`glm-flash`（智谱免费模型，填 Key 即零成本）与 `local-ollama` / local-cli（完全无需 Key）。
