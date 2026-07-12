# ADR-0005: 憑證分層(fgk/fgt/配對)與單程序執行模型

日期:2026-07-12 · 狀態:Accepted

## 憑證
- **fgk**(`fgk_<id>.<secret>`):per-app、只存 sha256、顯示一次;所有限縮(task/tool/profile/origin/env/併發/rate/到期/裝置)掛在 spec 上,驗證時整組載入。
- **fgt**:HMAC 短效 token,for 瀏覽器/低信任端;無伺服器端 session 表(claims 自含 + 撤銷經由背後 credential 檢查 — 撤 fgk 即殺其所有 fgt)。
- **裝置配對**:一次性短碼換長效裝置憑證,解決「無後端的 A」;TTL 與允許與否由 manifest 控制。
- 未採 OAuth2/OIDC 全套:單一使用者的個人閘道,標準 AS 的複雜度(client 註冊、consent、JWKS)無對應收益;fgt 的形狀刻意接近 JWT,未來要換成標準 OIDC 可平移。

## 執行模型
- **單程序、in-memory 佇列與審批 waiter,SQLite 為唯一持久層。** 個人規模(個位數併發)下,外部佇列(Redis/BullMQ)只添運維負擔。
- 崩潰語義誠實:重啟即把飛行中 run 標 `failed(gateway.offline, retryable)`,不假裝可以無縫續跑 provider 串流;client 以事件重播 + 冪等鍵安全重試。
- 佇列/併發:per-app 上限 + 全域上限 + 有界佇列(滿了回 `queue.rejected`)— 這是「不允許無界 agent loop」在排程層的對應。
- 審批 waiter 不跨重啟(pending approval 的 run 會被崩潰恢復收掉),紀錄仍在 DB 供稽核。
