# FluxGate — Personal AI Gateway & Agent Runtime

[![CI](https://github.com/yoyoCadence/FluxGate/actions/workflows/ci.yml/badge.svg)](https://github.com/yoyoCadence/FluxGate/actions/workflows/ci.yml)

FluxGate 是自架的個人 AI Gateway:用**單一版本化協議**(`fluxgate/1.0`)統一接入 OpenAI / Anthropic 官方 API、本人已登入的 **Codex CLI**(ChatGPT 訂閱)與 **Claude Code CLI**(Claude 訂閱),並為你的各個應用(A apps)提供 Task Contract、Tool Protocol、事件串流、審批、配額與稽核。

FluxGate 簽發的金鑰(`fgk_…`)只是 FluxGate 的存取憑證,**不是**任何供應商的 API Key;FluxGate **絕不**讀取、複製或轉送供應商的 OAuth Token — 訂閱登入完全由官方 CLI 自行管理。

## 畫面

> 實機截圖，`npm run dev` 後開啟 Admin UI 拍攝（`http://127.0.0.1:8787/admin`）。
> 畫面中不含任何憑證。

![Admin UI](docs/screenshots/admin.png)

Admin UI 總覽：Runs / Approvals / Apps / Credentials / Task Contracts 的即時計數，
以及每個 Connection Profile 的實際可用狀態——
截圖中只有 `mock-default` 可用，官方 API profile 明確標示「API key env var is empty」，
訂閱型 Provider（Claude Code / Codex）則因 feature flag 預設關閉而顯示未啟用。

## 快速開始

需求:Node.js ≥ 24。

```bash
npm install
npm run dev          # 啟動 dev gateway → http://127.0.0.1:8787
```

啟動時終端機會顯示:

- **Admin UI**:`http://127.0.0.1:8787/admin`(用顯示的 `fga_…` admin token 登入)
- **Demo credential**(僅 dev):`fgk_…`,同時存於 `data/dev/demo-credential.txt`

跑範例(預設路由到 deterministic Mock Provider,不耗任何額度):

```bash
npm run example:chat -- "你好"        # 簡單聊天(串流)
npm run example:chat                  # 互動式多輪(session)
npm run example:structured            # 結構化 JSON 輸出(schema 驗證)
npm run example:structured tools      # Tool loop(client tool + gateway tool)
```

測試與型別檢查:

```bash
npm test             # 70+ tests,全部走 Mock Provider 與 fixture,不耗真實額度
npm run typecheck
```

## 接上真正的 Provider

| Profile | 需要什麼 | 說明 |
|---|---|---|
| `openai-default` | 環境變數 `OPENAI_API_KEY` | 官方 Responses API(串流、tools、原生 structured output) |
| `anthropic-default` | 環境變數 `ANTHROPIC_API_KEY` | 官方 Messages API(串流、tools;structured output 為 emulated) |
| `codex-sub` | `codex login` + 在 Settings 啟用 | 官方 `codex exec --json`;沙盒 read-only、隔離個人 config |
| `claude-code-sub` | `claude` 已登入 + 在 Settings 啟用 | 官方 `claude -p --output-format stream-json`;內建工具停用 |
| `mock-default` | 無 | 測試/展示用,永遠可用 |

⚠️ **訂閱型 Provider 預設停用**。用量計入你的個人訂閱額度,且供應商條款可能變動 — 啟用前請閱讀 [docs/providers.md](docs/providers.md),再到 Admin UI → Settings 開啟(或設 `FLUXGATE_ENABLE_CODEX=1` / `FLUXGATE_ENABLE_CLAUDE_CODE=1`)。每個 Provider 都有 Admin UI 的 **Connection Test** 可驗證登入與連線(會消耗一次極小額度)。

API 金鑰只以**環境變數名稱**(`apiKeyRef`)記在 Connection Profile,金鑰本身永不落入資料庫或日誌。

## 三種運作模式(同一套協議、同一套 SDK)

1. **Direct Local Mode** — 同機應用直接呼叫 `http://127.0.0.1:8787`(預設只綁 loopback)。
2. **Remote Connector Mode** — 雲端部署一個極簡 Relay(`npm run start:relay`),本機 gateway **主動出站**連上它;部署在網路上的 A 應用改打 `https://relay/g/<gatewayId>/v1/…` 即可,**家用路由器不需開任何埠**,Relay 也接觸不到任何供應商憑證。
3. **Hosted Mode** — Gateway Core 與 Transport 解耦;要部署到受 HTTPS 保護的主機時,改綁定位址並在前面放 TLS 終結即可,協議不變。

```
A app ── SDK ──> [HTTPS Relay] ──(出站 WSS tunnel)──> 本機 FluxGate ──> Providers
                     └ 只做認證/路由/轉送                └ 憑證、審批、稽核都在本機
```

## 專案結構

```
packages/
  protocol/   fluxgate/1.0 協議:schemas、Error Contract、Capability、Provider 介面
  core/       Gateway 引擎:auth、routing、tool pipeline、run engine、events、approvals
  providers/  Adapter:mock、openai、anthropic、claude-code、codex
  server/     HTTP/WS API、OpenAI 相容 Facade、Admin UI、設定與種子資料
  relay/      Relay 伺服器 + 出站 Connector
  sdk/        A 應用用的 client SDK(零相依,Node/瀏覽器皆可)
examples/     simple-chat、structured-tools
docs/         協議規格、整合指南、安全、ADR、營運手冊
```

## 讓 AI 幫你的應用接入 FluxGate

要為某個現存應用(A app)加入「官方 API ⇄ FluxGate」可切換的 AI 整合時,**直接把 [docs/prompts/integrate-fluxgate.md](docs/prompts/integrate-fluxgate.md) 交給 AI**(Claude Code / Codex),補上該應用的位置與 FluxGate 的 baseUrl 即可。這份 prompt 已對照實際實作校準,文末附「整合事實表」(端點、事件、錯誤碼、SDK 用法),AI 不需要猜接口。

接入前後可用 Admin UI 的 **App 模擬器** 分頁:簽發一個真實憑證、以公開 `/v1` API 完整預演該 App 的呼叫路徑(任務發現 → Run → 串流 → 工具/審批 → 結果)。Admin UI 另有 **📖 說明** 分頁與各功能區的 <kbd>!</kbd> 圖示提供操作說明。

## 文件

- [docs/protocol.md](docs/protocol.md) — fluxgate/1.0 協議規格(Manifest、Task Contract、Context、Tool、Event、Output、錯誤碼)
- [docs/integration-guide.md](docs/integration-guide.md) — 如何接入一個新的 A 應用(含新增 Provider 指南)
- [docs/prompts/integrate-fluxgate.md](docs/prompts/integrate-fluxgate.md) — 交給 AI 的應用接入 prompt(含整合事實表)
- [docs/providers.md](docs/providers.md) — 各 Provider 整合方式、能力矩陣與訂閱注意事項
- [docs/security.md](docs/security.md) — 憑證模型、威脅模型、安全預設
- [docs/operations.md](docs/operations.md) — 啟動/建置/測試/部署/升級、環境區分
- [docs/adr/](docs/adr/) — 架構決策紀錄

## OpenAI 相容入口(部分相容)

簡單聊天應用可直接打 `POST /compat/openai/v1/chat/completions`(`model` 填 profileId)。此 Facade **明確標示部分相容**(回應含 `x-fluxgate-compat: partial`):不支援 tools/response_format,遇到會直接回 `capability.unsupported` 而不是假裝支援。完整能力請走原生 `/v1` 協議。
