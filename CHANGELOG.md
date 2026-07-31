# Changelog

本專案的重要變更記錄於此。格式參考 Keep a Changelog；目前版本仍為 0.1.0，未發布變更集中在 `Unreleased`。

## [Unreleased]

### Security

- App 端 tool call 現在只有在 schema、permission、scope 與必要人工審批全部通過後，才會透過 `tool.requested` dispatch；審批拒絕或逾時不再讓 SDK 提前執行副作用。
- 非冪等工具開始執行後，Run 不再因後續 Provider 錯誤自動重跑 attempt 或切換 fallback；最終錯誤會標為不可自動重試並要求人工核對副作用。

### Tests

- 新增 client side-effect tool 在 schema、task/credential permission、scope、審批拒絕與逾時時不得 dispatch，以及批准後事件順序的回歸測試。
- 新增「非冪等工具後 Provider 失敗」、「工具結果未知」及非 retryable fallback 反例，並驗證安全閘門拒絕與冪等工具仍維持原有 retry/fallback。

### Documentation

- 建立 `task.md` canonical 任務基線，記錄全面程式碼審查後的優先工作與執行規則。
- 明確記錄 App tool 只會在安全閘門通過後成為可執行請求。
- 明確記錄非冪等工具的 run-level 不可重放邊界，以及整合端的人工處理方式。
