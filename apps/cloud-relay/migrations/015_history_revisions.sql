-- The device row doubles as the transaction lock for all history writers.
ALTER TABLE cloud_devices ADD COLUMN IF NOT EXISTS history_revision BIGINT NOT NULL DEFAULT 0;
-- Preserve the original decision while removing its summary and payload from task history.
ALTER TABLE cloud_task_approvals ADD COLUMN IF NOT EXISTS hidden_at BIGINT;
