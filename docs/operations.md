# 營運手冊 — 啟動、建置、測試、部署、升級

## 環境

`FLUXGATE_ENV` = `dev`(預設)| `test` | `prod`。每個環境有獨立的:資料目錄 `data/<env>/`(SQLite、workspace、notes)、憑證(跨環境憑證直接被拒)、任務環境鎖(`environments`)。設定優先序:內建預設 < `fluxgate.config.json`(`common` + 環境區段,見 `fluxgate.config.example.json`)< 環境變數。

## 日常指令

```bash
npm install               # 首次
npm run dev               # dev gateway(tsx watch,改码即重載)
npm start                 # 前景啟動(讀 FLUXGATE_ENV)
npm test                  # 全部測試(mock/fixture,零額度)
npm run typecheck         # tsc 全 monorepo
npm run example:chat      # 範例
npm run start:relay       # Relay 伺服器(雲端主機用)
```

## 啟動時發生什麼

1. 開啟/遷移 SQLite(`data/<env>/fluxgate.db`,WAL;遷移表 `migrations`)
2. 產生或載入 HMAC 金鑰與 admin token(印在終端機)
3. 種子資料(冪等,只補缺):5 個 Connection Profile、3 個示範 Task、2 個 gateway tool、console app;dev 另建 demo-app + 憑證
4. 崩潰恢復:上次飛行中的 run 標記 `failed(gateway.offline)`(事件可重播)
5. 綁定 `127.0.0.1:8787`;若設定了 relay 則啟動出站 connector

## Prod 模式(本機常駐)

```powershell
$env:FLUXGATE_ENV='prod'; npm start
```

建議用工作排程器/NSSM/pm2 常駐。prod 不建 demo 憑證;請在 Admin UI 正式註冊 App 並簽發憑證。備份 = 複製 `data/prod/`(先停機或用 SQLite backup)。

## Remote Connector Mode 部署

雲端主機(需 HTTPS 反向代理,如 Caddy/Nginx/Cloudflare Tunnel):

```bash
RELAY_CONNECTOR_TOKENS="home:$(openssl rand -hex 24)" RELAY_PORT=8790 npm run start:relay
```

本機 `fluxgate.config.json`:

```json
{ "prod": { "relay": { "url": "wss://relay.example/connector", "gatewayId": "home", "tokenEnv": "FLUXGATE_RELAY_TOKEN" } } }
```

設定 `FLUXGATE_RELAY_TOKEN` 後啟動;Admin UI → Relay 可看連線狀態(斷線自動指數退避重連)。部署的 A 應用 baseUrl 改為 `https://relay.example/g/home`,其餘不變。健康檢查:relay `/healthz`、gateway `/healthz`。

## 升級

1. `git pull`(或複製新版)→ `npm install` → `npm test`
2. 重啟。資料庫遷移自動執行(append-only 遷移清單在 `packages/core/src/db.ts`)
3. 協議相容:同 major(fluxgate/1.x)向後相容;SDK 舊版可繼續打新 gateway
4. CLI Provider:升級 `claude`/`codex` 後到 Admin UI → Providers 跑 Connection Test 驗證

## 疑難排解

| 症狀 | 處理 |
|---|---|
| 埠被占用(EADDRINUSE) | `netstat -ano \| findstr :8787` → 結束舊程序,或換 `FLUXGATE_PORT` |
| Provider unavailable | Admin UI → Providers 看 detail(缺 API key / CLI 未安裝 / flag 未開 / 未登入) |
| 訂閱 Provider 失敗 | 先跑 Connection Test;`provider.not_logged_in` → 到終端機跑 `codex login` / `claude` 內 `/login` |
| Run 卡住 | Runs 頁取消;檢查 pending Approvals |
| 完整診斷 | Admin UI → Diagnostics(已遮罩,可直接匯出分享) |

日誌:stdout(結構化前綴 `[fluxgate:level]`);`*.log` 已在 .gitignore。
