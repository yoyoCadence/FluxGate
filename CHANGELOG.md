# Changelog

本專案的重要變更記錄於此。格式參考 Keep a Changelog；目前版本仍為 0.1.0，未發布變更集中在 `Unreleased`。

## [Unreleased]

### Security

- App 端 tool call 現在只有在 schema、permission、scope 與必要人工審批全部通過後，才會透過 `tool.requested` dispatch；審批拒絕或逾時不再讓 SDK 提前執行副作用。

### Tests

- 新增 client side-effect tool 在 schema、task/credential permission、scope、審批拒絕與逾時時不得 dispatch，以及批准後事件順序的回歸測試。

### Documentation

- 建立 `task.md` canonical 任務基線，記錄全面程式碼審查後的優先工作與執行規則。
- 明確記錄 App tool 只會在安全閘門通過後成為可執行請求。
