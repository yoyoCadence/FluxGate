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

### FG-004 — P0 — Relay 對未認證 frame fail closed

公開 `/connector` 與本機 connector 對 `JSON.parse` 後的任意值直接存取 `frame.t`／token；`null`、錯型 token 或特殊 gatewayId 可在未認證階段拋出未捕捉例外並終止 Relay。加入 runtime schema、frame/queue 大小上限、own-key token lookup、protocol-version 驗證及 callback 邊界 catch；用 malformed/fuzz frame 與 aborted upload 測試。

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

### FG-009 — P1 — 收緊 Admin／既有 WebSocket 授權邊界

`/admin/ws` 未套 `adminAllowRemote`／loopback guard 且 token 非 constant-time 比較；Relay 轉送會被 gateway 視為 loopback。既有 App WS 也不會在 credential revoke/disable、token expiry 或 Manifest/Credential 收窄後重新驗證。共用 admin guard、Relay 阻擋 `/admin*`、辨識可信 proxy/relay，並對長連線做有效期、撤銷與 effective-permissions 重驗。

### FG-010 — P1 — 隔離並校正 CLI subscription providers

Codex `read-only` sandbox 仍允許讀檔，空 workspace 不能證明無法讀取父目錄／其他本機資料；在有真正 read allowlist、OS/container 隔離與最小 child env 前維持預設停用並加強警告。另修正 `codex exec resume` argv 排序、resume 時遺失 system/context/structured instruction、~~timeout partial output 被當成功~~（2026-12-23 已修：`CliTimeoutError` → `provider.timeout`）及 retryable mapping；~~為 CLI argv/parser 加 fixture contract tests~~（2026-12-24 已補）。另 2026-12-24：CLI 串流沒有終止事件（Codex `turn.completed`、Claude Code `result`）或非零結束碼時改為失敗，不再把部分輸出當完成。

### FG-011 — P1 — 為真實 Provider adapters 建立 contract tests

目前 85 個修正後測試主要由 Mock 驅動，OpenAI、Anthropic、Codex、Claude Code 沒有 adapter 專屬測試。以錄製／手寫 fixture 驗證 streaming、tools、usage、session、abort、incomplete、quota/rate-limit 與 malformed native events，不消耗真實額度。

進度（2026-12-23）：OpenAI 與 Anthropic adapter 已有 fixture 測試（`packages/providers/test/`，以本機假 API 讓官方 SDK 走真實 HTTP／SSE 解析）：streaming、model、usage、tool call 與 tool round 重播、structured output 參數、HTTP 錯誤對應、缺 API key、abort。Codex／Claude Code CLI adapter 的 argv／parser fixture 已補（2026-12-24，`packages/providers/test/cliAdapters.test.ts`：串流、usage、resume、output schema、錯誤對應、截斷）。

### FG-015 — P1 — Approval 必須遵守 run cancellation／deadline

Approval waiter 未接 `AbortSignal`，run timeout 可被較長的 approval timeout 拖延；run 也未進入宣告的 `awaiting_approval` 狀態。讓 cancellation/deadline 立即解除 waiter、更新 approval 與 run 狀態，並在 crash recovery 收斂 orphan approvals。

### FG-016 — P1 — 強化 Context Protocol 的 schema、ref 與總量邊界

~~Context schema 未強制 content/ref 互斥且至少一個，合法缺值可在 builder 造成例外~~（2026-12-24 已修：`file_ref`／`url` 只能有 ref，其他類型只能有 content；builder 遇到缺 content 回 `context.validation_failed`）；ref 未一致套 redaction/truncation，custom regex 與總 prompt 大小亦無界。加入 schema refinement、ref/URL 安全處理、safe pattern 限制，以及 item/char/token 總預算。

### FG-012 — P2 — 修正 facade、Admin UI 與 discovery 一致性

OpenAI facade models 未完整套 effective profile/environment filter，facade Origin 行為與 native `/v1` 不一致；~~Admin UI 把 WS scheme 寫死為 `ws://`~~（2026-12-23 已修：依 `location.protocol` 選 `wss://`／`ws://`）。統一 auth/discovery helper，WS scheme 依 `location.protocol` 選擇。

### FG-013 — P2 — 補強設定、錯誤映射與 system app lifecycle

Config deep merge 缺 runtime schema與數值範圍；~~部分封閉 error code 落到 HTTP 500~~（2026-12-23 已修：每個代碼都有狀態碼並有 contract test）；~~停用 seeded demo/console app 後重啟可能因 `apps.get()` 隱藏 disabled row 而失敗~~（2026-12-24 已修：seed 改用 `apps.exists()`，停用的內建 App 保持停用、保留編輯、不再重發 demo credential；console 停用時測試台說明原因）。加入 config validation、完整 error mapping contract test，並將 system app 的存在性與可停用政策分離。

### FG-014 — P2 — Relay backpressure 與資源回收

pending HTTP/WS map、尚未開啟的 local WS queue 與 response streaming 缺一致 timeout/backpressure；client abort 的 pending mapping 清理條件不完整。加入每 gateway 上限、timeout、close-path cleanup 與慢客戶端測試。

### FG-018 — P2 — 收緊 Task／Tool contract 與版本解析

