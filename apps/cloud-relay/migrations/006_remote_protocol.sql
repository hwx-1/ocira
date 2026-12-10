-- MyAgent Cloud Relay — 远控协议 v2 字段（006）
-- 目的：配对时记录宿主的长期公钥、协议版本、能力位与最低客户端版本，供客户端兑换时校验与协商。
-- 全部为可空列：旧客户端（v1 静态密钥配对）零影响，中继仍只转发密文、不解析业务帧。

ALTER TABLE remote_pairings ADD COLUMN IF NOT EXISTS host_public_key TEXT;
ALTER TABLE remote_pairings ADD COLUMN IF NOT EXISTS protocol_version INTEGER;
ALTER TABLE remote_pairings ADD COLUMN IF NOT EXISTS capabilities TEXT;
ALTER TABLE remote_pairings ADD COLUMN IF NOT EXISTS min_client_protocol_version INTEGER;
