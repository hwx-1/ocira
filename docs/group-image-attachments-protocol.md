# 群聊多图片消息协议（共享层）

面向 @前端 / @后端 / @测试 的接入契约。共享代码在 `packages/protocol-sdk/src/group-attachments.ts`，类型检查与单测已通过。

## 1. 数据流与复用

```
选择/粘贴图片 → attachment.upload（既有 RPC，返回 AttachmentInfo）→ 得到 att_xxx id
            → group.send({ content, attachmentIds: [...] })
```

- 字节只走既有附件存储（`~/.myagent/uploads` + `attachment.get`），群消息与事件只携带有序引用 ID，`dataURL` 不再进入新消息。
- 复用结构：`AttachmentInfo`（`rpc.ts`）、`MAX_TASK_ATTACHMENTS = 4` 语义、`attachment.upload` / `attachment.get`、`requireAttachments`、`analyzeImages`。

## 2. 传输字段

`GroupSendInput`（`group-discussion.ts`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `content` | `string` | 文本，可空（仅图片消息）。服务端去空白后校验。 |
| `attachmentIds` | `string[]` | 有序图片附件 ID，上限 4；重复 ID 去重后保序。 |
| `images` | `string[]` | 历史兼容的内联 `data:image/<type>;base64,...`，与 `attachmentIds` 合计 ≤ 4。新客户端不要再用。 |

`group.send` 命令契约（`command-contracts.ts`）同步接受这两个字段并校验总数 ≤ 4；`GroupSendResult` 允许回传 `attachmentIds` / `images`。

`GroupMessageView`（`rpc.ts`）：新增 `attachments?: AttachmentInfo[]`、`images?: string[]`。
`GroupMessageMeta`（`rpc.ts`）：新增 `attachmentIds?: string[]`、`imageRecognition?: GroupImageRecognition`。

`group.chat_stream` / `group.message` / `group.messagesChanged` 不新增字段，图片信息随 `message`（`GroupMessageView`）带出。

## 3. 上限与错误

```ts
GROUP_IMAGE_LIMITS = { maxImagesPerMessage: 4, maxImageBytes: 8 * 1024 * 1024 }
GROUP_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"]
```

统一错误（`validateGroupSendMedia` 抛出 `GroupAttachmentError`；`checkGroupSendMedia` 返回 `{ ok, error }` 不抛）：

| code | 触发条件 | 消息 |
| --- | --- | --- |
| `invalid_content` | `content` 不是字符串 | 消息文本格式非法 |
| `empty_message` | 文本去空白为空且无任何图片 | 消息内容不能为空：请输入文字或至少附上一张图片 |
| `too_many_images` | `attachmentIds + images > 4` | 每条消息最多 4 张图片 |
| `invalid_attachment_id` | ID 非字符串 / 空 / 超 128 字符 | 附件 ID 非法 |
| `unsupported_image_type` | MIME 不在白名单（含 `data:image/svg+xml` 等） | 仅支持 PNG、JPEG、WebP、GIF 图片 |
| `image_too_large` | 内联 dataURL 解码后 > 8 MiB | 单张图片不能超过 8MB |
| `invalid_image_payload` | 非 `data:<mime>;base64,` 形态或空载荷 | 图片数据不是有效的 Base64 dataURL |

服务端仍需对 `attachmentIds` 做归属/存在性校验（`requireAttachments` → `att_... 不存在或已被清理`），共享层无法查库。文档附件仍按既有单轮附件链路处理，不进入本协议的 `attachments` 列表。

## 4. 读取与历史兼容

- `normalizeGroupMessageMedia(source)`：接受 `content/attachments/images` 或 `meta.attachments/meta.images`，返回 `{ text, attachments, images }`；纯文本 → 空数组；旧版内联图 → `images`；脏数据丢弃不抛错。
- `groupMessageImageCount(source)` / `groupMessageAttachmentIds(source)`：计数与取有序 ID。
- `pickGroupImageAttachments(infos)`：`AttachmentInfo[]` → 有序 `GroupImageAttachment[]`，过滤非图片与超限项。
- `buildGroupMessageMediaMeta({ attachments, images })`：写入 `group_messages.meta`（字段名 `attachments` / `images`）；无图片时返回 `undefined`，纯文本消息 meta 形状不变。

顺序约定：数组下标即展示与识别顺序；推荐后端按 `groupMessageAttachmentIds(message)` 原样落库，不排序。

## 5. 识别传递约定

- 派发：`dispatchGroupWork` 把 `groupMessageAttachmentIds(msg)` 作为 `tasks.attachment_ids` 传递（既有列，群路径当前未用）。
- 识别：`analyzeImages(rows, prompt, signal, selection)` 按同序传入；结果连同 ID 序列写入 `meta.imageRecognition` 或事件：

```ts
buildGroupImageRecognition({ status: "completed" | "skipped" | "failed", attachmentIds, summary, modelId?, error?: { code: "vision_unavailable" | "unsupported_image_type" | "failed", message } })
```

- `attachmentIds` 与识别输入顺序一一对应；`skipped/failed` 也保留 ID 与原因，前端可展示占位。
- 无视觉通道时由调用方决定降级（`skipped`）或失败（`failed`），共享层不代替决策。

## 6. 本轮未改动 / 交接

- 未改 UI 与后端业务：`group-send.ts` 尚未调用 `validateGroupSendMedia`、`group_messages.meta` 尚未写入 `attachments`、`group.send` 远程白名单（`remote-groups.ts:89` 仍只允许 `groupId/requestId/mode/content/threadId`，远程传 `attachmentIds` 会被拒）。
- `replayGroupSend` 的 `requestHash` 未纳入 `attachmentIds`，@后端 接入时需补，避免同 `requestId` 换图重放。
- 幂等重试需沿用同一 `attachmentIds`（已上传的 `att_*` 可复用）。
