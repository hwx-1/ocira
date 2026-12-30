# 群图片 RPC（桌面 daemon）

1. 按文件调用 `attachment.upload({name,mimeType,data})`，data 为规范 Base64 或 data URL。PNG/JPEG/GIF/WebP，每张最多 8 MiB，校验文件签名而非完整解码。并发上传按选取索引收集返回的 AttachmentInfo，不能按完成顺序。任一失败时保留成功 ID，补传失败项之后再发；服务端无法知道客户端未提交的文件。
2. `group.send({groupId,mode:"chat",requestId,content:"比较两张图",attachmentIds:[id1,id2]})`。纯图传 `content:""`。合计最多四个条目，引用按首次出现去重；兼容 images 内联数组，排在 ID 后，转换为新引用。只接受同一桌面账号上传的图片，远程白名单不变，旧无归属附件需重新上传。控制指令请单独发送。
3. 回执 `attachmentIds` 为落库顺序。`group.message` 与 `group.messages` 提供 attachments 元数据；旧 meta.images 仍投影。用 `attachment.get({ids:[id]})` 逐个读，批量字节上限 10 MiB。识别完成通过 `group.messagesChanged` 更新 meta.imageRecognition。主目标按其模型锁一次接收文字和全部图片，其余成员使用同份摘要；内置直接派发任务保存有序 ID 和首轮摘要。识别等待预算 90 秒，不支持视觉不回退纯文字。
4. RPC 错误消息前缀（不新增 JSON-RPC 数字码）：共享校验错误如 empty_message、too_many_images；image_forbidden 非桌面，invalid_attachment_id 缺失或无权，invalid_image_payload 文件失效，unsupported_image_type 非图片。上传和契约层可能先返回原有校验消息。识别失败记录 failed，error.code 为 vision_unavailable 或 failed，不派发。请求重放沿用同一 requestId 和相同参数；处理中可能返回 duplicated + dispatchUnknown，查历史确认，不重复投递。换图或主动重新识别使用新 requestId。

无表迁移。回滚前备份数据库及 uploads（含账号子目录），旧版本不具备新增的目录归属校验。单文件上传独立提交，未发送的附件不会自动删除。
