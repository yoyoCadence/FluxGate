# AI 整合 Prompt:為現存應用 A 加入可切換的 AI Connection 與 FluxGate 整合

> **使用方式**:要讓 AI(Claude Code、Codex 等)幫你的某個現存應用接入 FluxGate 時,
> 把「下方分隔線之後的全部內容」複製給 AI,並在最前面補上兩件事:
> 1. 該應用的位置(repo 路徑或 URL)
> 2. FluxGate 的存取方式(本機 `http://127.0.0.1:8787`,或 Relay `https://<relay>/g/<gatewayId>`)
>
> 此 prompt 已對照 FluxGate 實際實作(fluxgate/1.0)校準;文末「FluxGate 整合事實表」
> 是 AI 不需要猜測的正確接口資訊。FluxGate 本身的文件在
> <https://github.com/yoyoCadence/FluxGate> 的 `docs/`。

---

# 任務:為現存應用 A 加入可切換的 AI Connection 與 FluxGate Gateway 整合

你是一名資深軟體架構師、AI Application Engineer、資安工程師與產品設計師。

請完整閱讀目前的現存應用程式 A,包括:專案目標、目前功能、使用者流程、前後端架構、部署方式、資料模型、認證方式、API、現有 AI 整合、現有測試、安全限制、專案文件、Git 狀態與未完成工作。

你的任務不是機械式增加一個 API Key 輸入框。你需要理解這個 A 的真正用途,判斷哪些具體功能需要 AI、每個功能需要什麼輸入輸出契約,以及如何讓它同時支援:

1. 使用者自己的官方付費 API(OpenAI / Anthropic)。
2. 我的 Personal AI Gateway「FluxGate」,使用 FluxGate Gateway Credential(`fgk_…`)呼叫我自己的 Provider/訂閱 Runtime。
3. 未來其他相容 Provider。

請保留現有專案的優點、資料結構、風格與功能。不要大規模重寫無關模組,不要破壞既有資料,不要為了套用通用架構而犧牲這個 A 的實際使用體驗。

## 一、先理解,再實作

先審查整個專案並建立一份簡潔但完整的 AI Integration Assessment,至少回答:

- A 的核心產品目的;哪些功能真正需要 AI、哪些不應使用 AI。
- 每個 AI 功能是聊天、分類、提取、生成、判斷、Agent、Tool Use 或其他類型。
- 每個功能需要的 Context、輸出模式;哪些輸出必須使用 JSON Schema;哪些動作有副作用;哪些 Tool 需要人工批准;哪些資料屬於敏感資料。
- A 是純前端、具有後端、Serverless、桌面應用或其他架構;目前如何部署;從不同裝置使用時,祕密應放在哪裡。
- FluxGate 離線時應如何處理;Official API 與 FluxGate 應如何切換;目前架構中是否已有可重用的 Provider abstraction。

完成分析後直接實作,不要只提交評估文件。若現有專案已有合理設計,延續它,不要為了符合你的偏好任意換框架。

## 二、Connection Profile(A 端)

請將 A 端的 AI 連線設計成 Connection Profile,而不是散落的 Key 判斷。至少支援:Official OpenAI API、Official Anthropic API、FluxGate Personal Gateway、(若此專案確實需要)Custom compatible provider。

每個 Profile 可依實際需要包含:Name、Provider type、Protocol/adapter、Base URL、Credential reference、Default model、Capability metadata、Environment、Enabled state、Test status。

- 不要根據 Key 字首猜測 Provider。
- 不要把正式 API URL、FluxGate URL、模型名稱或能力假設散落在各功能模組中。
- 注意層次:**A 端的 Connection Profile 是「打官方 API」vs「打 FluxGate」的切換**;FluxGate 內部另有自己的 Connection Profile(選哪個 Provider/訂閱),A 不需要、也不應該重複管理 FluxGate 內部的路由 — 頂多在請求中傳 `profileId`(僅當任務的 routing 是 `user_selected`)。

## 三、祕密管理

如果 A 是部署在網路上的應用:

- 正式 API Key 與永久 FluxGate Credential(`fgk_…`)不得放入瀏覽器 Bundle、不得存前端 Local Storage 作為正式方案、不得提交到 Git、不得放在會暴露給前端的環境變數。
- 優先透過 A Backend、BFF 或 Serverless Function 呼叫 AI;瀏覽器只使用 A 自己的使用者 Session。
- 走 FluxGate 時,瀏覽器端正式方案是:A 後端以 `POST /v1/auth/token` 用 fgk 換 15 分鐘短效 `fgt_…` token 給前端;或使用 SDK 的 `client.exchangeToken()`。

