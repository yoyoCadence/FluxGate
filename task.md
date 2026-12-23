# FluxGate 任務基線

本檔是 FluxGate 維護工作的 canonical task source。產品目的以 `README.md` 與 `docs/` 為準：提供一個可自架、版本化、Provider-agnostic，且把憑證、權限、審批、配額、資料保留與稽核留在 Gateway 邊界內的個人 AI Gateway / Agent Runtime。

## Canonical baseline rules

1. 開始工作前先同步並確認 `main`、`origin/main`、工作樹與 HEAD；本次審查基線為 `8ebceb3`。
2. `Next` 由上而下代表實作順序；先處理 P0，再依安全性、資料正確性、可靠性與開發體驗排序。
3. 問題必須有程式碼、測試、規格落差或可重現行為作為證據；推測只能列為調查項，不能標成缺陷。
4. 任務狀態只能是 `Next`、`In Progress`、`Blocked` 或 `Done`；同一時間只允許一個 `In Progress`。

## Scope control rules

1. 一個分支只處理一個明確安全／行為不變量；審查途中發現的其他問題加入 `Next`，不暗中擴張當前實作。
2. 只修改完成 acceptance criteria 所需的最小檔案；不做無關重構、格式化或相依套件升級。
3. 行為或協議有改變時，同一任務必須包含回歸測試、必要文件與 `CHANGELOG.md`。
4. 不以測試全綠取代規格核對；測試未覆蓋的安全承諾仍須由反例測試驗證。

## Execution mode rules

1. 在 `main` 做唯讀盤點；任何修改前建立專用工作分支。
2. 先寫能證明問題與邊界的回歸測試，再完成最小修正。
3. 至少執行受影響套件測試、全套 `npm test` 與 `npm run typecheck`；環境限制與真實測試失敗要分開記錄。
4. 只有在實作、測試、文件與 changelog 全部完成後才能移到 `Done`。

## Audit baseline

- 日期：2026-07-31
- 範圍：`protocol`、`core`、`providers`、`server`、`relay`、`sdk`、examples、文件、設定與 CI。
- 基線驗證：73 tests passed；TypeScript project references typecheck passed。
- 選定 FG-001 的原因：這條路徑由模型輸出直接觸發，既有 SDK 會在人工審批前執行 App 端副作用，正面破壞 FluxGate 最核心的七步工具安全管線；相較之下，多數其他 P0 需要特定 credential、Relay 或 opt-in provider 條件。

## In Progress

- 無。

## Next

### FG-022 — P1 — 定義並強制 Run 資源的 Credential ownership

`submitToolResult()` 與部分 run/session/approval 操作只檢查 App，導致同一 App 的另一張 Credential 可能替非自身建立的 Run 回傳工具結果或操作資源。先定義「原 Credential 專屬」與可委派能力的邊界，再讓 HTTP／WS 共用 ownership guard；加入同 App 跨 Credential 的 tool result、cancel、events、session 與 approval 反例測試。

### FG-023 — P1 — 補齊所有入口的 App／Credential request limiting

目前 native `/v1` auth helper 與 facade chat 會檢查 request limit，但 `/v1/auth/token`、WS handshake/frame 與 facade models 未涵蓋。定義 HTTP request、長連線建立與 frame 的計量邊界，讓 App 級共用窗口與 Credential 額外 limiter 一致套用且不重複計數；加入跨 Credential、token exchange、WS 與 facade 反例測試（facade discovery filter 仍由 FG-012 處理）。

### FG-021 — P1 — 持久化非冪等工具邊界以收緊 crash recovery

FG-002 的 guard 僅存在於 live Run 記憶體；若 Gateway 在非冪等工具開始後崩潰，`recoverInterrupted()` 仍會回 `gateway.offline, retryable:true`，整合端可能建立新 Run 而重複副作用。將第一個非冪等 execution boundary 持久化，讓 crash recovery 回不可自動重試並要求人工核對；加入「工具開始 → 模擬重啟 → recovery」反例測試。

### FG-005 — P1 — 真正落實 dataRetention

`storeOutput:false` 仍把 `message.delta` 與 `run.completed.output` 永久寫入 `run_events`，session history 也無條件保存 input/output；`retentionDays` 沒有 consumer。分離 live fan-out 與 persisted payload，明確定義不可 replay 的敏感內容，加入清除排程與重啟後驗證。

### FG-006 — P1 — 嚴格處理 provider 終止、截斷與取消

Adapter iterator 未送 `done` 或 abort 後正常結束時，core 仍可能把 partial output 標成 completed；`max_tokens`、OpenAI `response.incomplete` 與 refusal 未被正確失敗／正規化。要求 exactly one terminal provider event，迴圈結束後重查 AbortSignal，並對 truncated/incomplete 建立封閉錯誤語意與測試。

### FG-007 — P1 — 佇列 pump 必須重查 App／Credential concurrency

