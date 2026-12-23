# Changelog

本專案的重要變更記錄於此。格式參考 Keep a Changelog；目前版本仍為 0.1.0，未發布變更集中在 `Unreleased`。

## [Unreleased]

### Security

- Relay 對未認證與格式錯誤的 frame fail closed：runtime schema 驗證、own-key token 查詢、protocol version 檢查、frame 與佇列上限，以及 callback 邊界錯誤攔截；惡意或損壞的輸入只會結束該連線，不再讓 Relay 或 connector 程序中止。
- 集中實作 App ∩ Credential effective permissions，統一套用於簽發、HTTP/WS、discovery、routing、approval 與 tool pipeline；Credential 不再能藉 Origin/Profile 覆蓋、Scope 聯集、Tool 漏檢或自訂 rate limit 放寬 App。
- Credential 簽發、配對建立/兌換與 Rotate 共用 narrowing validation；App environment、併發與 grants 會 fail closed，runtime 仍對舊資料重新取交集。
- App 端 tool call 現在只有在 schema、permission、scope 與必要人工審批全部通過後，才會透過 `tool.requested` dispatch；審批拒絕或逾時不再讓 SDK 提前執行副作用。
- 非冪等工具開始執行後，Run 不再因後續 Provider 錯誤自動重跑 attempt 或切換 fallback；最終錯誤會標為不可自動重試並要求人工核對副作用。

### Tests

- 新增 Relay malformed/fuzz frame、繼承鍵 gatewayId、版本不符、超大 frame、中斷上傳，以及 connector 無效 frame 與佇列上限的回歸測試。
- 新增 allowlist/grant 空陣列、簽發衝突、Manifest 收窄、pairing/rotation、task/profile discovery、routing、HTTP/WS approval、tool exposure/pipeline、同名/多版本 tool policy 與雙層 rate-limit 回歸測試。
- 新增 client side-effect tool 在 schema、task/credential permission、scope、審批拒絕與逾時時不得 dispatch，以及批准後事件順序的回歸測試。
- 新增「非冪等工具後 Provider 失敗」、「工具結果未知」及非 retryable fallback 反例，並驗證安全閘門拒絕與冪等工具仍維持原有 retry/fallback。

### Documentation

- 說明 effective permissions、Credential 空陣列語意、簽發時省略 grants 的行為，以及舊空 `origins`／`scopes` Credential 的 fail-closed 遷移注意事項。
- 建立 `task.md` canonical 任務基線，記錄全面程式碼審查後的優先工作與執行規則。
- 明確記錄 App tool 只會在安全閘門通過後成為可執行請求。
- 明確記錄非冪等工具的 run-level 不可重放邊界，以及整合端的人工處理方式。
