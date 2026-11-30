# 對外唯讀 API（/ext/v1）

給 Mothership 等其他工具用：以「某位成員的身分」唯讀查詢、開啟 GrabIt 的檔案。GrabIt 不會反過來呼叫對方、不寫入對方的資料，LINE 端完全不變。

## 金鑰

- 每位成員在 GrabIt「個人設定 → 外部連線金鑰」自己產生（每人最多 10 把）。金鑰格式 `gbt_…`，只在產生時顯示一次；資料庫只存 SHA-256。
- 權限與這位成員在 GrabIt 裡完全相同：只看得到被授權的群組、只看得到已歸檔（`status = 'done'`）的檔案。
- 撤銷金鑰或把成員移除，金鑰與它發出的下載網址都會立刻失效。
- 呼叫時帶 `Authorization: Bearer gbt_…`。不使用 Cookie，所以允許任何來源（CORS `*`）。

## 端點

| 方法與路徑 | 說明 |
|---|---|
| `GET /ext/v1/me` | 金鑰對應的成員：`{ email, name, role }` |
| `GET /ext/v1/sources` | 看得到的來源（LINE 群組）：`{ sources: [{ id, name, file_count }] }` |
| `GET /ext/v1/files?q=&source=&limit=&offset=` | 查詢檔案，最新的在前（`limit` 最多 100）：`{ files: [...], next_offset }` |
| `GET /ext/v1/files/:id` | 一個檔案的資料 |
| `POST /ext/v1/files/:id/access` | 重新檢查權限後，回傳 5 分鐘有效的下載網址：`{ url, expires_at, name }`。body `{ "inline": true }` 會在瀏覽器裡預覽 |
| `GET /ext/v1/dl/:id?t=&x=&i=&s=` | 下載（網址自帶 HMAC 簽章，不需要 Authorization；下載時會再檢查金鑰與權限） |

檔案欄位：`id, name, ext, mime_type, size, source_id, source_name, folder_path, received_at, updated_at, version_label, summary`。不回傳永久公開連結。

## 錯誤

回傳 `{ error, message }`：

| HTTP | error | 什麼時候 |
|---|---|---|
| 400 | `bad_link` | 下載網址缺欄位 |
| 401 | `invalid_token` | 沒帶金鑰、金鑰錯誤、已撤銷、成員已移除 |
| 403 | `link_expired` / `bad_link` / `revoked` | 下載網址過期、被改過，或金鑰已撤銷 |
| 404 | `not_found` | 檔案不存在、還沒歸檔、或沒有權限（一律 404，不透露檔名） |

ID 是 GrabIt 的檔案 ID，搬移、改名、AI 歸檔都不會變；檔案被刪除後查詢會回 404。
