-- 一个账号通三端：云端不再承载任何「设备」概念。
-- 设备注册表与推送设置随中继链路一并下线；用量账本去掉 device_id 维度。
DROP TABLE IF EXISTS devices;
DROP TABLE IF EXISTS push_settings;
ALTER TABLE ai_usage_logs DROP COLUMN IF EXISTS device_id;