若 A 確實沒有後端,請評估:是否應新增最小 Backend/Serverless Layer;或使用 FluxGate 的 **Device Pairing**(閘道管理者在 Admin UI 產生一次性配對碼,裝置以 `FluxGateClient.pair(baseUrl, code, deviceName)` 兌換長效裝置憑證,存入裝置安全儲存);或只能將該功能限制為本機個人模式。

不得用「只有我自己會用」當成把永久 Key 放進公開前端程式碼的理由。

## 四、FluxGate 整合

**不要假設接口格式 — 文末「FluxGate 整合事實表」就是正確接口**;更完整的規格在 FluxGate repo 的 `docs/protocol.md` 與 `docs/integration-guide.md`,SDK 原始碼在 `packages/sdk/`(TypeScript、零相依,可直接複製進 A 專案或以 git dependency 引用;非 TS 專案按事實表的 REST/WS 介面實作薄 client 即可)。

為本 A 建立唯一 App Identity,並**產出一份 App Manifest JSON**(欄位見事實表),描述:App ID、version、environments、allowed origins、需要的 tasks/tools/scopes、concurrency 與每日配額、data sensitivity 與 retention、pairing 設定。

注意:**Manifest 與 Task Contract 是由 FluxGate 管理者(我)在 Admin UI/API 註冊的**,不是 A 自行註冊。你的交付物是:manifest JSON 檔 + task contract JSON 檔 + 一段「請在 FluxGate Admin 註冊這些檔案,然後簽發 credential」的操作說明(放進 A 的文件)。

若 FluxGate 尚未啟動、未配對或不可用,UI 應提供清楚的設定、測試與錯誤狀態。

A 可能從不同裝置使用,而 FluxGate 通常在我的個人電腦運作。**不要假設部署型網頁可以直接呼叫 localhost**:部署型 A 一律走 Relay base URL(`https://<relay>/g/<gatewayId>`);只有當 A 與 FluxGate 確實在同一台裝置時,才使用 `http://127.0.0.1:8787`。兩者的 API、憑證與 SDK 完全相同,只差 baseUrl — 請把 baseUrl 做成可設定。

## 五、逐項建立 AI Task Contract

不要使用一個全能 Prompt 處理所有功能。請根據這個 A 的實際需求,為每個 AI 功能建立版本化 Task Contract(JSON,schema 見事實表),合理定義:Task ID、Version、Purpose、Input Schema、Context Schema、Output mode、Output Schema、Allowed tools、Required capabilities、Routing policy、Timeout、Maximum steps、Retry policy、Idempotency、Approval policy、Data retention、Failure behavior、Test cases。

- 不要硬套固定欄位或固定數量,依功能複雜度設計。
- Task Contract 不應綁死特定 Provider(routing 用 `preferred`/`capability`,除非該功能確實依賴獨有能力)。
- 同一功能應能在 Official API、FluxGate 各 Provider 之間切換而不改 A 的業務程式。

## 六、Context Builder

為每個 AI 功能建立清楚的 Context Builder。不要把整個資料庫、整個專案或所有使用者資料無差別傳給模型。

FluxGate 的 Context Protocol 已內建:sensitivity(**`secret` 一律拒送 Provider**)、providerAllowlist、expiresAt、truncation、secret redaction。A 端要做的是:只挑選任務真正需要的資料、正確標注 sensitivity 與 truncation、傳 reference 而非大塊 inline 資料。若 A 有領域資料(合法值、約束、業務規則),應明確提供,而不是讓模型憑空猜測。

## 七、輸出設計

- **Text / Streaming**:聊天、說明、摘要 — 訂閱 `message.delta` 事件。
- **Structured JSON**:分類、提取、設定產生 — outputMode `json` + outputSchema;FluxGate 會做 Schema 驗證與受限修復,但 **A 仍必須在收到後驗證自己的業務規則**(enum、範圍、關聯),不直接相信模型輸出。
- **Tool Calls**:AI 需要 A 執行現有功能時使用;有副作用的 Tool 應標 `sideEffects: true`(FluxGate 會強制審批)。模型不得繞過 A 的業務邏輯。
- **Event Stream**:聊天串流、多步 Agent、進度、審批、取消 — **A 只處理 FluxGate 的正規事件**(見事實表),永不依賴 Claude/Codex/OpenAI/Anthropic 的原始事件格式。

