-- 附件分享：成員在其他工具（例如 Mothership 的卡片）掛上某個檔案時，替「這一個檔案」開一張分享憑證。
-- 拿到憑證的人（例如看得到那張卡片的專案成員）不需要 GrabIt 帳號，就能開這一個檔案，其他檔案一律看不到。
-- 只存 SHA-256。以下情況立刻失效：憑證被撤銷、建立的人被移出成員，或建立的人自己已經看不到這個檔案。
CREATE TABLE file_shares (
  id          TEXT PRIMARY KEY,               -- SHA-256(憑證)，十六進位
  file_id     INTEGER NOT NULL,
  email       TEXT NOT NULL,                  -- 建立的人
  label       TEXT NOT NULL DEFAULT '',       -- 用在哪裡，例如「Mothership 卡片：…」
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  last_used   TEXT,
  revoked_at  TEXT
);
CREATE INDEX idx_file_shares_email ON file_shares(email);
CREATE INDEX idx_file_shares_file ON file_shares(file_id);
