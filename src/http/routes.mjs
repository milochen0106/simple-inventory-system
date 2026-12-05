// HTTP 路由處理：把 repo 函式接上 REST 端點，將 AppError 轉成 JSON 錯誤回應。
//
// 回應格式：
//   成功：{ data: ... }
//   錯誤：{ error: "中文訊息", details?: any }  (400 / 404 / 409 / 423 / 500)
//   500 時只回「系統發生錯誤，請重試」，完整錯誤寫 console.error，不洩漏堆疊。

import { AppError } from '../errors.mjs';
import { tx } from '../db.mjs';
import { backupDb, pruneBackups } from '../backup.mjs';
import { createReadStream, readdirSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** 將單一 CSV 欄位進行引號處理（包含逗號、換行、引號時需包裹）。 */
function csvField(value) {
  const s = value == null ? '' : String(value);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/** 將記錄陣列轉為 CSV 文字（第一列為標題）。 */
function toCsv(rows, fields) {
  const lines = [fields.map((f) => csvField(f)).join(',')];
  for (const row of rows) {
    lines.push(fields.map((f) => csvField(row[f])).join(','));
  }
  return lines.join('\r\n');
}

/** CSV 解析器：支援引號、逗號及引號欄位中的換行。 */
function parseCsvText(text) {
  const source = String(text).replace(/^\uFEFF/, '');
  const records = [];
  let record = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"' && field === '') {
      quoted = true;
    } else if (char === ',') {
      record.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      record.push(field);
      if (record.some((value) => value !== '')) records.push(record);
      record = [];
      field = '';
      if (char === '\r' && source[i + 1] === '\n') i++;
    } else {
      field += char;
    }
  }

  if (quoted) throw new Error('CSV 引號未結束');
  record.push(field);
  if (record.some((value) => value !== '')) records.push(record);
  if (records.length === 0) return { headers: [], rows: [] };

  const headers = records[0].map((header) => header.trim());
  const rows = [];
  for (const values of records.slice(1)) {
    const obj = {};
    for (let j = 0; j < headers.length; j++) {
      obj[headers[j]] = values[j] ?? '';
    }
    rows.push(obj);
  }
  return { headers, rows };
}

const STATUS_BY_CODE = {
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  LOCKED: 423,
};

/** 讀取請求 body（JSON），回傳解析後的物件；body 為空時回傳 {}. */
export function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (!body || !body.trim()) return resolve({});
      try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

/** 讀取有限大小的文字 body，避免 CSV 匯入無上限佔用記憶體。 */
function readTextBody(req, maxBytes = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new AppError('CSV 檔案不可超過 5 MB。', 'BAD_REQUEST'));
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

/** 回傳 JSON。 */
export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/** 回傳錯誤 JSON（AppError → 對應 status；其餘 → 500 + 通用訊息）。 */
export function sendError(res, err) {
  if (err instanceof AppError) {
    const status = STATUS_BY_CODE[err.code] ?? 500;
    const payload = { error: err.message };
    if (err.details != null) payload.details = err.details;
    sendJson(res, status, payload);
    return;
  }
  console.error('未預期錯誤：', err);
  sendJson(res, 500, { error: '系統發生錯誤，請重試。' });
}

/** 將查詢字串解析成物件。 */
export function parseQuery(queryString) {
  const params = {};
  if (!queryString) return params;
  for (const pair of queryString.split('&')) {
    const [k, v] = pair.split('=');
    if (k !== undefined) params[decodeURIComponent(k)] = v !== undefined ? decodeURIComponent(v) : '';
  }
  return params;
}

