# 整合指南 — 接入一個新的 A 應用

> 💡 **要讓 AI 代勞?** 把 [prompts/integrate-fluxgate.md](prompts/integrate-fluxgate.md) 交給 Claude Code / Codex,
> 它包含本指南的所有接口事實(端點、事件、錯誤碼、SDK),AI 可直接為你的應用完成整合。
> 接入前後可用 Admin UI 的「App 模擬器」以真實憑證預演完整呼叫路徑。

以一個部署在網路上的網頁應用「MyNotes」為例,走完全部流程。

## 1. 註冊 App Manifest

Admin UI → Apps → Manifest JSON(或 `POST /admin/api/apps`):

```json
{
  "appId": "mynotes",
  "name": "MyNotes",
  "origins": ["https://mynotes.example"],
  "allowedTasks": ["chat.basic", "demo.summarize"],
  "registeredTools": [],
  "scopes": [],
  "quotas": { "maxConcurrentRuns": 2, "maxRunsPerDay": 200, "maxRequestsPerMinute": 60 },
  "pairing": { "allowDevicePairing": true, "deviceCredentialTtlDays": 90 },
  "environments": ["dev", "prod"]
}
```

## 2. 簽發 Gateway Credential

Admin UI → Credentials → 簽發(或 `POST /admin/api/credentials {appId, name, expiresAt?, allowedTasks?, allowedProfiles?, allowedTools?, origins?, scopes?, maxConcurrentRuns?, rateLimit?}`)。Credential 只能收窄 App Manifest；超出 App 的值會被拒絕。

allowlist (`allowedTasks`／`allowedProfiles`／`allowedTools`) 的 `[]` 表示不額外限制；grant (`origins`／`scopes`) 的 `[]` 表示零授權。省略 grant 欄位會把 App 當下 grant 明確寫入新 Credential；若要建立 backend-only、無 Origin／Scope grant 的 Credential，請顯式傳入空陣列。

完整金鑰 `fgk_…` **只顯示一次**,存到你 A 應用後端的秘密管理。要收回存取:Revoke(立即生效);要換鑰:Rotate(舊鑰立即撤銷)。

## 3. 選擇串接形態

**(a) 有後端(建議)** — 憑證放後端;瀏覽器端用短效 token:

```ts
// backend (BFF)
const gw = new FluxGateClient({ baseUrl: GATEWAY_URL, credential: process.env.MYNOTES_FGK });
app.post('/api/ai-token', auth, async (req, res) => res.json(await gw.exchangeToken(900)));

// browser
const { token } = await fetch('/api/ai-token', { method: 'POST' }).then(r => r.json());
const client = new FluxGateClient({ baseUrl: GATEWAY_URL, token }); // fgt_ 15 分鐘,Origin 受檢查
```

**(b) 無後端(裝置配對)** — Admin UI 對該 App 產生配對碼,裝置一次性兌換裝置憑證:

```ts
const credential = await FluxGateClient.pair(GATEWAY_URL, 'AB3D-79KM', 'my-tablet');
// 存入裝置安全儲存;有效期由 manifest.pairing 控制,可在 UI 個別撤銷
```

## 4. 執行任務(同一套程式碼適用本機與 Relay)

```ts
const client = new FluxGateClient({
  // Direct Local:  http://127.0.0.1:8787
  // Remote Relay:  https://relay.example/g/home
  baseUrl: GATEWAY_URL,
  credential
});

// 串流聊天(WS 自動重連 + afterSeq 重播)
const result = await client.run(
  { taskId: 'chat.basic', input: { message: '你好' }, sessionId, idempotencyKey: crypto.randomUUID() },
  {
    onEvent: (e) => { if (e.type === 'message.delta') append(e.payload.text); },
    toolHandlers: { get_local_time: () => ({ iso: new Date().toISOString() }) }, // client tools
    onApprovalRequired: (a) => showApprovalBanner(a)
  }
);

// 取消 / 斷線恢復
await client.cancelRun(runId);
const resumed = await client.followRun(runId);        // 程序重啟後接續
const { events } = await client.events(runId, lastSeq); // 純 REST 重播
```

錯誤都是 `FluxGateApiError { code, message, retryable }`。只對**該次錯誤實例**的 `retryable: true` 做退避重試，不可只看 `provider.*` code 推斷；同一 live Run 內，非冪等工具開始執行後，即使原始 Provider error 通常可重試，FluxGate 也會回 `retryable:false`。此時先讓使用者核對外部副作用，再明確建立新 Run 或採取補償動作。`Idempotency-Key` 只去重建立 Run，不能把 Tool 本身變成冪等。

## 5. 定義自己的 Task Contract

Admin UI → Tasks(或 `POST /admin/api/tasks`)。從現有契約複製最快;重點:

- `inputSchema` / `outputSchema` 寫嚴格一點 — Gateway 會擋掉不合規的輸入與輸出
- `routing.profiles` 依偏好排序;要允許故障轉移設 `allowFallback: true`(切換會有 `provider.switched` 事件)
- 升版:同 `taskId` 存多版本;請求端 pin `taskVersion`,同 major 相容,跨 major 拒絕
- 用 Task Test Console 與內嵌 `tests[]` 驗證後再開放 prod(`environments`)

## 6. 提供 App 端 Tool

1. Manifest `registeredTools` 加入定義(`execution.location: "app_client"` 或 `"app_backend"`)
2. Task 的 `allowedTools` 列入該名稱
3. SDK `toolHandlers` 提供實作 — schema 驗證、scope、審批、結果驗證與稽核都由 Gateway 管線處理

---

# 新增一種 Provider

1. 在 `packages/providers/src/` 實作 `ProviderAdapter`(見 `@fluxgate/protocol` 的 `provider.ts`):
   - `info` — 身分與**誠實的**整合說明
   - `capabilities(profile)` — 只宣告真的支援的能力(`'emulated'` 表示由 Gateway 補足)
   - `checkAvailability(profile)` — 安裝/版本/登入狀態(不要花額度)
   - `execute(spec, ctx)` — 把原生輸出正規化為 `ProviderEvent`(text_delta / tool_call / usage / session / done / error);用 `ctx.signal` 支援取消;錯誤碼用 Error Contract 內的代碼
2. 在 `createBuiltinAdapters()` 註冊(或伺服器組裝處傳入)
3. 建 Connection Profile(`providerId` 對上 `adapter.info.providerId`)
4. 原則:**只用官方 JSON/JSONL/SDK 介面,不解析終端畫面;不碰供應商 OAuth;能力不足就 `false`,不假裝**
5. 加 contract test(參考 `packages/core/test/helpers.ts` 的 FlakyProvider/OfflineProvider 寫法)

# 新增另一個 A 應用

重複本文件 §1–§4 即可;不同 App 之間由 Manifest、Credential、配額、scope 完全隔離,互看不到彼此的 run/session/approval。
