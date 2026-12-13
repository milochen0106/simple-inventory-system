// 目前請求的身分驗證上下文（D1）。
//
// 以 AsyncLocalStorage 傳遞，不經函式參數層層轉手：repo 層的 writeAudit
// 可直接讀到目前登入的使用者，而不需要改動全部 repo 函式的簽名。
// 併發請求各自有獨立上下文；CLI 指令碼、遷移、還原流程沒有上下文，
// getAuthUser() 回傳 null，稽核紀錄的 user_id 寫 NULL。
import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage();

/**
 * 在驗證上下文中執行 fn。
 *
 * @param {{ id: number, username: string, role: string } | null} user
 * @param {() => T} fn
 * @returns {T}
 */
export function runAuthContext(user, fn) {
  return storage.run(user ? { user } : {}, fn);
}

/** 取得目前請求的使用者，未登入或無上下文時回傳 null。 */
export function getAuthUser() {
  return storage.getStore()?.user ?? null;
}

/** 取得目前請求的使用者 id，未登入或無上下文時回傳 null。 */
export function getAuthUserId() {
  return getAuthUser()?.id ?? null;
}
