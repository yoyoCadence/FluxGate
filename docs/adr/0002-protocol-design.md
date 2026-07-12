# ADR-0002: 協議形狀 — zod 內部、JSON Schema 對外、封閉錯誤碼、append-only 事件

日期:2026-07-12 · 狀態:Accepted

## 決策
1. **協議物件用 zod 定義**(單一權威來源,parse 即防腐層):Manifest、Task Contract、Tool、Context、Event、Credential、Profile、Run。
2. **App 供給的 schema(task input/output、tool input/output)用純 JSON Schema + ajv 驗證**,不是 zod — A 應用可能是任何語言,JSON Schema 是唯一可攜格式(支援 draft-07 與 2020-12)。
3. **Error Contract 是封閉列舉**(~40 碼 + retryable)。Adapter 回報未知碼一律正規化為 `provider.error` — schema 不會因 provider 演化而破。
4. **事件 append-only + 每 run gapless seq,先落庫再 fan-out** — 「重播到 afterSeq、再接 live」永無縫隙或重複,是斷線恢復、崩潰恢復、relay 重連的共同基礎。傳輸心跳不落庫(不屬於 run 歷史)。
5. **Capability 三值制**(`true`/`'emulated'`/`false`):emulated 誠實標示由 gateway 補足(如 structured output 的 instruct+validate+repair);false 在路由層直接拒絕。拒絕「假裝相同」。
6. **Tool call 七步管線**是引擎的固定路徑,不是 adapter 責任 — 任何 provider 的 tool call 都經同樣的驗證/權限/審批/稽核。

## 取捨
- 每 run 單調 seq(而非全域 log)簡化並行與清理;跨 run 排序用 ts + runId 已足夠(個人規模)。
- promptTemplate/systemPrompt 放進 Task Contract:prompt 行為隨契約版本化,代價是契約較大 — 值得。
