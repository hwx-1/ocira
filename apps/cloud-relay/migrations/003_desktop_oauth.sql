-- 桌面端 Codex 式浏览器授权：回调侧签发会话暂存，桌面轮询一次性取走
CREATE TABLE IF NOT EXISTS desktop_auth_pending (
  flow_id      TEXT PRIMARY KEY,
  session_json TEXT NOT NULL,
  expires_at   BIGINT NOT NULL,
  consumed     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   BIGINT NOT NULL
);