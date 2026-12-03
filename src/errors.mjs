// 全域錯誤型別。所有對使用者顯示的錯誤訊息一律使用繁體中文。
//
// code 對應 HTTP 語意，讓之後的 REST 層可以直接轉成狀態碼：
//   BAD_REQUEST → 400、NOT_FOUND → 404、CONFLICT → 409、LOCKED → 423
export class AppError extends Error {
  /**
   * @param {string} message 繁體中文錯誤訊息
   * @param {'BAD_REQUEST'|'NOT_FOUND'|'CONFLICT'|'LOCKED'} [code]
   * @param {unknown} [details] 額外資訊（例如衝突的單號、驗證失敗的欄位）
   */
  constructor(message, code = 'BAD_REQUEST', details = null) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.details = details;
  }
}