## 八、Tool 設計

只暴露真正必要且邊界清楚的能力。每個 Tool 定義:唯一名稱與版本、明確 Description、Input/Output Schema、requiredScopes、side-effect 分類、approval policy、idempotency、timeout、audit 設定(schema 見事實表)。

- Tool 應呼叫 A 已存在的 Service/Use Case,不要複製業務邏輯。
- 不要讓模型直接組合任意 SQL、Shell 或內部 URL;若 AI 只需要產生參數,讓 AI 回傳結構化資料,由 A 的既有程式執行。
- A 端執行的工具(`execution.location: "app_client"` 或 `"app_backend"`)在 Manifest 的 `registeredTools` 宣告;FluxGate 先完成 Schema/權限/scope/必要審批，通過後才發出可執行的 `tool.requested` 事件；A 以 SDK `toolHandlers` 或 `POST /v1/runs/:id/tool-results` 回傳，結果驗證與稽核仍由 FluxGate 管線處理。被拒絕或未獲批准的 call 不會送到 A 執行。
- `idempotent:false` 的工具一旦開始執行，同一 live Run 收到後續 Provider error 時，FluxGate 會阻止 retry/fallback；即使工具回傳錯誤或逾時，也必須先人工核對副作用，不能假設可安全重放。

## 九、Provider Capability

不要假設所有 Provider 支援相同功能。`GET /v1/profiles` 回傳每個 profile 的 capability(`true`/`'emulated'`/`false`,鍵見事實表)。執行前檢查本 Task 所需能力;不支援時:清楚告知使用者、提供可選 Connection、只有事先允許時才 Fallback、不要靜默切換模型、不要偽造不存在的能力。FluxGate 端的 fallback 一定伴隨 `provider.switched` 事件,A 應把「實際使用的 Provider」(`run.completed` 的 `profileId`/`providerId`/`model`)顯示給使用者。

## 十、UX

依照 A 現有設計語言加入必要介面,不要粗暴塞進工程師風格設定頁。至少考慮:AI Connection 選擇、Official API 與 FluxGate 切換、Credential status、Test connection、FluxGate online/offline、Pairing status、Task availability、Streaming state、Cancel、Retry、Validation error、Approval 呈現、Usage/quota warning、實際使用的 Provider、隱私/資料流向說明。

不要要求使用者每次使用功能都重新填 Key。Connection Profile 應可重用,但儲存方式必須安全。

## 十一、錯誤與離線策略

FluxGate 的錯誤是封閉列舉 `{code, message, retryable}`(常用碼見事實表);SDK 拋 `FluxGateApiError`。A 端至少區分呈現:認證失敗/憑證被撤銷、FluxGate 離線(`gateway.offline`,retryable)、Relay 離線、Provider 未登入/離線、額度耗盡(`provider.quota_exhausted`)、rate limited、能力不支援、輸入/輸出驗證失敗、Tool 被拒、審批被拒、逾時、已取消、內部錯誤。

不要把所有錯誤都顯示成「AI 發生錯誤」。嚴格依**該次錯誤實例**的 `retryable` 判斷，不可只憑 error code 自動重試或換 Provider。若 message 指出非冪等工具已開始，停止自動化並要求使用者先核對副作用，再明確建立新 Run 或採取補償動作；`idempotencyKey` 只去重建立 Run，不能讓 Tool 副作用變成冪等。其餘再依 A 的功能判斷是否可改用 Official API、離線完成、保留草稿或讓使用者換 Connection。

## 十二、測試

建立不依賴真實額度的 AI 測試環境:

- 走 FluxGate 時,對 dev gateway 的 `mock-default` profile 測試(免額度);FluxGate mock 指令:`MOCK:JSON:{...}`(固定 JSON)、`MOCK:TOOL:<name>:<args>`(觸發工具)、`MOCK:ERROR:<code>`(模擬錯誤,如 `provider.quota_exhausted`)、`MOCK:SLEEP:<ms>`(測逾時/取消)、`MOCK:BADJSON`(測修復輪)。
- 另建 A 內部的 Mock client 供單元測試;固定 Fixture。
- 覆蓋:Task Contract、輸入/輸出驗證、無效模型輸出、Tool Call、Tool 拒絕、審批、串流、取消、逾時、FluxGate 離線、Official API 失敗、能力不符、fallback、憑證處理、祕密洩漏檢查、既有功能回歸。
- 對具副作用的功能建立 Preview、Dry Run 或可驗證測試。