/** 建立 routes：routerouter.add(...) 的全部呼叫集中在此。repo 物件必須包含所有 repo 函式。 */
export function createRoutes({ router, repo, db }) {
  const r = repo;

  // ---------- 商品 ----------
  router.add('GET', '/api/products', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const products = r.listProducts(db, {
      q: q.q ?? '',
      material: q.material ?? '',
      low: q.low === 'true',
      includeInactive: q.includeInactive === 'true',
      sort: q.sort ?? '',
      dir: q.dir ?? '',
    });
    sendJson(res, 200, { data: products });
  });

  router.add('POST', '/api/products', async (req, res) => {
    const body = await readJsonBody(req);
    const id = r.createProduct(db, {
      name: body.name,
      spec: body.spec,
      material: body.material,
      price_unit: body.price_unit,
      safety_stock: body.safety_stock,
      note: body.note,
    });
    sendJson(res, 200, { data: { id } });
  });

  router.add('GET', '/api/products/:id', async (req, res, params) => {
    const product = r.getProduct(db, Number(params.id));
    sendJson(res, 200, { data: product });
  });

  router.add('PUT', '/api/products/:id', async (req, res, params) => {
    const body = await readJsonBody(req);
    r.updateProduct(db, Number(params.id), body);
    sendJson(res, 200, { data: { ok: true } });
  });

  router.add('DELETE', '/api/products/:id', async (req, res, params) => {
    r.deleteProduct(db, Number(params.id));
    sendJson(res, 200, { data: { ok: true } });
  });

  router.add('GET', '/api/products/:id/history', async (req, res, params) => {
    const history = r.productHistory(db, Number(params.id));
    sendJson(res, 200, { data: history });
  });

  // ---------- 供應商 ----------
  router.add('GET', '/api/suppliers', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const suppliers = r.listParties(db, 'supplier', {
      q: q.q ?? '',
      includeInactive: q.includeInactive === 'true',
      payment_type: q.payment_type ?? '',
      status: q.status ?? '',
      sort: q.sort ?? '',
      dir: q.dir ?? '',
    });
    sendJson(res, 200, { data: suppliers });
  });

  router.add('GET', '/api/suppliers/last-rate', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const rate = r.lastExchangeRate(db, Number(q.supplier_id));
    sendJson(res, 200, { data: rate });
  });

  router.add('POST', '/api/suppliers', async (req, res) => {
    const body = await readJsonBody(req);
    const id = r.createParty(db, 'supplier', {
      name: body.name,
      contact: body.contact,
      phone: body.phone,
      mobile: body.mobile,
      fax: body.fax,
      address: body.address,
      tax_id: body.tax_id,
      payment_type: body.payment_type,
      note: body.note,
    });
    sendJson(res, 200, { data: { id } });
  });

  router.add('GET', '/api/suppliers/:id', async (req, res, params) => {
    const party = r.getParty(db, 'supplier', Number(params.id));
    sendJson(res, 200, { data: party });
  });

  router.add('PUT', '/api/suppliers/:id', async (req, res, params) => {
    const body = await readJsonBody(req);
    r.updateParty(db, 'supplier', Number(params.id), body);
    sendJson(res, 200, { data: { ok: true } });
  });

  router.add('DELETE', '/api/suppliers/:id', async (req, res, params) => {
    r.deleteParty(db, 'supplier', Number(params.id));
    sendJson(res, 200, { data: { ok: true } });
  });

  // ---------- 客戶 ----------
  router.add('GET', '/api/customers', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const customers = r.listParties(db, 'customer', {
      q: q.q ?? '',
      includeInactive: q.includeInactive === 'true',
      payment_type: q.payment_type ?? '',
      status: q.status ?? '',
      sort: q.sort ?? '',
      dir: q.dir ?? '',
    });
    sendJson(res, 200, { data: customers });
  });

  router.add('POST', '/api/customers', async (req, res) => {
    const body = await readJsonBody(req);
    const id = r.createParty(db, 'customer', {
      name: body.name,
      contact: body.contact,
      phone: body.phone,
      mobile: body.mobile,
      fax: body.fax,
      address: body.address,
      tax_id: body.tax_id,
      note: body.note,
    });
    sendJson(res, 200, { data: { id } });
  });

  router.add('GET', '/api/customers/:id', async (req, res, params) => {
    const party = r.getParty(db, 'customer', Number(params.id));
    sendJson(res, 200, { data: party });
  });

  router.add('PUT', '/api/customers/:id', async (req, res, params) => {
    const body = await readJsonBody(req);
    r.updateParty(db, 'customer', Number(params.id), body);
    sendJson(res, 200, { data: { ok: true } });
  });

  router.add('DELETE', '/api/customers/:id', async (req, res, params) => {
    r.deleteParty(db, 'customer', Number(params.id));
    sendJson(res, 200, { data: { ok: true } });
  });

  // ---------- 進貨 ----------
  router.add('GET', '/api/purchases', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const purchases = r.listPurchases(db, {
      from: q.from ?? '',
      to: q.to ?? '',
      date: q.date ?? '',
      on: q.on ?? '',
      supplier_id: q.supplier_id ? Number(q.supplier_id) : null,
      q: q.q ?? '',
      paid: q.paid,
      status: q.status,
      sort: q.sort ?? '',
      dir: q.dir ?? '',
    });
    sendJson(res, 200, { data: purchases });
  });

  router.add('POST', '/api/purchases', async (req, res) => {
    const body = await readJsonBody(req);
    const result = r.createPurchase(db, {
      supplier_id: body.supplier_id,
      date: body.date,
      exchange_rate: body.exchange_rate,
      tax_rate: body.tax_rate,
      tax_in_cost: body.tax_in_cost,
      customs_duty_twd: body.customs_duty_twd,
      freight_twd: body.freight_twd,
      paid: body.paid,
      paid_at: body.paid_at,
      note: body.note,
      items: body.items,
    });
    sendJson(res, 200, { data: result });
  });

  router.add('GET', '/api/purchases/:id', async (req, res, params) => {
    const purchase = r.getPurchase(db, Number(params.id));
    sendJson(res, 200, { data: purchase });
  });

  router.add('PUT', '/api/purchases/:id', async (req, res, params) => {
    const body = await readJsonBody(req);
    r.updatePurchase(db, Number(params.id), body);
    sendJson(res, 200, { data: { ok: true } });
  });

  router.add('DELETE', '/api/purchases/:id', async (req, res, params) => {
    r.deletePurchase(db, Number(params.id));
    sendJson(res, 200, { data: { ok: true } });
  });

  // ---------- 銷貨 ----------
  router.add('GET', '/api/sales', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const sales = r.listSales(db, {
      from: q.from ?? '',
      to: q.to ?? '',
      date: q.date ?? '',
      on: q.on ?? '',
      customer_id: q.customer_id ? Number(q.customer_id) : null,
      q: q.q ?? '',
      paid: q.paid,
      status: q.status,
      sort: q.sort ?? '',
      dir: q.dir ?? '',
    });
    sendJson(res, 200, { data: sales });
  });

  router.add('POST', '/api/sales', async (req, res) => {
    const body = await readJsonBody(req);
    const result = r.createSale(db, {
      customer_id: body.customer_id,
      date: body.date,
      tax_rate: body.tax_rate,
      note: body.note,
      items: body.items,
    });
    sendJson(res, 200, { data: result });
  });

  router.add('GET', '/api/sales/:id', async (req, res, params) => {
    const sale = r.getSale(db, Number(params.id));
    sendJson(res, 200, { data: sale });
  });

  router.add('PUT', '/api/sales/:id', async (req, res, params) => {
    const body = await readJsonBody(req);
    r.updateSale(db, Number(params.id), body);
    sendJson(res, 200, { data: { ok: true } });
  });

  router.add('DELETE', '/api/sales/:id', async (req, res, params) => {
    r.deleteSale(db, Number(params.id));
    sendJson(res, 200, { data: { ok: true } });
  });

  // ---------- 對帳單 ----------
  router.add('GET', '/api/statements', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const statements = r.listStatements(db, { type: q.type ?? '' });
    sendJson(res, 200, { data: statements });
  });

  router.add('POST', '/api/statements', async (req, res) => {
    const body = await readJsonBody(req);
    const id = r.createStatement(db, {
      type: body.type,
      party_id: body.party_id,
      period_start: body.period_start,
      period_end: body.period_end,
      label: body.label,
      note: body.note,
    });
    sendJson(res, 200, { data: { id } });
  });

  router.add('GET', '/api/statements/preview', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const preview = r.previewStatement(db, {
      type: q.type,
      party_id: q.party_id != null ? Number(q.party_id) : null,
      start: q.start,
      end: q.end,
    });
    sendJson(res, 200, { data: preview });
  });

  router.add('GET', '/api/statements/:id', async (req, res, params) => {
    const statement = r.getStatement(db, Number(params.id));
    sendJson(res, 200, { data: statement });
  });

  router.add('DELETE', '/api/statements/:id', async (req, res, params) => {
    r.deleteStatement(db, Number(params.id));
    sendJson(res, 200, { data: { ok: true } });
  });

  router.add('POST', '/api/statements/:id/status', async (req, res, params) => {
    const body = await readJsonBody(req);
    r.setStatementStatus(db, Number(params.id), body.status);
    sendJson(res, 200, { data: { ok: true } });
  });

  // ---------- 總覽 ----------
  router.add('GET', '/api/dashboard', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const d = new Date();
    const localToday = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const dashboard = r.dashboard(db, q.today ?? localToday);
    sendJson(res, 200, { data: dashboard });
  });

  // ---------- 往來明細 ----------
  router.add('GET', '/api/ledger/:kind/:id', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const ledger = r.partyLedger(db, params.kind, Number(params.id), {
      from: q.from ?? '',
      to: q.to ?? '',
    });
    sendJson(res, 200, { data: ledger });
  });

  // ---------- 設定 ----------
  router.add('GET', '/api/settings', async (req, res, params) => {
    const rows = db.prepare('select key, value from settings').all();
    const settings = {};
    for (const row of rows) settings[row.key] = row.value;
    sendJson(res, 200, { data: settings });
  });

  router.add('PUT', '/api/settings', async (req, res) => {
    const body = await readJsonBody(req);
    const now = new Date().toISOString();
    for (const [key, value] of Object.entries(body)) {
      db.prepare(
        'insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value',
      ).run(key, String(value));
    }
    sendJson(res, 200, { data: { ok: true } });
  });

  router.add('POST', '/api/settings/backup', async (req, res) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const dir = q.dir || 'backups';
    const path = backupDb(db, dir);
    pruneBackups(dir, 7);
    sendJson(res, 200, { data: { path } });
  });

  router.add('GET', '/api/settings/backup/download', async (req, res) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const dir = q.dir || 'backups';
    if (!existsSync(dir)) {
      sendJson(res, 404, { error: '備份目錄不存在' });
      return;
    }
    const files = existsSync(dir)
      ? readdirSync(dir)
          .filter((n) => n.startsWith('進銷存-') && n.endsWith('.db'))
          .sort()
          .reverse()
      : [];
    const latest = files[0];
    if (!latest) {
      sendJson(res, 404, { error: '沒有備份檔可供下載' });
      return;
    }
    const filePath = join(dir, latest);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${encodeURIComponent(latest)}"`,
    });
    createReadStream(filePath).pipe(res);
  });

  router.add('GET', '/api/settings/audit', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const limit = Number(q.limit ?? 50);
    const rows = db.prepare(
      'select at, action, table_name, record_id, note from audit_log order by at desc limit ?',
    ).all(limit);
    sendJson(res, 200, { data: rows });
  });

  // ---------- CSV 匯出 / 匯入 ----------
  router.add('GET', '/api/settings/csv/export', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const type = q.type ?? '';
    let csv = '';
    let filename = '';

    if (type === 'products') {
      const rows = r.listProducts(db, { includeInactive: true });
      csv = toCsv(rows, ['id', 'name', 'spec', 'material', 'price_unit', 'safety_stock', 'note', 'is_active']);
      filename = '進銷存-商品.csv';
    } else if (type === 'suppliers') {
      const rows = r.listParties(db, 'supplier', { includeInactive: true });
      csv = toCsv(rows, ['id', 'name', 'contact', 'phone', 'mobile', 'fax', 'address', 'tax_id', 'payment_type', 'note', 'is_active']);
      filename = '進銷存-供應商.csv';
    } else if (type === 'customers') {
      const rows = r.listParties(db, 'customer', { includeInactive: true });
      csv = toCsv(rows, ['id', 'name', 'contact', 'phone', 'mobile', 'fax', 'address', 'tax_id', 'note', 'is_active']);
      filename = '進銷存-客戶.csv';
    } else if (type === 'purchases') {
      const rows = r.listPurchases(db, { includeInactive: true });
      csv = toCsv(rows, ['id', 'doc_no', 'supplier_id', 'date', 'exchange_rate', 'tax_rate', 'tax_in_cost', 'customs_duty_twd', 'freight_twd', 'paid', 'note']);
      filename = '進銷存-進貨單.csv';
    } else if (type === 'sales') {
      const rows = r.listSales(db, { includeInactive: true });
      csv = toCsv(rows, ['id', 'doc_no', 'customer_id', 'date', 'tax_rate', 'paid', 'note']);
      filename = '進銷存-銷貨單.csv';
    } else {
      sendJson(res, 400, { error: '不支援的資料類型' });
      return;
    }

    const bom = '\uFEFF'; // UTF-8 BOM，讓 Excel 正確顯示中文
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
      'Content-Length': Buffer.byteLength(bom + csv),
    });
    res.end(bom + csv);
  });

  router.add('POST', '/api/settings/csv/import', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const type = q.type ?? '';
    const rawBody = await readTextBody(req);

    if (!['products', 'suppliers', 'customers'].includes(type)) {
      sendJson(res, 400, {
        error: '目前僅支援商品、供應商及客戶 CSV 匯入；進貨／銷貨匯入需要完整明細格式。',
      });
      return;
    }

    let parsed;
    try {
      parsed = parseCsvText(rawBody);
    } catch {
      sendJson(res, 400, { error: 'CSV 格式無法解析' });
      return;
    }

    const rows = parsed.rows;
    let imported = 0;
    let failed = 0;

    try {
      tx(db, () => {
        for (const row of rows) {
          try {
            if (type === 'products') {
              r.createProduct(db, {
                name: row.name,
                spec: row.spec || null,
                material: row.material || null,
                price_unit: row.price_unit || 'pcs',
                safety_stock: Number(row.safety_stock || 0),
                note: row.note || null,
              });
            } else if (type === 'suppliers') {
              r.createParty(db, 'supplier', {
                name: row.name,
                contact: row.contact || null,
                phone: row.phone || null,
                mobile: row.mobile || null,
                fax: row.fax || null,
                address: row.address || null,
                tax_id: row.tax_id || null,
                payment_type: row.payment_type || 'monthly',
                note: row.note || null,
              });
            } else if (type === 'customers') {
              r.createParty(db, 'customer', {
                name: row.name,
                contact: row.contact || null,
                phone: row.phone || null,
                mobile: row.mobile || null,
                fax: row.fax || null,
                address: row.address || null,
                tax_id: row.tax_id || null,
                note: row.note || null,
              });
            }
            imported++;
          } catch {
            failed++;
          }
        }
      });
    } catch (err) {
      sendJson(res, 500, { error: err.message || '匯入失敗' });
      return;
    }

    sendJson(res, 200, { data: { imported, failed, total: rows.length } });
  });

  return r;
}
