# ADR-0004: Remote Connector = 出站 WSS 隧道的極簡自架 Relay

日期:2026-07-12 · 狀態:Accepted

## 背景
部署在網路上的 A 應用要打到家中電腦的 gateway,且:不開家用路由器埠、Relay 不得持有供應商憑證、與本機模式共用協議。

## 決策
自寫極簡 Relay(~300 行)+ gateway 內建 connector:
- Connector 由本機**主動出站** WSS 到 relay `/connector`,以 gatewayId+token 註冊(常數時間比較;新連線頂替舊連線)。
- Relay 把 `/g/:gatewayId/*` 的 HTTP 以 JSON 幀(`req` / `res-start|chunk|end`,body base64)轉進隧道;connector 對本機 loopback 重放並串流回傳 → SSE/長回應原生可用。
- App 的 WebSocket(`/v1/ws`)以 `ws-open/ws-msg/ws-close` 幀透傳;connector 端在本地 WS 開啟前**緩衝**訊息(實測抓到的順序 bug)。close code 經消毒(1004–1006 不可上線)。
- 斷線:connector 指數退避+抖動重連;app 端 SDK 靠 afterSeq 重播無縫接續。憑證錯誤(reject)則停止重試,不打爆 relay。
- Relay 職責僅:connector 認證、路由、轉送、健康檢查。無資料庫、無任務狀態、無供應商憑證;app 的 gateway 憑證僅以 TLS 過境。

## 未採方案
- Cloudflare Tunnel / Tailscale:很好,但引入第三方帳號與網路面;本 Relay 不排斥與其並用(直接把 relay 換成 tunnel 亦可,協議不變)。
- 讓 relay 驗證 app 憑證:需要同步憑證庫到雲端,違反「relay 極簡且無祕密」原則。
