# ADR-0001: Node 24 + TypeScript monorepo、內建 SQLite、極少相依

日期:2026-07-12 · 狀態:Accepted

## 背景
FluxGate 主要跑在使用者的 Windows 本機,需要:官方 OpenAI/Anthropic SDK、可靠地驅動 `claude`/`codex` CLI 子程序、長連線(WS)、零痛苦安裝。

## 決策
- **Node.js ≥ 24 + TypeScript**,npm workspaces monorepo;執行走 `tsx`(dev 與 prod 同路徑),`tsc --noEmit` 做型別把關。不設打包步驟 — 私人自架服務,消除 build drift 比發佈產物重要。
- **儲存用 Node 內建 `node:sqlite`**(WAL)。零原生編譯相依(better-sqlite3 在 Windows 上常見 ABI 痛點)、同步 API 簡化 seq 配號(`UPDATE … RETURNING` 原子遞增)。標記 experimental 但 API 自 22.5 起穩定;以 Db 類別薄封裝,必要時可換驅動。
- **HTTP 用 node:http + 自寫 ~100 行 router**,不用 Fastify/Express:路由量固定、需要與 `ws` upgrade 及 SSE 精細整合,框架帶來的相依與版本面積大於收益。
- 相依清單(runtime):`zod`、`ajv`(+formats)、`ws`、`openai`、`@anthropic-ai/sdk` — 全部有明確不可自寫的理由。SDK 套件零相依。

## 取捨
- 放棄 Python/Go:官方 Claude Code/Codex 的程式化生態與型別化 SDK 在 Node 最完整。
- 放棄編譯發佈:換得 dev=prod 一致;代價是啟動需 tsx(可接受,已在 devDependencies)。
