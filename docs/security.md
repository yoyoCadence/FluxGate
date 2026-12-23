# 安全模型

## 憑證層級

| 憑證 | 形式 | 用途 | 儲存 |
|---|---|---|---|
| Admin token | `fga_…` | Admin UI/API | DB(settings);啟動時印出 |
| App credential | `fgk_<id>.<secret>` | A 應用後端/裝置 | **只存 sha256(secret)**;完整值只顯示一次 |
| Access token | `fgt_<claims>.<hmac>` | 瀏覽器/短效(≤1h,預設 15m) | 不落庫(HMAC 驗證;金鑰存 DB) |
| 配對碼 | `XXXX-XXXX` | 裝置一次性兌換 | 10 分鐘 TTL、單次使用 |
| Provider API key | 環境變數 | 官方 API | **永不入庫**;Profile 只記變數名 |
| Provider OAuth | — | 訂閱 CLI | **FluxGate 完全不接觸**,由官方 CLI 管理 |

每個憑證可限制:App、Origin、Task、Tool、Profile、workspace、scope、併發、到期、裝置、環境(dev/test/prod 憑證互不通用)、rate limit;支援 Revoke(立即)、Rotate(舊鑰即刻失效)、Disable、last-used 記錄。

有效權限一律由 App 與 Credential 交集產生。allowlist 的空陣列表示「不額外限制」；`origins`／`scopes` 的空陣列表示「零授權」。簽發 API 省略 grant 欄位時會明確複製 App 當下 grant，顯式 `[]` 則 fail closed。在套用 request limiting 的受保護 API 路徑，App limit 與 Credential 自訂 limiter 會同時執行。

## Secure defaults

- 只綁 `127.0.0.1`;Admin API 預設拒絕非 loopback 來源(`adminAllowRemote` 需顯式開啟並自備 TLS 前端)
- 訂閱型 Provider 預設停用(feature flag + UI 警告)
- CLI Provider:read-only 沙盒、空 workspace、內建工具停用、`--ignore-user-config`;**不使用任何 dangerously-skip 模式**
- 有副作用的 Tool 預設需要人工審批；非冪等 Tool 一旦開始執行，即使結果未知，同一 live Run 收到後續 Provider error 時也會阻止 retry/fallback，並將該錯誤標為不可自動重試
- `sensitivity: secret` 的 context 拒絕送往任何 Provider
- Prod 憑證/任務與 dev 完全分離(環境檢查在驗證層)
- Credential 的 Task/Profile/Tool/Origin/Scope/Environment/Concurrency 不得放寬 App；每次 credential/token 認證都會以目前 Manifest 重新取交集（既有長連線的即時重驗另見 `task.md` FG-009）

## 傳輸與 Web 防護

- **Origin 驗證**:帶 Origin header 的請求必須命中 App/憑證的 `origins` 白名單(CORS 反射 + 伺服器端強制,等效 CSRF 防護;API 無 cookie 認證,無 ambient authority)
- 瀏覽器只該持有 `fgt_` 短效 token(由你的 BFF 用 `POST /v1/auth/token` 兌換);永久 `fgk_` 不得進前端
- Relay:本機**只出站** WSS;家用網路零開埠。Relay 只認證 connector(per-gateway token,常數時間比較)、路由與轉送 — 不儲存請求內容、接觸不到 Provider 憑證;App 憑證僅以 TLS 過境(等同任何 HTTPS 邊緣)。標頭走白名單轉發。Relay 與 connector 都先以 runtime schema 驗證每個 frame；註冊前的任何無效 frame、版本不符或超過 `maxFrameBytes`（預設 8 MiB）的 frame 只會關閉該連線
- 重放/重複:Idempotency-Key(綁 App+input hash,衝突回 409);token 含 `jti`+`exp`;WS 事件以 seq 去重
- 憑證比較一律 `timingSafeEqual`

## 日誌與資料

- Audit log、diagnostics、錯誤訊息在持久化/輸出前一律經 `redactValue`/`redactText`(fgk/fgt/sk-/sk-ant-/ghp_/AKIA/JWT/Bearer/秘密欄位名 + 自訂 pattern)
- Diagnostics bundle 整包過遮罩後才輸出,可直接分享
- Task `dataRetention` 控制 input/output 是否落庫與保存天數;不落庫的欄位直接不寫入
- Run events append-only;稽核紀錄含 actor/action/subject/時間

## 威脅模型摘要

| 威脅 | 對策 |
|---|---|
| 惡意網頁打本機 gateway | loopback 綁定 + Origin 白名單 + 無 cookie auth |
| 憑證外洩 | 短效 token、per-app 收窄、rate limit、Revoke/Rotate、last-used 可稽核 |
| 模型注入惡意 tool call | 七步管線:schema/permission/scope/approval/結果驗證/稽核 |
| Prompt 注入外洩秘密 | secret context 禁送、日誌遮罩、金鑰不入庫 |
| Relay 被攻破 | Relay 無狀態、無 Provider 憑證;gateway 憑證可即時撤銷;connector token 只授權轉送 |
| 失控 Agent loop | maxSteps/maxToolCalls/deadline/併發上限/佇列上限/取消訊號 |
| CLI 供應鏈/設定污染 | 官方 CLI 原樣使用、read-only 沙盒、`--ignore-user-config`、參數白名單(拒絕不安全字元) |

## 已知限制(誠實聲明)

- Admin token 與 HMAC 金鑰存於本機 SQLite(檔案權限 = 你的使用者帳號)。若要更強,可改接 OS keychain(未實作)。
- dev 環境會產生示範憑證檔(`data/dev/demo-credential.txt`)— 僅限 dev,prod 不會。
- Relay 目前信任 gateway 對 app 憑證的驗證(轉送模型);如需 relay 端預先驗證可在 relay 前加 auth proxy。
