# Changelog

本專案的重要變更記錄於此。格式參考 Keep a Changelog；目前版本仍為 0.1.0，未發布變更集中在 `Unreleased`。

## [Unreleased]

### Fixed

- 帶 `$id` 的 JSON Schema（Task 的 input／output／context schema、Tool schema）只能編譯一次：寫入時檢查過、或同一 Task 從資料庫再讀一次後，之後每次驗證都失敗成 `schema compile error: … already exists`；不同 App 用相同 `$id` 的 schema 也會互相衝突。現在每個 schema 在自己的 Ajv 中編譯，相同內容共用快取。
- SDK `followRun` 收到已經 abort 的 `AbortSignal` 時立即取消 run、不再開 WebSocket 等到逾時；run 結束後再 abort 不會再送出取消請求。Client tool 的結果若在連線已關閉時才回來，不再拋出未處理的 promise rejection（重連後伺服器會再要一次）。`exchangeToken` 與 `pair` 遇到非 JSON 的錯誤頁（例如 relay 或 proxy 的 502）改丟 `FluxGateApiError`，與一般請求一致。SDK 首次有單元測試（`packages/sdk/test/sdk.test.ts`）。
- Context item 必須剛好有 content 或 ref 其中一個，且與類型相符：`file_ref`／`url` 帶 ref，其他類型帶 content；不符的 run request 回 `request.invalid`。缺 content 的項目不再讓 context builder 丟出未處理的例外，改回 `context.validation_failed`（FG-016 的一部分）。
- Session 只在建立它的同一個 Connection Profile 上續用 provider 原生 session；同一 provider 的另一個 profile（可能是別的模型、帳號或 workspace）會開新的 session，不再沿用舊的（FG-019 的一部分）。
- 佇列中的 run 在名額空出時會重查所屬 App 的併發上限：App 上限 1 時不再一次啟動多個同 App runs；忙碌 App 的 run 留在佇列，其他 App 的 run 可先使用空位（FG-007）。
- Codex 與 Claude Code CLI 的串流若沒有送出終止事件（Codex `turn.completed`、Claude Code `result`）就結束，或 CLI 以非零結束碼退出，run 會失敗（`provider.error`），不再把已輸出的部分文字當成完整回覆（FG-010 的一部分）。
- 在 Admin 停用 demo-app 或 fluxgate-console 後重啟，伺服器不再因 seed 重建 App 並對停用的 App 發 credential 而啟動失敗；停用狀態與 Admin 的編輯會保留，dev 也不再每次重發 demo credential。停用 console 時，測試台會說明是被停用（FG-013 的一部分）。
- Run 的 usage 總計會加總 cached input tokens 與修復輪的成本；任一輪沒有 provider 回報的 usage 或只是估算時，總計標為 `providerReported: false`（FG-019 的一部分）。
- 封閉 Error Contract 的每個代碼都有對應的 HTTP 狀態碼；過去 `tool.permission_denied`、`approval.denied`、`run.timeout` 等 14 個代碼會回 500（FG-013 的一部分）。`ERROR_STATUS` 以 `Record<ErrorCode, number>` 型別強制完整，並有 contract test。
- Codex 與 Claude Code CLI 因逾時被終止時，已輸出的部分內容不再被當成完整回覆；改回 `provider.timeout`（可重試）（FG-010 的一部分）。
- 請求不存在的 Task 版本時，改用同 major 中不舊於請求的最新版本，不再拿最新的跨 major 版本後報錯；寫入 Task Contract 時檢查 protocolVersion、`json` 模式必須有 `outputSchema`、各 JSON Schema 能編譯。已存在資料庫的 Task 照常讀取（FG-018 的 Task 部分）。
- Admin UI 在 HTTPS 下改用 `wss://` 開 WebSocket，不再被瀏覽器當成 mixed content 擋下（FG-012 的一部分）。
- Event seq 配號與寫入改在同一個 transaction，寫入失敗不再留下永久 seq gap；payload 依 `EventPayloads` 驗證，不合形狀的事件在配號前被拒（FG-017）。
- SDK 的 `FluxGateApiError` 在 HTTP、`run.failed` 與 WS 訂閱錯誤三條路徑都保留 `details`、`providerId`、`runId`（FG-020）。
- 超過 1000 筆事件的 run：WS 訂閱、REST 補拉與 SDK 斷線重連都會完整重播，不再漏掉 backlog 後段（FG-008）。`GET /v1/runs/:id/events` 新增 `limit`、`nextAfterSeq`、`hasMore`。
- Provider 串流沒有終止事件、被 `max_tokens` 截斷、在終止事件後仍有事件，或取消後安靜結束時，run 不再被標成 completed（FG-006）。OpenAI `response.incomplete`／refusal 與 Anthropic `refusal` 會正確失敗。

### Security

- 集中實作 App ∩ Credential effective permissions，統一套用於簽發、HTTP/WS、discovery、routing、approval 與 tool pipeline；Credential 不再能藉 Origin/Profile 覆蓋、Scope 聯集、Tool 漏檢或自訂 rate limit 放寬 App。
- Credential 簽發、配對建立/兌換與 Rotate 共用 narrowing validation；App environment、併發與 grants 會 fail closed，runtime 仍對舊資料重新取交集。
- App 端 tool call 現在只有在 schema、permission、scope 與必要人工審批全部通過後，才會透過 `tool.requested` dispatch；審批拒絕或逾時不再讓 SDK 提前執行副作用。
- 非冪等工具開始執行後，Run 不再因後續 Provider 錯誤自動重跑 attempt 或切換 fallback；最終錯誤會標為不可自動重試並要求人工核對副作用。

### Tests

- 新增 Codex 與 Claude Code CLI adapter 的 fixture 測試：以假 CLI 驗證 argv、stdin、resume、output schema 檔、串流 delta、usage、錯誤對應與截斷（FG-011）。
- 新增 OpenAI 與 Anthropic adapter 的 fixture 測試：以本機假 API 讓官方 SDK 走真實 HTTP 與 SSE，覆蓋串流、usage、工具呼叫、錯誤對應與 abort，不消耗額度（FG-011 的一部分）。
- 新增 seq 原子性故障注入、非法 payload 與額外欄位保留測試。
- 新增 2100+ events 的分頁重播、SDK `allEvents()`、非法 cursor 與 replay/live 交界測試。
- 新增 provider 終止事件契約測試：缺少 `done`、截斷、`stopReason: error`、終止後事件、取消後安靜返回。
- 新增 allowlist/grant 空陣列、簽發衝突、Manifest 收窄、pairing/rotation、task/profile discovery、routing、HTTP/WS approval、tool exposure/pipeline、同名/多版本 tool policy 與雙層 rate-limit 回歸測試。
- 新增 client side-effect tool 在 schema、task/credential permission、scope、審批拒絕與逾時時不得 dispatch，以及批准後事件順序的回歸測試。
- 新增「非冪等工具後 Provider 失敗」、「工具結果未知」及非 retryable fallback 反例，並驗證安全閘門拒絕與冪等工具仍維持原有 retry/fallback。

### Documentation

- 說明 effective permissions、Credential 空陣列語意、簽發時省略 grants 的行為，以及舊空 `origins`／`scopes` Credential 的 fail-closed 遷移注意事項。
- 建立 `task.md` canonical 任務基線，記錄全面程式碼審查後的優先工作與執行規則。
- 明確記錄 App tool 只會在安全閘門通過後成為可執行請求。
- 明確記錄非冪等工具的 run-level 不可重放邊界，以及整合端的人工處理方式。
