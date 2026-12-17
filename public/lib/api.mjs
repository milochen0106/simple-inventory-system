// API 客戶端：對 /api/* 發出 JSON 請求，失敗時 throw Error(json.error)。
import { anomalyDialog } from './dom.mjs';

const BASE = '';

async function requestRaw(method, path, body, extraHeaders = {}) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders },
  };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await fetch(`${BASE}${path}`, opts);
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text || '請求失敗' }; }
  if (!res.ok) {
    const err = new Error(data.error || '請求失敗');
    err.status = res.status;
    err.details = data.details;
    // D1：工作階段失效時回到登入頁（登入本身的 401 是帳密錯誤，留在登入頁顯示）。
    if (res.status === 401 && path !== '/api/auth/login' && typeof location !== 'undefined') {
      location.hash = '#/login';
    }
    throw err;
  }
  return data;
}

async function request(method, path, body, extraHeaders) {
  try {
    const data = await requestRaw(method, path, body, extraHeaders);
    return data.data ?? data;
  } catch (err) {
    // L1+M3：異常／信用警示 409 → 警示 modal＋備註必填，帶備註重送一次（不硬擋）。
    // 冪等鍵沿用原 header；首次攔截未建單，重送不會撞冪等衝突。
    const confirmCodes = ['ANOMALY_CONFIRM_REQUIRED', 'CREDIT_CONFIRM_REQUIRED'];
    const warnings = confirmCodes.includes(err.details?.code)
      ? [...(err.details.anomalies ?? []), ...(err.details.credit_warnings ?? [])]
      : null;
    if (!warnings?.length || !body || typeof body !== 'object' || typeof document === 'undefined') {
      throw err;
    }
    const note = await anomalyDialog(warnings);
    if (!note) {
      err.message = '已取消確認，未儲存。';
      throw err;
    }
    const data = await requestRaw(method, path, {
      ...body, anomaly_note: note, credit_note: note,
    }, extraHeaders);
    return data.data ?? data;
  }
}

export const api = {
  get: (path) => request('GET', path),
  // D6：分頁列表，回傳 { rows, meta }。
  getPage: async (path) => {
    const data = await requestRaw('GET', path);
    return { rows: data.data ?? [], meta: data.meta ?? null };
  },
  post: (path, body, extraHeaders) => request('POST', path, body, extraHeaders),
  put: (path, body) => request('PUT', path, body),
  del: (path) => request('DELETE', path),
};
