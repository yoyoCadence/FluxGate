# FluxGate 協議規格 — `fluxgate/1.0`

版本化、Provider-agnostic 的核心協議。破壞性變更必須升 major 並在本文件附遷移說明。所有 schema 的權威定義在 `packages/protocol/src/`(zod),本文為規格說明。

## 1. App Manifest

每個 A 應用註冊一份 Manifest(`AppManifestSchema`):

| 欄位 | 說明 |
|---|---|
| `appId` / `name` / `version` | 應用身分 |
| `origins` | 允許的瀏覽器 Origin(有 Origin header 的請求必須命中) |
| `audience` | 後端身分的 audience 聲明(預留) |
| `allowedProfiles` / `allowedTasks` / `allowedTools` | 允許面(空陣列 = 不限制) |
| `registeredTools` | 應用自己提供、在 app client/backend 執行的 Tool 定義 |
| `scopes` | 授予的 scope(tool 的 `requiredScopes` 對照這裡) |
| `quotas` | `maxConcurrentRuns`、`maxRunsPerDay`、`maxRequestsPerMinute` |
| `pairing` | 是否允許裝置配對、裝置憑證存活天數 |
| `environments` | 可用環境(dev/test/prod) |

Credential 只能**收窄** Manifest 的允許面,不能放寬。

### 1.1 Effective permissions

所有執行路徑使用同一份 `App ∩ Credential` 有效權限：

- `allowedTasks`、`allowedProfiles`、`allowedTools` 是 allowlist；空陣列表示不額外限制。兩邊都有限制時取交集，交集為空就是全部拒絕。
- `origins`、`scopes` 是 grant set；空陣列表示零授權，非空時仍只保留 App 與 Credential 都授予的值。
- 簽發 Credential 時若省略 `origins`／`scopes`，Gateway 會把 App 當下的 grant 明確寫入 Credential；顯式傳入 `[]` 則建立零 grant Credential。
- Credential environment 必須同時符合 App 與目前 Gateway；併發上限取較小值。在套用 request limiting 的受保護 API 路徑，App 每分鐘上限與 Credential 自訂 limiter 會同時執行，後者不能取代 App 上限。
- Gateway tool 受 Task allowlist、App `allowedTools`、Credential `allowedTools` 與 effective scopes 約束；client tool 的 App 上限則是 `registeredTools`。

遷移注意：舊版本曾把已儲存的空 `origins`／`scopes` 當成繼承 App。升級後這些 Credential 會 fail closed；請檢查需要的權限後，以明確 grant 重新簽發。Rotate 會保留原限制，不會自行補 grant。

## 2. Task Contract

每個 AI 功能是一份版本化契約(`TaskContractSchema`),重點欄位:

- `taskId@version`(semver;請求可 pin 版本,同 major 相容)
- `inputSchema` / `contextSchema` / `outputSchema` — 純 JSON Schema(draft-07 或 2020-12)
- `outputMode` — `text` | `stream_text` | `json` | `composite`
- `allowedTools` — 白名單以外的 tool call 一律 permission denied
- `routing` — 見 §6
- `systemPrompt` / `promptTemplate`(`{{input.field}}` 佔位)— prompt 組裝也被版本化
- `timeoutMs`、`maxSteps`、`maxToolCalls`、`retry`、`idempotency`、`approval`、`dataRetention`、`repairAttempts`
- `environments` — 環境鎖(如 prod 只跑鎖定版本)
- `tests[]` — 內嵌測試案例,可在 Admin UI Task Test Console 執行

## 3. Context Protocol

Context 是帶中繼資料的項目陣列,**永不**粗暴串成無限制 prompt:

- `type`(text/json/message_history/file_ref/url)、`source`、`sensitivity`(public/internal/pii/**secret**)
- `expiresAt`(過期即剔除)、`persist`、`providerAllowlist`(不允許的 provider 直接剔除該項)
- `truncation`(head/tail/reject + maxChars)、`redaction`(secret 樣式 + 自訂 pattern)
- **`sensitivity: secret` 的 inline 內容一律拒絕送往任何 Provider**(`context.validation_failed`);秘密請以 ref 傳遞、由 tool 在受控環境解析。
- `file_ref`/`url` 只以引用文字傳遞,Gateway 永不自動抓取。

## 4. Tool Protocol

`ToolDefinition` 描述:名稱@版本、說明、input/output JSON Schema、執行位置(`gateway` / `app_backend` / `app_client`)、`sideEffects`、`requiredScopes`、`requiresApproval`(true/false/`if_side_effects`)、`idempotent`、`timeoutMs`、`retry`(**非冪等工具永不自動重試**)、`parallelizable`、`audit`。

模型輸出的 Tool Call 一律不可信,必經七步管線:

```
1 Schema Validation → 2 Permission(task allowlist)→ 3 Scope Check
→ 4 Approval(需要時掛起等審批)→ 5 Runtime Execution(timeout/retry)
→ 6 Result Validation(outputSchema)→ 7 Audit Logging(遮罩後)
```

client/backend 執行的工具:模型提出的 call 先在 Gateway 內完成 schema、permission、scope 與必要審批；**只有全部通過後** Gateway 才發出可執行的 `tool.requested`/`tool.started` 事件 → 應用執行 → 以 WS `tool_result` 或 `POST /v1/runs/:id/tool-results` 回傳。被拒絕或審批未通過的 call 不會送到 App 執行。事件送出與 waiter 建立之間若發生極快回覆，結果會先被緩衝，不會遺失。

`idempotent:false` 的工具一旦進入 Runtime Execution，該 Run 即跨越不可自動重放邊界；判斷依據是 `idempotent`，不是 `sideEffects`。即使工具之後逾時、回傳錯誤或結果驗證失敗，也不能假設沒有副作用。此後若 Provider 失敗，剩餘的 Task retry 與 Provider fallback 都會被抑制；`run.failed` 保留原 Provider error code，但將 `retryable` 設為 `false` 並要求先人工核對工具結果，再明確建立新 Run 或採取補償動作。冪等工具與尚未開始執行的 call 維持原有 retry/fallback 行為。

## 5. Event Protocol

Append-only、每個 run 內以 `seq`(從 1 起、無間隙)全序,**先落庫再廣播**,因此 `afterSeq` 重播與即時串流保證無縫接合。

事件型別:`run.accepted / run.queued / run.started / message.delta / output.partial / tool.requested / tool.started / tool.completed / tool.failed / approval.required / approval.resolved / output.validated / usage.updated / ratelimit.updated / provider.switched / run.completed / run.failed / run.cancelled / heartbeat`。

每個事件:`protocolVersion, eventId, runId, seq, ts, type, payload, trace{correlationId, sessionId, appId}`。

Provider 原始輸出**永不**直接轉交 A;Adapter 先正規化為 ProviderEvent,再由引擎轉為上述事件。傳輸層心跳(WS `{op:'heartbeat'}` 框)不落庫、不佔 seq。

## 6. Routing Policy

`routing.mode`:

- `explicit` — 只用 `profiles[0]`
- `preferred` — 依序嘗試;僅當 `allowFallback: true` 才會換下一個候選
- `capability` — 取第一個滿足 `requiredCapabilities` 的 profile
- `user_selected` — 請求必須帶 `profileId`(限 `profiles[]` 內)

隱含能力需求:`outputMode: json` ⇒ `structuredOutput`;存在 effective exposed tools ⇒ `tools`;`stream_text` ⇒ `streaming`。`availabilityAware: true` 會先跳過離線 profile。**任何 Provider 切換都會發出 `provider.switched` 事件並記錄於結果 — 絕不無聲換模型。**但非冪等工具開始執行後禁止切換 Provider，以免 fallback 重放副作用。

## 7. Capability Negotiation

`GET /v1/profiles` 回傳每個 profile 的 CapabilitySet:

`text, streaming, structuredOutput, tools, files, codingAgent, sessionResume, approval, cancellation, usage, multimodalInput`

值為 `true`(原生)/ `'emulated'`(Gateway 補足,如 instruct+validate+repair)/ `false`(路由時直接拒絕,不假裝支援)。

## 8. Output Contract

- `text` / `stream_text`:純文字,串流以 `message.delta` 事件送出
- `json`:最終文字解析為 JSON 並以 `outputSchema` 驗證;Provider 無原生保證時走 emulated(注入 schema 指示 + 驗證 + 至多 `repairAttempts` 次修復輪),結果一律再驗證並發出 `output.validated{ok, repaired}`
- `composite`:`{ json, text }`
- Tool Calls 與事件串流見 §4/§5;Artifact 以 `file_ref` context/引用表示(gateway 不代抓)

## 9. Session 與 Run 生命週期

Run 狀態機:`accepted → queued? → running ⇄ awaiting_tool/awaiting_approval → completed | failed | cancelled`。

每個 Run 都有:deadline(`timeoutMs`)、`maxSteps`、`maxToolCalls`、取消訊號、重試預算(僅 retryable 錯誤，且尚未跨越非冪等工具執行邊界)、每 App 併發上限與全域佇列 — **不存在無界 Agent Loop**。

Session:`POST /v1/sessions` 建立;Run 帶 `sessionId` 即接續。API 型 Provider 用正規化 transcript;CLI 型 Provider 映射原生 session(claude `--resume`、codex `exec resume`),記於 `providerSessionId`。Gateway 重啟後,飛行中的 Run 標記 `failed(gateway.offline, retryable)` — 事件可完整重播,client 以 `followRun`/`afterSeq` 恢復。

## 10. Connection Profile

`profileId, name, providerId, kind(official_api | subscription_local | custom_endpoint | mock), model, apiKeyRef(環境變數名,永不存原始金鑰), baseUrl, params, enabled, warnings[], environments[]`。

## 11. Usage 與 Rate Limit

Provider 回報的 usage 以 `usage.updated` 事件與 run 結果附帶(`inputTokens/outputTokens/cachedInputTokens/costUsd, providerReported`),並彙整到每日 usage snapshot(App × Profile)。Gateway 端 rate limit(憑證滑動視窗)、併發與每日配額超限回 `auth.rate_limited` / `queue.rejected`,附 `retryAfterMs`。

## 12. Error Contract

所有錯誤:`{ code, message, retryable, providerId?, runId?, details? }`,`code` 為封閉列舉(見 `errors.ts`,約 40 個),HTTP 對映見 `server/src/http.ts`。Adapter 回報未知代碼會被正規化為 `provider.error`。常用:

- 驗證:`input.validation_failed` `output.validation_failed` `tool.validation_failed` `context.validation_failed`
- 授權:`auth.invalid_credential` `auth.expired` `auth.revoked` `auth.scope_denied` `auth.origin_denied` `auth.rate_limited`
- 供應商:`provider.not_logged_in` `provider.quota_exhausted` `provider.rate_limited` `provider.unavailable` `provider.timeout`
- 執行:`run.timeout` `run.cancelled` `run.max_steps_exceeded` `idempotency.conflict` `routing.no_candidate` `queue.rejected`
- 基礎設施:`gateway.offline` `relay.unavailable` `feature.disabled`

## HTTP / WS 介面摘要

公開(`Bearer fgk_…` 或 `fgt_…`):

```
POST /v1/auth/token            憑證換短效 token(預設 15 分鐘)
POST /v1/pair                  配對碼換裝置憑證(一次性)
GET  /v1/meta | /v1/tasks | /v1/profiles
POST /v1/runs                  (Idempotency-Key header 支援)
GET  /v1/runs, /v1/runs/:id, /v1/runs/:id/events?afterSeq=
POST /v1/runs/:id/cancel, /v1/runs/:id/tool-results
POST /v1/sessions, GET /v1/sessions/:id
GET  /v1/approvals, POST /v1/approvals/:id/resolve(需 scope approvals:resolve)
WS   /v1/ws?token=…            ops: subscribe/unsubscribe/tool_result/approval/ping
```

`GET /v1/runs/:id/events` 一次最多回 1000 筆（`limit` 可設 1–1000）。回應含 `nextAfterSeq` 與 `hasMore`：`hasMore` 為 true 時，用 `afterSeq=nextAfterSeq` 繼續取，直到 `hasMore` 為 false。SDK 的 `allEvents()` 會自動分頁。`afterSeq`／`limit` 不是合法整數時回 400 `request.invalid`。WS `subscribe` 會在伺服器端把整段 backlog 分頁送完，再接上即時事件，seq 不會跳號。

管理(`x-admin-token`,預設僅 loopback):`/admin/api/*` — overview、providers(+test)、profiles、apps、credentials(issue/revoke/rotate)、pairings、tasks、tools(+simulate)、schema-test、test-run、runs、sessions、approvals、usage、audit、settings、relay、diagnostics;`/admin/ws` 為全事件即時串流。