`pumpQueue()` 只檢查 global concurrency；App limit=1 且有多個 queued runs 時，第一個結束後可一次啟動多個同 App runs。dequeue 時重新計算每 App/credential active count，並加入三個 runs 與跨 App 公平性測試。

### FG-008 — P1 — 超過 1000 events 的 gapless replay

`RunEventBus.subscribe()` 只讀一次預設上限 1000 的 backlog；較長 run 會永久漏掉後續 persisted events，再直接收到較大的 live seq。實作分頁直到 high-water mark、REST pagination 與 SDK drain loop，測試 1000+ events 和 replay/live 交界。

### FG-009 — P1 — 收緊 Admin／既有 WebSocket 授權邊界

`/admin/ws` 未套 `adminAllowRemote`／loopback guard 且 token 非 constant-time 比較；Relay 轉送會被 gateway 視為 loopback。既有 App WS 也不會在 credential revoke/disable、token expiry 或 Manifest/Credential 收窄後重新驗證。共用 admin guard、Relay 阻擋 `/admin*`、辨識可信 proxy/relay，並對長連線做有效期、撤銷與 effective-permissions 重驗。

### FG-010 — P1 — 隔離並校正 CLI subscription providers

Codex `read-only` sandbox 仍允許讀檔，空 workspace 不能證明無法讀取父目錄／其他本機資料；在有真正 read allowlist、OS/container 隔離與最小 child env 前維持預設停用並加強警告。另修正 `codex exec resume` argv 排序、resume 時遺失 system/context/structured instruction、timeout partial output 被當成功及 retryable mapping；為 CLI argv/parser 加 fixture contract tests。

### FG-011 — P1 — 為真實 Provider adapters 建立 contract tests

目前 85 個修正後測試主要由 Mock 驅動，OpenAI、Anthropic、Codex、Claude Code 沒有 adapter 專屬測試。以錄製／手寫 fixture 驗證 streaming、tools、usage、session、abort、incomplete、quota/rate-limit 與 malformed native events，不消耗真實額度。

### FG-015 — P1 — Approval 必須遵守 run cancellation／deadline

Approval waiter 未接 `AbortSignal`，run timeout 可被較長的 approval timeout 拖延；run 也未進入宣告的 `awaiting_approval` 狀態。讓 cancellation/deadline 立即解除 waiter、更新 approval 與 run 狀態，並在 crash recovery 收斂 orphan approvals。

### FG-016 — P1 — 強化 Context Protocol 的 schema、ref 與總量邊界

Context schema 未強制 content/ref 互斥且至少一個，合法缺值可在 builder 造成例外；ref 未一致套 redaction/truncation，custom regex 與總 prompt 大小亦無界。加入 schema refinement、ref/URL 安全處理、safe pattern 限制，以及 item/char/token 總預算。

### FG-017 — P1 — Event seq 配號與持久化必須原子化

目前先增加 `runs.last_seq` 再驗證／INSERT event，失敗會留下永久 seq gap；`EventPayloads[type]` 也未實際驗證 payload。把 payload validation、seq allocation 與 event insert 放進同一 transaction，並用故障注入測試 gapless 不變量。

### FG-012 — P2 — 修正 facade、Admin UI 與 discovery 一致性

OpenAI facade models 未完整套 effective profile/environment filter，facade Origin 行為與 native `/v1` 不一致；Admin UI 把 WS scheme 寫死為 `ws://`，HTTPS hosted mode 會被 mixed-content 阻擋。統一 auth/discovery helper，WS scheme 依 `location.protocol` 選擇。

### FG-013 — P2 — 補強設定、錯誤映射與 system app lifecycle

Config deep merge 缺 runtime schema與數值範圍；部分封閉 error code 落到 HTTP 500；停用 seeded demo/console app 後重啟可能因 `apps.get()` 隱藏 disabled row 而失敗。加入 config validation、完整 error mapping contract test，並將 system app 的存在性與可停用政策分離。

### FG-014 — P2 — Relay backpressure 與資源回收

pending HTTP/WS map、尚未開啟的 local WS queue 與 response streaming 缺一致 timeout/backpressure；client abort 的 pending mapping 清理條件不完整。加入每 gateway 上限、timeout、close-path cleanup 與慢客戶端測試。

### FG-018 — P2 — 收緊 Task／Tool contract 與版本解析

json/composite task 可缺 output schema、protocolVersion 接受任意值、catalog upsert 未 compile JSON Schema，且不存在的舊 minor 版本可能錯選最新跨-major Task；Tool 也只按 name 取最新版，App `registeredTools` 亦可出現同名多版本而讓 exposure/pipeline 選到不同定義。加入 schema refinements、拒絕或正規化同名 App tool、upsert validation，以及 Task/Tool major pinning／compatible version resolution。

### FG-019 — P2 — 修正 run quota、usage 與 session accounting

