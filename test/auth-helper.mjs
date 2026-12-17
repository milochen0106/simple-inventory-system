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
// 測試輔助：把目前 schema（v14，單位成本毫分）降回 v13 以前形狀，
// 供「建庫→降版號→重跑遷移」型舊版模擬測試忠實模擬遷移前資料庫：
// 單位成本欄位改名 *_milli → *_twd 且值 half-up 至分（毫分→分），
// 即 v14 前程式實際儲存的整數分值（例：平均成本快取 35302857 毫分 → 35303 分）。
const COLUMNS = [
  ['products', 'avg_cost_milli', 'avg_cost_twd'],
  ['purchase_items', 'landed_unit_cost_milli', 'landed_unit_cost_twd'],
  ['return_items', 'unit_cost_milli', 'unit_cost_twd'],
  ['sale_item_components', 'unit_cost_milli', 'unit_cost_twd'],
  ['return_item_components', 'unit_cost_milli', 'unit_cost_twd'],
  ['inventory_adjustments', 'unit_cost_milli', 'unit_cost_twd'],
];

export function downgradeUnitCostColumns(db) {
  const tables = new Set(
    db.prepare("select name from sqlite_master where type = 'table'").all().map((r) => r.name),
  );
  for (const [table, milli, cents] of COLUMNS) {
    if (!tables.has(table)) continue;
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);
    if (!cols.includes(milli)) continue;
    db.exec(`UPDATE ${table} SET ${milli} = (${milli} + 500) / 1000 WHERE ${milli} IS NOT NULL`);
    db.exec(`ALTER TABLE ${table} RENAME COLUMN ${milli} TO ${cents}`);
  }
}
