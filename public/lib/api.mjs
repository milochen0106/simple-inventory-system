// API 客戶端：對 /api/* 發出 JSON 請求，失敗時 throw Error(json.error)。

const BASE = '';

async function request(method, path, body) {
  const opts = { method, headers: { 'Content-Type': 'application/json; charset=utf-8' } };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await fetch(`${BASE}${path}`, opts);
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text || '請求失敗'; }; }
  if (!res.ok) {
    const err = new Error(data.error || '請求失敗');
    err.status = res.status;
    err.details = data.details;
    throw err;
  }
  return data.data ?? data;
}

export const api = {
  get: (path) => request('GET', path),
  post: (path, body) => request('POST', path, body),
  put: (path, body) => request('PUT', path, body),
  del: (path) => request('DELETE', path),
};
