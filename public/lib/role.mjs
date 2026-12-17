// U2：目前登入角色（app.js 載入視圖前設定），供各視圖依角色隱藏無權按鈕。
// 後端仍為權限最終檢核；此處僅避免使用者看到點了才 403 的按鈕。
// 未設定（例如測試直接匯入視圖）視為唯讀，寫入按鈕不顯示。

let currentRole = null;

export function setCurrentRole(role) {
  currentRole = role ?? null;
}

export function getCurrentRole() {
  return currentRole;
}

/** 可做日常寫入（新增/編輯/收付款）：admin 與 operator。 */
export function canWrite() {
  return currentRole === 'admin' || currentRole === 'operator';
}

/** 僅管理者：刪除單據、備份/還原/稽核、設定、使用者管理、對帳作廢。 */
export function isAdmin() {
  return currentRole === 'admin';
}
