// HTTP 測試共用：首次設定＋登入，取得工作階段 Cookie。
//
// 用法（於 startServer 之後）：
//   const { cookie } = await setupAdmin(baseUrl);
//   const fetch = authedFetch(cookie);   // 之後沿用原本的 fetch(...) 呼叫寫法
//   const { cookie: readerCookie } = await login(baseUrl, 'reader', 'Reader1234');

export async function login(baseUrl, username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json().catch(() => ({}));
  const raw = res.headers.getSetCookie?.()?.[0] ?? res.headers.get('set-cookie') ?? '';
  return { status: res.status, cookie: raw.split(';')[0], body };
}

export async function setupAdmin(baseUrl, username = 'admin', password = 'Admin1234') {
  const setup = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!setup.ok) {
    throw new Error(`首次設定失敗：${setup.status} ${await setup.text()}`);
  }
  const result = await login(baseUrl, username, password);
  if (result.status !== 200 || !result.cookie) {
    throw new Error(`管理者登入失敗：${result.status} ${JSON.stringify(result.body)}`);
  }
  return { ...result, user: result.body.data.user };
}

/** 回傳帶 Cookie 的 fetch 包裝（供既有 HTTP 測試沿用原本的呼叫寫法）。 */
export function authedFetch(cookie) {
  return (url, opts = {}) => fetch(url, {
    ...opts,
    headers: { ...(opts.headers || {}), Cookie: cookie },
  });
}