~~json/composite task 可缺 output schema、protocolVersion 接受任意值、catalog upsert 未 compile JSON Schema，且不存在的舊 minor 版本可能錯選最新跨-major Task~~（2026-12-23 已修 Task 部分：`taskContractProblems()`、`resolveTaskVersion()`）；Tool 也只按 name 取最新版，App `registeredTools` 亦可出現同名多版本而讓 exposure/pipeline 選到不同定義。加入 schema refinements、拒絕或正規化同名 App tool、upsert validation，以及 Task/Tool major pinning／compatible version resolution。

### FG-019 — P2 — 修正 run quota、usage 與 session accounting

`maxRunsPerDay` 只計成功完成的 usage row，失敗／取消與已花費 Provider 額度的 run 可繞過；~~usage aggregation 固定 `providerReported:true` 且漏 cached tokens~~（2026-12-23 已修：`addUsage()`）；~~native session resume 只比 providerId，可能跨 profile/model 沿用~~（2026-12-24 已修：也要同一個 profile 才續用；task／workspace 層級的指紋仍待做）。拆分 accepted-run counter、完整彙總 usage，並以 profile/task/model/workspace fingerprint 限制 resume。

## Blocked

- 無。

## Done

### FG-007 — P1 — 佇列 pump 必須重查 App 併發上限（2026-12-24）

- `pumpQueue()` 依序走佇列，每筆重查該 App 已啟動的 runs（`launchedByApp`，記憶體計數）是否已達 `permissions.maxConcurrentRuns`；達上限的留在原位，後面其他 App 的 run 可以先用空出的全域名額。
- 已取消或已結束的 queued run 直接移出佇列，不會啟動。
- 回歸測試：`packages/core/test/queuePump.test.ts`（App 上限 1 時四個 runs 依序執行、跨 App 不互卡、忙碌 App 被略過、取消的 queued run 不啟動；修正前 2 項失敗：同時跑到 3 個、忙碌 App 搶到空位）。
- 未做：Credential 層級的獨立計數。目前與 `schedule()` 相同，以 App 為計數單位、上限取 App ∩ Credential 的 effective 值。

### FG-017 — P1 — Event seq 配號與持久化原子化（2026-12-23）

- `stores.events.appendNext()` 在同一個 transaction 內配號（`runs.last_seq`）、建構並 INSERT event；任何一步失敗都會 ROLLBACK，不留下永久 seq gap。
- `RunEventBus.emit()` 在配號前以 `EventPayloads[type]` 驗證 payload；不符合文件形狀直接拋錯且不占 seq。存進資料庫的 payload 維持原樣（不剝除額外欄位）。
- 回歸測試：`packages/core/test/eventSeq.test.ts`（非法 payload 不占 seq、以佔用下一個 seq 的故障注入驗證 INSERT 失敗後 rollback、額外欄位保留；修正前 2 項失敗）。
### FG-020 — P2 — SDK 保留完整錯誤契約（2026-12-23）

- `FluxGateApiError` 新增 `providerId`、`runId` 與 `fromShape()`；HTTP 錯誤、`run.failed` event、WS subscription error 全部經同一個正規化，保留 code、message、retryable、details、providerId、runId。建構子新增的參數為選填，既有呼叫不受影響。
- 取消（`run.cancelled`、client abort）也帶上 `runId`。
- 回歸測試：e2e 比對同一個失敗經 WS 與 REST 的欄位，以及 subscription／HTTP 錯誤（修正前失敗）。
### FG-008 — P1 — 超過 1000 events 的 gapless replay（2026-12-23）

- `RunEventBus.subscribe()` 依 `REPLAY_PAGE`（1000）分頁讀完整段 backlog 才接即時事件；WS 訂閱長 run 不再跳號。
- `GET /v1/runs/:id/events` 新增 `limit`（1–1000）、`nextAfterSeq` 與 `hasMore`；`afterSeq`／`limit` 非法時回 400。既有欄位不變。
- SDK 新增 `allEvents()` 分頁讀到底；`followRun()` 斷線補拉改用它。舊伺服器沒有 `hasMore` 時只取一頁，行為與以前相同。
- 回歸測試：e2e 以 2100+ events 驗證 REST 分頁、SDK drain、非法參數 400、即時訂閱 backlog 與 live 交界 seq 連續。
### FG-006 — P1 — 嚴格處理 provider 終止、截斷與取消（2026-12-23）

- `consumeProvider()` 要求恰好一個終止事件：沒有 `done` → `provider.error`（retryable）；`done` 之後還有事件 → `provider.error`（不可重試）；迴圈結束後重查 AbortSignal，安靜返回的 adapter 不會讓 partial output 變成 completed。
- `stopReason: 'max_tokens'` 與 `'error'` 一律失敗（`provider.error`，不可重試）。沿用既有錯誤碼，Error Contract 不新增代碼。
- OpenAI adapter 處理 `response.incomplete`（截斷 → `max_tokens`，其他原因 → error）與 refusal；Anthropic adapter 處理 `stop_reason: refusal`，`max_tokens` 時不送出可能截斷的工具呼叫。
- 回歸測試：`packages/core/test/providerTerminal.test.ts`（6 項；修正前 5 項失敗）。Adapter 本身的 fixture 測試仍屬 FG-011。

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