`maxRunsPerDay` 只計成功完成的 usage row，失敗／取消與已花費 Provider 額度的 run 可繞過；usage aggregation 固定 `providerReported:true` 且漏 cached tokens；native session resume 只比 providerId，可能跨 profile/model 沿用。拆分 accepted-run counter、完整彙總 usage，並以 profile/task/model/workspace fingerprint 限制 resume。

### FG-020 — P2 — SDK 保留完整錯誤契約

HTTP 路徑會把 `error.details` 放入 `FluxGateApiError`，但 `followRun()` 處理 `run.failed` event 時只保留 code/message/retryable，遺失 details、providerId 與 runId；同一錯誤經 REST 與 WS 會得到不同資訊。統一 SDK 的錯誤正規化與型別，為 HTTP、run event、subscription error 加一致性測試。

## Blocked

- 無。

## Done

### FG-004 — P0 — Relay 對未認證 frame fail closed（2026-12-23）

- 新增 `parseRelayFrame()` runtime schema：非物件、未知 `t`、欄位型別錯誤（token 非字串、status 非 100–599 整數、headers 值非字串等）一律回 `null`，讀取端不再對 `JSON.parse` 的任意值取屬性。
- Relay：註冊前收到任何無效或非 `register` frame 即關閉該連線；token 查詢只看 own key（`__proto__`、`toString` 等回 4001）；protocol version 不符回 `reject` 並以 4002 關閉；frame 上限 `maxFrameBytes`（預設 8 MiB，超過 1009）；message handler、HTTP handler（中斷上傳）與 App WebSocket 的錯誤都在邊界攔下，只結束該連線。
- Connector：同樣用 `parseRelayFrame()` 忽略無效 frame；本機 HTTP/WS 建立時的同步例外回 `res-error`／`ws-open-fail`；本機 socket 開啟前的佇列上限 256 則，超過即關閉並回 `ws-close` 1008。
- 回歸測試：`packages/relay/test/relay-hardening.test.ts`（34 項；修正前 13 項失敗或讓 Relay 卡住）。

### FG-003 — P0 — 集中實作 App ∩ Credential effective permissions（2026-07-31）

- 建立單一 `resolveEffectivePermissions()`：allowlist 空陣列代表不額外限制，`scopes`／`origins` 空陣列代表零授權；空交集保留 deny-all，不會誤判為 unrestricted。
- Credential 簽發、Rotate、配對建立／兌換共用 narrowing validation，並強制 App/Gateway environment、grant subset 與 concurrency 上限；舊資料與 Manifest 收窄會在每次認證時重新取交集。
- HTTP/WS、task/profile discovery、routing、approval、provider tool exposure 與 Tool Pipeline 全部改讀有效權限；App rate window 與 Credential limiter 同時執行，且 App window 跨 Credential 共用。
- Tool Pipeline 固定使用 App 註冊來源與 gateway 最新版本，阻止同名 client/gateway 或舊版弱 policy 被強制呼叫降級繞過。
- 更新 protocol、安全模型、整合指南、Admin UI 說明與 changelog；長連線重驗、完整入口 rate limiting、跨 Credential Run ownership 與 App tool 多版本正規化分別列入 FG-009、FG-023、FG-022、FG-018，未擴張本分支。
- 驗證：targeted core/server 87/87、full suite 103/103、`npm run typecheck` 與 `git diff --check` 通過。

### FG-002 — P0 — 非冪等工具執行後禁止 run-level 自動重試／fallback（2026-07-31）

- 在 schema、permission、scope、approval 全部通過後，且任何 App/runtime 可觀察工具前，依 `idempotent:false` 記錄 run-scoped execution boundary。
- 邊界後的 Provider error 保留原 code/provider/run 資訊，但強制 `retryable:false`、停止剩餘 attempt 與 fallback，並要求人工核對副作用後再建立新 Run。
- 驗證工具成功、結果未知、非 retryable Provider error 都不會重放；安全閘門拒絕與冪等工具仍維持原有 retry/fallback。
- 更新 protocol、安全模型與整合指引；crash recovery 的持久化邊界與 SDK 完整錯誤資訊分別列為 FG-021、FG-020，未擴張本分支。
- 驗證：targeted core 39/39、full suite 85/85、`npm run typecheck` 與 `git diff --check` 通過。

### FG-001 — P0 — 在所有安全閘門通過後才 dispatch App 工具（2026-07-31）

- 將 `tool.requested` 從未受信任的 Provider event consumption 移到 Tool Pipeline 的 schema、permission、scope 與 approval 之後。
- approval denied/timeout 不再 dispatch App tool 或發出 `tool.started`；approved path 保持 `approval.resolved → tool.requested → tool.started`。
- 保留安全閘門後的同步快速 tool result 緩衝，並更新協議／整合 prompt。
- 驗證：targeted core 34/34、full suite 80/80、`npm run typecheck` 通過。
