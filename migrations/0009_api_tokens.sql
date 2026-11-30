-- 外部連線金鑰：讓其他工具（例如 Mothership）以「某位成員的身分」唯讀查詢檔案
-- 每位成員自己在「個人設定」產生；只存 SHA-256，金鑰本身只在產生時顯示一次。
-- 權限跟這位成員在 GrabIt 裡一樣（只看得到被授權的群組），成員被移除或金鑰被撤銷就立刻失效。
CREATE TABLE api_tokens (
  id          TEXT PRIMARY KEY,               -- SHA-256(金鑰)，十六進位
  email       TEXT NOT NULL,
  label       TEXT NOT NULL DEFAULT '',       -- 用途，例如「Mothership」
  hint        TEXT NOT NULL DEFAULT '',       -- 金鑰最後 4 碼，方便辨認
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  last_used   TEXT,
  revoked_at  TEXT
);
CREATE INDEX idx_api_tokens_email ON api_tokens(email);
