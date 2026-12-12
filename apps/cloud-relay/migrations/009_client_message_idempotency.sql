-- 云端 persist 对话的用户消息幂等：同一会话内客户端消息 ID 唯一。
-- 客户端重试（网络失败后重发）复用同一 clientMessageId 时，不会重复写入用户消息。

CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_client_message
  ON chat_messages(conversation_id, client_message_id)
  WHERE client_message_id IS NOT NULL;
