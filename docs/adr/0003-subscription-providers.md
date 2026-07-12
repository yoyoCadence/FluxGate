# ADR-0003: 訂閱型 Provider 走官方 CLI 程式化介面,預設停用

日期:2026-07-12 · 狀態:Accepted

## 背景
需求:在官方允許範圍內使用本人 ChatGPT 訂閱的 Codex 額度與 Claude 訂閱。候選方案:(a) 擷取 OAuth token 直打 API、(b) 逆向私有接口、(c) 官方 CLI 的機器可讀模式、(d) 官方 SDK(Claude Agent SDK / Codex app-server)。

## 決策
採 **(c) 官方 CLI 機器介面**,並排除 (a)(b) 為紅線:
- Codex:`codex exec --json`(JSONL)、`--output-schema`、`exec resume`;登入狀態只看 `codex login status` 的 exit code。
- Claude Code:`claude -p --output-format stream-json --include-partial-messages`;`--resume` 續談。
- 兩者皆:prompt 走 stdin(無 shell 注入面)、參數白名單、`shell:false` 直接 spawn .exe、逾時/取消 kill 子程序。
- 安全邊界:codex `--sandbox read-only` + `--ignore-user-config` + 空 workspace;claude `--tools ""`。**兩個 adapter 都不橋接 FluxGate Tool Protocol**(capability tools:false)— 未來可經 MCP 正式橋接,現在不假裝。
- **Feature flag 預設 off**,UI 顯示授權警告;條款不確定時一鍵改走官方 API profile(routing 不動業務邏輯)。

(d) 未採理由:Claude Agent SDK 會引入大型相依且與 CLI 版本耦合;Codex app-server 的 JSON-RPC 介面仍標示實驗性。CLI JSONL 是兩家目前文件化最穩的機器介面。已對 Claude Code 2.1.201 與 codex-cli 0.140.0 實測(2026-07-12,Connection Test 均回 "ok")。

## 已知後果
- CLI 升級可能改變事件欄位 → adapter 只依穩定欄位解析、availability 回報版本、解析失敗給明確 `provider.error`。
- Claude 登入狀態無免額度查詢 → 顯示 `unknown` + 使用者觸發的 Connection Test,不做會偷跑額度的自動探測。