## 十三、遷移與相容性

如果 A 已有 AI 整合:先理解並保留可用能力、將 Provider-specific code 收斂到 Adapter、不要一次性刪除既有設定、提供 Migration、保持舊資料可讀、必要時提供 Compatibility Layer、清楚標示棄用流程。(若 A 目前直接打 OpenAI 相容接口且暫時不想重構,FluxGate 有部分相容的 `/compat/openai/v1/chat/completions` 可作過渡,但它不支援 tools/response_format — 完整能力要走原生 /v1 協議。)

如果 A 尚無 AI 整合:建立最小但正確的 abstraction,不要為想像中的數十個 Provider 過度工程,但不要把第一個 Provider 寫死在 UI 與業務邏輯內。

## 十四、文件

完成後更新或建立:AI integration architecture、Connection Profile 說明、FluxGate pairing/setup guide(含要交給 FluxGate 管理者註冊的 manifest/task JSON)、Official API setup guide、Task Contract 文件、Tool 文件、Data flow、Secret management、Error behavior、Testing guide、Deployment guide、Future extension guide。文件必須反映實際完成的程式。

## 十五、實作規則

1. 不要只給規劃,直接完成實作。
2. 不要破壞現有架構、資料與功能;不要在未理解專案前大規模重構。
3. 不要要求我先替你指定所有技術細節;對多種合理方案自行做專業判斷,並在關鍵架構決策中說明理由。
4. 不得將永久祕密放在公開前端;不得使用 Key 字首決定 Provider;不得讓模型輸出直接繞過 Schema 與業務驗證。
5. 不得假設 FluxGate 永遠在線;不得靜默 Fallback;不得記錄完整祕密。
6. 所有新增功能必須能被測試、取消、診斷和維護。
7. 完成後執行現有測試、建置、Lint、Type Check 與新增測試。

## 十六、完成標準

完成後,這個 A 應能:

1. 安全設定或選擇 Official API Connection。
2. 與 FluxGate 配對並選擇 FluxGate Gateway Connection。
3. 從不同裝置使用部署後的 A(經 Relay base URL)。
4. 不在瀏覽器暴露永久 API Key 或 fgk 憑證。
5. 根據自身功能傳送正確 Input 與最小必要 Context。
6. 使用適當的文字、結構化資料、Tool Call 或 Event Stream。
7. 驗證 AI 輸出後再進入既有業務程序。
8. 根據 Task Capability 選擇可用 Connection。
9. 清楚處理 FluxGate 離線、額度不足、驗證失敗與取消。
10. 顯示實際使用的 Provider/Connection。
11. 不因切換 Official API 與 FluxGate 而重寫業務功能。
12. 讓未來 Agent 能依文件新增下一個 AI Task,而不必重新研究整套整合方式。

請以這個 A 的實際產品目的為中心做設計。通用協議是基礎,不是目的。最終功能必須自然融入原本應用,而不是讓應用變成展示 AI 架構的樣品。

---

# 附錄:FluxGate 整合事實表(fluxgate/1.0 — 依此實作,不要猜)

**Repo 與文件**:<https://github.com/yoyoCadence/FluxGate> — `docs/protocol.md`(完整協議)、`docs/integration-guide.md`(接入步驟)、`packages/sdk/src/index.ts`(TypeScript SDK,零相依)、`packages/protocol/src/`(所有 schema 權威定義)。

**Base URL**:本機 `http://127.0.0.1:8787`;經 Relay `https://<relay-host>/g/<gatewayId>`。兩者 API 完全相同。

**認證**:`Authorization: Bearer <credential>`。長效 `fgk_…`(後端/裝置)、短效 `fgt_…`(瀏覽器;`POST /v1/auth/token {credential, ttlSeconds}` 兌換,預設 900s)。裝置配對:`POST /v1/pair {code, deviceName}` → 一次性回傳 fgk。瀏覽器請求的 `Origin` 必須在 App Manifest 的 `origins` 白名單內。

