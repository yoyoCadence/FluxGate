# Provider 整合說明

## 能力矩陣

| 能力 | mock | openai (API) | anthropic (API) | codex (訂閱) | claude-code (訂閱) |
|---|---|---|---|---|---|
| text / streaming | ✅ | ✅ | ✅ | ✅ | ✅ |
| structuredOutput | emulated | ✅ 原生 json_schema | emulated | ✅ `--output-schema` | emulated |
| tools(FluxGate Tool Protocol) | ✅ | ✅ | ✅ | ❌(未橋接) | ❌(未橋接) |
| sessionResume | ✅ | ❌(transcript 重建) | ❌(transcript 重建) | ✅ `exec resume` | ✅ `--resume` |
| usage | ✅ | ✅ | ✅ | ✅ | ✅(含成本) |
| cancellation | ✅ | ✅ | ✅ | ✅(kill) | ✅(kill) |

`emulated` = Gateway 以「注入 schema 指示 + 驗證 + 有限修復輪」補足,結果仍一律經 JSON Schema 驗證;`❌` = 路由時直接拒絕,不假裝。

## OpenAI / Anthropic(官方付費 API)

- 官方 SDK(`openai` Responses API、`@anthropic-ai/sdk` Messages streaming)。
- 金鑰:Profile 只記 `apiKeyRef`(環境變數名);金鑰永不入庫、不入日誌。
- 錯誤映射:401/403 → `provider.not_logged_in`;429/insufficient_quota → `provider.rate_limited`/`provider.quota_exhausted`;5xx/overloaded → `provider.unavailable`(retryable)。

## Codex CLI(ChatGPT 訂閱)— feature flag,預設停用

整合方式(全部官方介面):
- 執行:`codex exec --json`(JSONL 事件)、結構化輸出 `--output-schema <file>`、續談 `codex exec resume <threadId>`
- 登入狀態:`codex login status`(exit code;**FluxGate 不讀 auth.json、不碰 OAuth token**)
- 安全:`--sandbox read-only` + 空白 scratch workspace(`data/<env>/workspace`)→ 任務無法寫你的檔案系統
- 隔離:`--ignore-user-config` → 你個人的 `~/.codex/config.toml`(模型 pin、hooks、MCP)不影響 Gateway 執行,auth 不受影響

## Claude Code CLI(Claude 訂閱)— feature flag,預設停用

- 執行:`claude -p --output-format stream-json --verbose --include-partial-messages`(官方 print 模式;逐 token 串流)
- 安全:`--tools ""` 停用全部內建工具 → 純文字/JSON 任務,無檔案系統存取;不使用任何 `--dangerously-*` 旗標
- 續談:`--resume <sessionId>`(session 映射由 Gateway 保存)
- 登入:CLI 自行管理(`claude` → `/login`)。沒有免額度的官方狀態查詢,所以狀態顯示 `unknown`,用 Admin UI 的 Connection Test(一次極小請求)驗證。

## ⚠️ 訂閱使用注意(請務必閱讀)

1. **額度**:這兩個 Provider 的用量計入你個人的 ChatGPT / Claude 訂閱額度。
2. **條款**:訂閱方案對程式化使用的允許範圍可能隨時間變動。FluxGate 的立場:技術可行性 ≠ 條款允許 — 啟用前請自行確認當下的官方條款;供個人自用、經由本人已登入的官方 CLI 是本整合的設計邊界,**任何情況都不要**把訂閱額度轉售或提供給他人使用。
3. **不確定就走 API**:每個 Task 的 routing 都能在不改業務邏輯的情況下切到 `openai-default`/`anthropic-default`(完成標準 15)。
4. FluxGate 承諾的邊界:不擷取/轉送/刷新 OAuth token、不模擬私人接口、不逆向未公開協議、不規避限制;登入與憑證儲存完全由官方 CLI 管理。
5. CLI 升級可能改變 JSONL 事件格式。Adapter 只依官方穩定欄位解析,`checkAvailability` 會回報版本;若解析失敗會得到明確的 `provider.error` 而非靜默錯誤。已驗證版本:Claude Code 2.1.201、codex-cli 0.140.0。

## Adapter 串流契約

每一輪 provider 串流必須以**恰好一個**終止事件結束：`done` 或 `error`。Core 依此判斷：

- 串流結束卻沒有 `done`：視為輸出可能不完整，run 以 `provider.error`（retryable）失敗，不會把部分文字標成完成。
- `done` 之後還有任何事件：`provider.error`（不可重試）。
- `stopReason: 'max_tokens'`：輸出被截斷，`provider.error`（不可重試），請調高 `maxOutputTokens` 或縮短任務。`stopReason: 'error'` 同樣失敗。
- 取消或逾時後 adapter 安靜返回：core 迴圈結束後會再查一次 AbortSignal，run 進入取消／逾時，而不是完成。

OpenAI 的 `response.incomplete`（`max_output_tokens`）回報為 `max_tokens`，其他原因（如內容過濾）與 refusal 回報為 `error`；Anthropic 的 `stop_reason: refusal` 同樣回報為 `error`，`max_tokens` 不再附帶可能被截斷的工具呼叫。

## Mock Provider

Deterministic、零額度,測試與展示用。以訊息指令控制行為:`MOCK:ERROR:<code>`、`MOCK:SLEEP:<ms>[:text]`、`MOCK:TOOL:<name>:<args>`、`MOCK:JSON:<json>`、`MOCK:BADJSON`,其他輸入回 `echo: <輸入>`(串流)。

## 未來 Provider

本機模型(Ollama/LM Studio 等 OpenAI 相容端點)可用 `custom_endpoint` profile 接 OpenAI adapter(設 `baseUrl` + `apiKeyRef` 任意值),或依 [integration-guide](integration-guide.md) 寫獨立 adapter。Codex `app-server`(JSON-RPC)與 Claude Code MCP 工具橋接列為未來工作(見 ADR-0003)。
