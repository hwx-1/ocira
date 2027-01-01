-- 桌面端更新推送：记录服务端最近一次发布/变更的更新元数据（每个发布通道一行）。
-- 推送只是“敲门”，桌面端仍以签名清单 latest.json 为唯一事实来源。
CREATE TABLE IF NOT EXISTS desktop_update_releases (
  channel TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  published_at BIGINT NOT NULL,
  notes TEXT,
  manifest_url TEXT,
  signature TEXT,
  updated_at BIGINT NOT NULL
);