**核心端點**:
```
GET  /v1/meta                          → {name, protocolVersion:"fluxgate/1.0", env}
GET  /v1/tasks                         → 此憑證可用的任務(含 inputSchema/outputMode/outputSchema)
GET  /v1/profiles                      → 可用 profile + capabilities + available
POST /v1/runs                          → body: {taskId, input, taskVersion?, sessionId?, profileId?,
                                          context?, clientTools?, metadata?, idempotencyKey?}
                                          (Idempotency-Key header 亦可) → {run, deduped}
GET  /v1/runs/:id                      → {run}(status/output/usage/error/profileId/model)
GET  /v1/runs/:id/events?afterSeq=N    → {events, lastSeq, status}(append-only 重播)
POST /v1/runs/:id/cancel               → 取消
POST /v1/runs/:id/tool-results         → {callId, status:"ok"|"error", output?, error?}
POST /v1/sessions {sessionId?}         → {sessionId};run 帶 sessionId 即多輪
GET  /v1/approvals?status=pending      → 本 App 的審批(處理需 scope approvals:resolve)
POST /v1/approvals/:id/resolve         → {decision:"approved"|"denied", note?}
WS   /v1/ws?token=<credential>         → 送 {op:"subscribe", runId, afterSeq}
                                          收 {op:"event", event};送 {op:"tool_result", runId, result}
```

**事件型別**(event.type;每事件含 runId/seq/ts/payload):`run.accepted, run.queued, run.started, message.delta{text,channel}, tool.requested{call}, tool.started, tool.completed{result}, tool.failed, approval.required{approvalId,reason,expiresAt}, approval.resolved, output.validated{ok,repaired}, usage.updated{usage}, ratelimit.updated, provider.switched{fromProfileId,toProfileId,reason}, run.completed{output,outputMode,usage,providerId,profileId,model}, run.failed{error}, run.cancelled`。

**Capability 鍵**:`text, streaming, structuredOutput, tools, files, codingAgent, sessionResume, approval, cancellation, usage, multimodalInput`;值 `true | 'emulated' | false`。

**常用錯誤碼**(`error.code`,均含 `retryable`):`auth.invalid_credential, auth.expired, auth.revoked, auth.scope_denied, auth.origin_denied, auth.rate_limited, task.not_found, input.validation_failed, output.validation_failed, tool.permission_denied, approval.denied, approval.timeout, idempotency.conflict, routing.no_candidate, capability.unsupported, provider.not_logged_in, provider.quota_exhausted, provider.rate_limited, provider.unavailable, provider.timeout, run.timeout, run.cancelled, queue.rejected, gateway.offline, relay.unavailable, feature.disabled`。

**TypeScript SDK 最小用法**:
```ts
import { FluxGateClient, FluxGateApiError } from '@fluxgate/sdk'; // 或複製 packages/sdk

const client = new FluxGateClient({ baseUrl, credential }); // 或 { baseUrl, token }
const result = await client.run(
  { taskId: 'your.task', input: {...}, sessionId, idempotencyKey },
  {
    onEvent: e => { if (e.type === 'message.delta') append(e.payload.text); },
    toolHandlers: { your_client_tool: async (args) => ({ ... }) },
    onApprovalRequired: a => showBanner(a)
  }
); // → { output, outputMode, usage, providerId, profileId, model, events }
// 其他:client.exchangeToken() / createRun() / followRun(runId) / events(runId, afterSeq)
//       cancelRun() / createSession() / listTasks() / listProfiles() / FluxGateClient.pair()
// 斷線:SDK 自動重連 + afterSeq 重播;錯誤為 FluxGateApiError{code, retryable}
```

**Manifest / Task Contract / Tool 的 JSON 形狀**:見 repo `docs/protocol.md` §1/§2/§4 與 `packages/protocol/src/manifest.ts / task.ts / tool.ts`(zod 定義即權威;交付 JSON 檔給 FluxGate 管理者在 Admin UI → Apps/Tasks 註冊)。

**免額度測試**:對 `mock-default` profile 執行;輸入指令 `MOCK:JSON:{...}` / `MOCK:TOOL:<name>:<args>` / `MOCK:ERROR:<code>` / `MOCK:SLEEP:<ms>` / `MOCK:BADJSON` 模擬各種行為。FluxGate Admin UI 的「App 模擬器」可用真實憑證預演 A 的完整呼叫路徑。
