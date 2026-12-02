# 對外 API（/ext/v1）

給 Mothership、Research Canvas 等其他工具用：以「某位成員的身分」查詢、開啟 GrabIt 的檔案，也可以存入新檔案（等同網頁的手動上傳）。不能搬移、改名或刪除既有檔案。GrabIt 不會反過來呼叫對方、不寫入對方的資料，LINE 端完全不變。

## 金鑰

- 每位成員在 GrabIt「個人設定 → 外部連線金鑰」自己產生（每人最多 10 把）。金鑰格式 `gbt_…`，只在產生時顯示一次；資料庫只存 SHA-256。
- 權限與這位成員在 GrabIt 裡完全相同：只看得到被授權的群組、只看得到已歸檔（`status = 'done'`）的檔案。
- 撤銷金鑰或把成員移除，金鑰與它發出的下載網址都會立刻失效。
- 呼叫時帶 `Authorization: Bearer gbt_…`。不使用 Cookie，所以允許任何來源（CORS `*`）。

## 端點

| 方法與路徑 | 說明 |
|---|---|
| `GET /ext/v1/me` | 金鑰對應的成員：`{ email, name, role }` |
| `GET /ext/v1/storages` | 可以存檔的雲端空間（不含金鑰）：`{ storages: [{ id, name, type, type_label, is_default, ready }] }`。`ready` 為 false 表示還沒完成授權 |
| `GET /ext/v1/sources` | 看得到的來源（LINE 群組）：`{ sources: [{ id, name, file_count }] }` |
| `GET /ext/v1/files?q=&source=&limit=&offset=` | 查詢檔案，最新的在前（`limit` 最多 100）：`{ files: [...], next_offset }` |
| `GET /ext/v1/files/:id` | 一個檔案的資料 |
| `POST /ext/v1/files/:id/access` | 重新檢查權限後，回傳 5 分鐘有效的下載網址：`{ url, expires_at, name }`。body `{ "inline": true }` 會在瀏覽器裡預覽 |
| `GET /ext/v1/dl/:id?t=&x=&i=&s=` | 下載（網址自帶 HMAC 簽章，不需要 Authorization；下載時會再檢查金鑰與權限） |

檔案欄位：`id, name, ext, mime_type, size, source_id, source_name, folder_path, received_at, updated_at, version_label, summary`。不回傳永久公開連結。

## 存入新檔案

`POST /ext/v1/files`：存一個新檔案，等同網頁的「手動上傳」（來源是「手動上傳」，照規則歸檔、可被 AI 分類）。金鑰的成員要是**編輯者以上**，檢視者會得到 403。單檔上限 50MB。

內容四選一：

| 格式 | 欄位 |
|---|---|
| `multipart/form-data` | `file`（必填）、`name`、`folder`、`tags`（逗號分隔）、`key`、`storage` |
| JSON：文字 | `{ "name": "Smith 2024.md", "text": "…" }`（`name` 要含副檔名） |
| JSON：Base64 | `{ "name": "paper.pdf", "mime": "application/pdf", "content_base64": "…" }` |
| JSON：網址 | `{ "url": "https://…/paper.pdf", "name": "選填" }`：由 GrabIt 代為下載（只接受 https），適合瀏覽器因 CORS 拿不到的開放取用 PDF。檔名是 `.pdf` 但下載到的不是 PDF（例如登入頁）時回 502 `not_pdf`，不會存 |

JSON 也可以帶 `folder`（指定資料夾，不給就照規則）、`tags`（陣列或逗號分隔字串）、`key`、`storage`。

- `storage`：存到哪個雲端空間（`GET /storages` 的 `id`）。不給就照「手動上傳」來源設定的空間，沒設定就用預設空間。找不到這個空間回 400 `bad_storage`；空間還沒完成授權回 400 `storage_not_ready`。

- `key`：呼叫端自己的識別（例如 `doi:10.1234/abc`）。同一位成員用同一個 `key` 重送時，不會再存一次，直接回傳原本的檔案與 `duplicate: true`。
- 成功回 201：`{ duplicate: false, status, error, file: { id, name, … } }`；`status` 是 `done` 表示已歸檔完成。
- 「手動上傳」來源停用或不接收這種副檔名時回 400 `not_accepted`。

## 附件分享

成員在其他工具（例如 Mothership 的卡片）掛上檔案時，可以替「這一個檔案」開一張分享憑證，交給看得到那張卡片的人。拿到憑證的人不需要 GrabIt 帳號，但只能開這一個檔案。

| 方法 | 路徑 | 需要金鑰 | 說明 |
| --- | --- | --- | --- |
| POST | `/files/:id/share` | 是 | body `{ label }`，回傳 `{ share: "gbs_…" }`（只給這一次，資料庫只存雜湊）。自己要看得到這個檔案。 |
| POST | `/shared/access` | 否 | body `{ share, inline }`，回傳 `{ url, expires_at, name }`，網址 5 分鐘有效。 |
| POST | `/shared/revoke` | 否 | body `{ share }`，撤銷這張憑證（附件從卡片移除時呼叫）。 |

憑證在以下情況立刻失效（已發出的下載網址也一樣）：被撤銷、分享的人被移出成員、分享的人自己已經看不到這個檔案。成員可以在「個人設定 → 分享出去的附件」看到並撤銷自己的分享，管理員看得到全部。

## 錯誤

回傳 `{ error, message }`：

| HTTP | error | 什麼時候 |
|---|---|---|
| 400 | `bad_link` | 下載網址缺欄位 |
| 401 | `invalid_token` | 沒帶金鑰、金鑰錯誤、已撤銷、成員已移除 |
| 403 | `link_expired` / `bad_link` / `revoked` | 下載網址過期、被改過，或金鑰已撤銷 |
| 404 | `not_found` | 檔案不存在、還沒歸檔、或沒有權限（一律 404，不透露檔名） |

ID 是 GrabIt 的檔案 ID，搬移、改名、AI 歸檔都不會變；檔案被刪除後查詢會回 404。
