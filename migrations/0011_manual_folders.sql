-- 手動建立的資料夾：資料夾原本是由檔案的位置推算出來的，空資料夾會看不到。
-- 成員在「檔案 → 資料夾」手動建立的資料夾記在這裡，就算還沒有檔案也會出現在資料夾樹、搬移選單和 AI 的資料夾清單裡。
CREATE TABLE manual_folders (
  storage_id  INTEGER NOT NULL,
  path        TEXT NOT NULL,                  -- 相對於根目錄，以 / 分隔
  created_by  TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (storage_id, path)
);
