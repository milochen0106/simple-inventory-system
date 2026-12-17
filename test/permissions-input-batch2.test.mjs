// Batch2 A組（權限與輸入防護）回歸測試：
// B-06 operator 保守預設（主檔/調整/客價刪除、調整編輯、CSV 匯入限 admin）
// reader 主檔個資遮蔽（列表/詳情/搜尋/對帳單 party）
// 對帳單建立與附件上傳冪等（同鍵同內容 replay、同鍵異內容 409）
// B-08 關帳鎖定（附件增刪、客價生效日、支票兌現、涵蓋關帳期間對帳單限 admin）
// B-09 CSV 匯入異常標示＋備註稽核
// B-11 輸入上限（名稱 200、備註 2000、明細 500、附件每單 50 份/總量上限）
// M-7 商品合併客價逐 effective_from 比對＋歷史改指主檔
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../server.mjs';
import { setupAdmin, login, authedFetch } from './auth-helper.mjs';
import { openDb } from '../src/db.mjs';
import { todayTaipei } from '../src/repo/controls.mjs';
import { periodFor } from '../shared/domain.mjs';
import { createProduct, mergeProducts, normalizeProductKey } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { upsertCustomerPrice } from '../src/repo/customer-prices.mjs';
import { createSale } from '../src/repo/sales.mjs';
import { createInventoryAdjustment } from '../src/repo/inventory-adjustments.mjs';
import { createAttachment } from '../src/repo/attachments.mjs';
import * as attachmentsModule from '../src/repo/attachments.mjs';
const MAX_ATTACHMENTS_PER_DOC = attachmentsModule.MAX_ATTACHMENTS_PER_DOC;
const MAX_ATTACHMENT_TOTAL_BYTES_PER_DOC = attachmentsModule.MAX_ATTACHMENT_TOTAL_BYTES_PER_DOC;

const PDF = Buffer.from('%PDF-1.4\n%test\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
const PDF2 = Buffer.from('%PDF-1.4\n%different\n1 0 obj\n<<>>\nendobj\n%%EOF\n');

function shiftDate(date, days) {
  const d = new Date(Date.UTC(
    Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)) + days,
  ));
  return d.toISOString().slice(0, 10);
}

test('M-7: merge moves customer prices per effective_from, reports same-day conflicts, repoints history', () => {
  const db = openDb();
  try {
    const customerId = createParty(db, 'customer', { name: '客戶甲' });
    const master = createProduct(db, { name: 'O-Ring', spec: '20*2.4', material: 'NBR', sku: 'OR-MASTER' });
    db.exec('DROP INDEX IF EXISTS idx_products_norm_key');
    const dupId = Number(db.prepare(`
      insert into products (name, spec, material, price_unit, safety_stock, stock_qty, avg_cost_milli, note, is_active, sku, barcode, norm_key)
      values ('O-Ring', '20*2.4', 'NBR', 'pcs', 0, 0, 0, null, 1, 'OR-DUP', null, ?)
    `).run(normalizeProductKey('O-Ring', '20*2.4', 'NBR')).lastInsertRowid);

    upsertCustomerPrice(db, { customer_id: customerId, product_id: master, price_twd: 10000, effective_from: '2026-01-01' });
    upsertCustomerPrice(db, { customer_id: customerId, product_id: dupId, price_twd: 9000, effective_from: '2026-01-01' });
    upsertCustomerPrice(db, { customer_id: customerId, product_id: dupId, price_twd: 11000, effective_from: '2026-06-01' });
    upsertCustomerPrice(db, { customer_id: customerId, product_id: dupId, price_twd: 12000, effective_from: '2027-01-01' });

    const report = mergeProducts(db, master, [dupId]);
    const prices = db.prepare(
      'select effective_from, price_twd from customer_prices where product_id = ? order by effective_from',
    ).all(master);
    assert.deepEqual(prices.map((p) => [p.effective_from, Number(p.price_twd)]), [
      ['2026-01-01', 10000], // 同日保留主檔
      ['2026-06-01', 11000], // 不同日搬移（含未來生效價）
      ['2027-01-01', 12000],
    ]);
    assert.equal(db.prepare('select count(*) c from customer_prices where product_id = ?').get(dupId).c, 0);
    // 報告揭露搬移與同日衝突（被捨棄的重複商品價格）。
    assert.equal(report.customer_prices.moved.length, 2);
    assert.equal(report.customer_prices.conflicts.length, 1);
    assert.equal(report.customer_prices.conflicts[0].effective_from, '2026-01-01');
    assert.equal(report.customer_prices.conflicts[0].duplicate_price_twd, 9000);
    assert.equal(report.customer_prices.conflicts[0].master_price_twd, 10000);
    // 價格歷史改指主檔，不殘留指向重複商品。
    assert.equal(
      db.prepare('select count(*) c from customer_price_history where product_id = ?').get(dupId).c, 0,
    );
    assert.ok(db.prepare('select count(*) c from customer_price_history where product_id = ?').get(master).c >= 4);
  } finally {
    db.close();
  }
});

test('B-11 unit: text length caps, item count cap, attachment per-doc caps', () => {
  const db = openDb();
  const dir = mkdtempSync(join(tmpdir(), 'inv-batch2-att-'));
  try {
    assert.throws(
      () => createProduct(db, { name: '品'.repeat(201) }),
      (err) => err.code === 'BAD_REQUEST' && /200/.test(err.message),
    );
    assert.throws(
      () => createProduct(db, { name: '正常品', note: '註'.repeat(2001) }),
      (err) => err.code === 'BAD_REQUEST' && /2000/.test(err.message),
    );
    assert.throws(
      () => createParty(db, 'customer', { name: '客'.repeat(201) }),
      (err) => err.code === 'BAD_REQUEST',
    );
    assert.throws(
      () => createParty(db, 'supplier', { name: '供應商', address: '址'.repeat(501) }),
      (err) => err.code === 'BAD_REQUEST',
    );
    const customerId = createParty(db, 'customer', { name: '客戶甲' });
    const productId = createProduct(db, { name: 'O-Ring', spec: '1' });
    assert.throws(
      () => createSale(db, {
        customer_id: customerId, date: todayTaipei(), tax_rate: 0,
        items: Array.from({ length: 501 }, () => ({ product_id: productId, qty: 1, unit_price_twd: 100 })),
      }),
      (err) => err.code === 'BAD_REQUEST' && /500/.test(err.message),
    );

    // 附件每單份數上限：直接塞滿紀錄後再上傳應被擋（中文錯誤）。
    assert.equal(MAX_ATTACHMENTS_PER_DOC, 50);
    assert.ok(MAX_ATTACHMENT_TOTAL_BYTES_PER_DOC >= 50 * 1024 * 1024);
    createInventoryAdjustment(db, {
      product_id: productId, date: todayTaipei(), qty_delta: 10,
      reason: 'opening', unit_cost_milli: 100000,
    });
    const sale = createSale(db, {
      customer_id: customerId, date: todayTaipei(), tax_rate: 0,
      items: [{ product_id: productId, qty: 1, unit_price_twd: 100 }],
      anomaly_note: '測試',
    });
    const insertAtt = db.prepare(`
      insert into attachments (doc_type, doc_id, original_name, stored_name, mime, size_bytes, sha256, created_at)
      values ('sale', ?, 'a.pdf', ?, 'application/pdf', ?, 'x', '2026-01-01T00:00:00.000Z')`);
    for (let i = 0; i < MAX_ATTACHMENTS_PER_DOC; i++) {
      insertAtt.run(sale.id, `seed-${i}.pdf`, 100);
    }
    assert.throws(
      () => createAttachment(db, {
        docType: 'sale', docId: sale.id, filename: 'a.pdf', data: PDF, attachmentsDir: dir,
      }),
      (err) => err.code === 'CONFLICT' && /50/.test(err.message),
    );
    // 總量上限：份數未滿但總量已達上限亦擋。
    db.prepare('delete from attachments where doc_id = ?').run(sale.id);
    // 單檔 CHECK 上限 10 MiB，以多份塞滿總量上限（份數仍低於 50）。
    const perFile = 10 * 1024 * 1024;
    for (let i = 0; i * perFile < MAX_ATTACHMENT_TOTAL_BYTES_PER_DOC; i++) {
      insertAtt.run(sale.id, `big-${i}.pdf`, perFile);
    }
    assert.throws(
      () => createAttachment(db, {
        docType: 'sale', docId: sale.id, filename: 'a.pdf', data: PDF, attachmentsDir: dir,
      }),
      (err) => err.code === 'CONFLICT' && /總量|上限/.test(err.message),
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('batch2 frontend: admin-only buttons and idempotency keys wired', () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const adjustments = read('public/views/inventory-adjustments.js');
  assert.match(adjustments, /isAdmin\(\)[^\n]*編輯|編輯[^\n]*isAdmin/);
  assert.match(read('public/views/products.js'), /isAdmin/);
  assert.match(read('public/views/statements.js'), /Idempotency-Key/);
  assert.match(read('public/lib/attachments.mjs'), /Idempotency-Key/);
  const settings = read('public/views/settings.js');
  assert.match(settings, /isAdmin\(\)|role === 'admin'/);
});

test('batch2 HTTP: permissions, PII masking, idempotency, CSV anomalies, period close', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inv-batch2-'));
  const started = await startServer({
    dbFile: join(dir, 'test.db'), port: 0, openBrowser: false, autoBackup: false,
  });
  t.after(async () => { await started.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${started.port}`;
  const today = todayTaipei();
  const periodStart = periodFor(today).start;

  const { cookie: adminCookie } = await setupAdmin(base);
  const admin = authedFetch(adminCookie);
  const call = async (fetchFn, method, path, body, headers = {}) => {
    const res = await fetchFn(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = {};
    try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
    return { status: res.status, body: parsed, text, headers: res.headers };
  };
  const callRaw = async (fetchFn, method, path, rawBody, headers = {}) => {
    const res = await fetchFn(`${base}${path}`, { method, headers, body: rawBody });
    const text = await res.text();
    let parsed = {};
    try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
    return { status: res.status, body: parsed, text, headers: res.headers };
  };

  await call(admin, 'POST', '/api/users', { username: 'reader', password: 'Reader1234', role: 'reader' });
  await call(admin, 'POST', '/api/users', { username: 'operator', password: 'Operator1234', role: 'operator' });
  const reader = authedFetch((await login(base, 'reader', 'Reader1234')).cookie);
  const operator = authedFetch((await login(base, 'operator', 'Operator1234')).cookie);

  const supplierId = (await call(admin, 'POST', '/api/suppliers', {
    name: '供應商甲', contact: '王小明', phone: '0900111222', mobile: '0911333444',
    fax: '06-1112222', address: '台南市永康區測試路1號', tax_id: '22099131',
  })).body.data.id;
  const customerId = (await call(admin, 'POST', '/api/customers', {
    name: '客戶甲', contact: '李小華', phone: '0900555666', address: '高雄市測試路2號', tax_id: '22099131',
  })).body.data.id;
  const productId = (await call(admin, 'POST', '/api/products', { name: 'O-Ring', spec: '20*2.4' })).body.data.id;
  const purchase = await call(admin, 'POST', '/api/purchases', {
    supplier_id: supplierId, date: today, import_mode: 'local', tax_rate: 0,
    items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 12345 }],
  });
  assert.equal(purchase.status, 200, purchase.text);
  const sale = await call(admin, 'POST', '/api/sales', {
    customer_id: customerId, date: today, tax_rate: 0,
    items: [{ product_id: productId, qty: 2, price_unit: 'pcs', unit_price_twd: 54321 }],
  });
  assert.equal(sale.status, 200, sale.text);
  const saleId = sale.body.data.id;

  await t.test('B-06: operator cannot delete master/adjustment/customer-price or import CSV', async () => {
    const tmpProduct = (await call(admin, 'POST', '/api/products', { name: '待刪商品' })).body.data.id;
    const tmpCustomer = (await call(admin, 'POST', '/api/customers', { name: '待刪客戶' })).body.data.id;
    const tmpSupplier = (await call(admin, 'POST', '/api/suppliers', { name: '待刪供應商' })).body.data.id;
    const adj = await call(operator, 'POST', '/api/inventory-adjustments', {
      product_id: productId, date: today, qty_delta: 5, reason: 'count', unit_cost_milli: 12345000,
    });
    assert.equal(adj.status, 201, `operator 日常建調整仍可：${adj.text}`);
    const adjId = adj.body.data.id ?? adj.body.data.adjustment?.id;
    assert.ok(adjId, adj.text);
    const price = await call(admin, 'POST', '/api/customer-prices', {
      customer_id: customerId, product_id: productId, price_twd: 50000, effective_from: today,
    });
    assert.equal(price.status, 200, price.text);
    const priceId = price.body.data.id;

    for (const [method, path, body] of [
      ['DELETE', `/api/products/${tmpProduct}`],
      ['DELETE', `/api/customers/${tmpCustomer}`],
      ['DELETE', `/api/suppliers/${tmpSupplier}`],
      ['DELETE', `/api/inventory-adjustments/${adjId}`],
      ['PUT', `/api/inventory-adjustments/${adjId}`, { qty_delta: 500 }],
      ['DELETE', `/api/customer-prices/${priceId}`],
    ]) {
      const res = await call(operator, method, path, body);
      assert.equal(res.status, 403, `${method} ${path} 應限 admin，got ${res.status} ${res.text}`);
    }
    const csv = 'name\n匯入客戶乙';
    for (const path of ['/api/settings/csv/preview?type=customers', '/api/settings/csv/import?type=customers&confirm=1']) {
      const res = await callRaw(operator, 'POST', path, csv, { 'Content-Type': 'text/plain' });
      assert.equal(res.status, 403, `${path} 應限 admin，got ${res.status}`);
    }
    // admin 仍可執行上述刪除（調整與客價留待後續子測試使用，先刪主檔）。
    for (const path of [`/api/products/${tmpProduct}`, `/api/customers/${tmpCustomer}`, `/api/suppliers/${tmpSupplier}`]) {
      const res = await call(admin, 'DELETE', path);
      assert.equal(res.status, 200, `${path}: ${res.text}`);
    }
    t.ctx = { adjId, priceId };
  });

  await t.test('reader PII masking: parties list/detail/search/statement party; operator intact', async () => {
    const piiFields = ['contact', 'phone', 'mobile', 'fax', 'address', 'tax_id'];
    for (const [listPath, detailPath] of [
      ['/api/suppliers', `/api/suppliers/${supplierId}`],
      ['/api/customers', `/api/customers/${customerId}`],
    ]) {
      const list = await call(reader, 'GET', listPath);
      assert.equal(list.status, 200);
      for (const f of piiFields) {
        if (f in list.body.data[0]) assert.equal(list.body.data[0][f], null, `${listPath} ${f} 應遮蔽`);
      }
      const detail = await call(reader, 'GET', detailPath);
      for (const f of ['phone', 'address', 'tax_id']) {
        assert.equal(detail.body.data[f], null, `${detailPath} ${f} 應遮蔽`);
      }
      assert.ok(!detail.text.includes('0900'), `${detailPath} 不得洩漏電話`);
      assert.ok(!detail.text.includes('22099131'), `${detailPath} 不得洩漏統編`);
    }
    // 搜尋不可用個資片段探測（遮蔽欄位不參與 reader 搜尋比對）。
    const probe = await call(reader, 'GET', '/api/customers?q=0900555');
    assert.equal(probe.body.data.length, 0, 'reader 以電話片段搜尋不得命中');
    const probeTax = await call(reader, 'GET', '/api/suppliers?q=22099131');
    assert.equal(probeTax.body.data.length, 0, 'reader 以統編搜尋不得命中');
    const byName = await call(reader, 'GET', `/api/customers?q=${encodeURIComponent('客戶甲')}`);
    assert.equal(byName.body.data.length, 1, 'reader 以名稱搜尋仍可');
    // operator 正常可見與搜尋。
    const opDetail = await call(operator, 'GET', `/api/customers/${customerId}`);
    assert.equal(opDetail.body.data.phone, '0900555666');
    const opSearch = await call(operator, 'GET', '/api/customers?q=0900555');
    assert.equal(opSearch.body.data.length, 1);
    // 對帳單預覽 party 個資遮蔽（客戶與供應商皆然）。
    for (const [type, partyId] of [['customer', customerId], ['supplier', supplierId]]) {
      const preview = await call(reader, 'GET',
        `/api/statements/preview?type=${type}&party_id=${partyId}&start=${periodStart}&end=${today}`);
      assert.equal(preview.status, 200, preview.text);
      assert.equal(preview.body.data.header.party.phone, null, `${type} statement party phone`);
      assert.equal(preview.body.data.header.party.tax_id, null, `${type} statement party tax_id`);
      assert.ok(!preview.text.includes('0900'), `${type} statement 不得洩漏電話`);
    }
    // CSV 匯出 reader 403（batch1）、operator 可匯出含個資（日常作業）。
    assert.equal((await call(reader, 'GET', '/api/settings/csv/export?type=customers')).status, 403);
    const opCsv = await call(operator, 'GET', '/api/settings/csv/export?type=customers');
    assert.equal(opCsv.status, 200);
    assert.match(opCsv.text, /0900555666/);
  });

  await t.test('idempotency: statement create and attachment upload replay/conflict', async () => {
    const stmtBody = {
      type: 'customer', party_id: customerId, period_start: periodStart, period_end: today,
    };
    const first = await call(operator, 'POST', '/api/statements', stmtBody,
      { 'Idempotency-Key': 'stmt-key-1' });
    assert.equal(first.status, 200, `operator 建對帳單（日常）仍可：${first.text}`);
    const replay = await call(operator, 'POST', '/api/statements', stmtBody,
      { 'Idempotency-Key': 'stmt-key-1' });
    assert.equal(replay.status, 200);
    assert.equal(replay.headers.get('idempotent-replay'), 'true');
    assert.equal(replay.body.data.id, first.body.data.id);
    const conflict = await call(operator, 'POST', '/api/statements',
      { ...stmtBody, note: '不同內容' }, { 'Idempotency-Key': 'stmt-key-1' });
    assert.equal(conflict.status, 409, conflict.text);
    const list = await call(admin, 'GET', '/api/statements?type=customer');
    assert.equal(list.body.data.filter((s) => s.party_id === customerId).length, 1);

    const upload = (data, key) => callRaw(operator, 'POST', `/api/sales/${saleId}/attachments`, data, {
      'Content-Type': 'application/pdf',
      'X-Filename': encodeURIComponent('發票.pdf'),
      'Idempotency-Key': key,
    });
    const att1 = await upload(PDF, 'att-key-1');
    assert.equal(att1.status, 201, att1.text);
    const attReplay = await upload(PDF, 'att-key-1');
    assert.equal(attReplay.status, 201);
    assert.equal(attReplay.headers.get('idempotent-replay'), 'true');
    assert.equal(attReplay.body.data.id, att1.body.data.id);
    const attConflict = await upload(PDF2, 'att-key-1');
    assert.equal(attConflict.status, 409, attConflict.text);
    const atts = await call(admin, 'GET', `/api/sales/${saleId}/attachments`);
    assert.equal(atts.body.data.length, 1, '附件只建立一份');
    t.ctx.attachmentId = att1.body.data.id;
  });

  await t.test('B-09: CSV preview flags anomalies; confirm requires note and writes audit', async () => {
    const backdated = shiftDate(periodStart, -1);
    const future = shiftDate(today, 30);
    const header = 'doc_no,date,supplier_name,import_mode,tax_rate,product_name,product_spec,qty,unit_price_twd';
    const csv = [
      header,
      `CSV-OLD-1,${backdated},供應商甲,local,0,O-Ring,20*2.4,1,10000`,
      `CSV-FUTURE-1,${future},供應商甲,local,0,O-Ring,20*2.4,1,10000`,
      `CSV-ZERO-1,${today},供應商甲,local,0,O-Ring,20*2.4,1,0`,
    ].join('\n');
    const preview = await callRaw(admin, 'POST', '/api/settings/csv/preview?type=purchases', csv,
      { 'Content-Type': 'text/plain' });
    assert.equal(preview.status, 200, preview.text);
    const codes = preview.body.data.rows.flatMap((r) => (r.anomalies ?? []).map((a) => a.code));
    assert.ok(codes.includes('BACKDATED'), `預覽應標示補登舊單：${JSON.stringify(preview.body.data.rows)}`);
    assert.ok(codes.includes('FUTURE_DATE'), '預覽應標示未來日期');
    assert.ok(codes.some((c) => c.includes('ZERO')), '預覽應標示 0 元');

    const noNote = await callRaw(admin, 'POST', '/api/settings/csv/import?type=purchases&confirm=1', csv,
      { 'Content-Type': 'text/plain' });
    assert.equal(noNote.status, 400, `異常匯入無備註應擋：${noNote.text}`);
    assert.match(noNote.body.error, /備註/);

    const note = '批次2測試補登確認';
    const withNote = await callRaw(admin, 'POST',
      `/api/settings/csv/import?type=purchases&confirm=1&note=${encodeURIComponent(note)}`, csv,
      { 'Content-Type': 'text/plain' });
    assert.equal(withNote.status, 200, withNote.text);
    assert.equal(withNote.body.data.imported, 3);
    const audit = await call(admin, 'GET', `/api/settings/audit?q=${encodeURIComponent(note)}`);
    assert.ok(audit.body.data.some((row) => (row.note ?? '').includes(note)),
      '匯入備註應寫入稽核');

    // 銷貨低於成本標示（平均成本 12345 分，售價 100 分）。
    const saleCsv = [
      'doc_no,date,customer_name,tax_rate,product_name,product_spec,qty,unit_price_twd',
      `CSV-LOW-1,${today},客戶甲,0,O-Ring,20*2.4,1,100`,
    ].join('\n');
    const salePreview = await callRaw(admin, 'POST', '/api/settings/csv/preview?type=sales', saleCsv,
      { 'Content-Type': 'text/plain' });
    const saleCodes = salePreview.body.data.rows.flatMap((r) => (r.anomalies ?? []).map((a) => a.code));
    assert.ok(saleCodes.includes('BELOW_COST'), `預覽應標示低於成本：${JSON.stringify(salePreview.body.data.rows)}`);
  });

  await t.test('B-11 HTTP: oversized name/note/items rejected with Chinese errors', async () => {
    const longName = await call(admin, 'POST', '/api/products', { name: '品'.repeat(201) });
    assert.equal(longName.status, 400);
    assert.match(longName.body.error, /200/);
    const longNote = await call(admin, 'POST', '/api/sales', {
      customer_id: customerId, date: today, tax_rate: 0, note: '註'.repeat(2001),
      items: [{ product_id: productId, qty: 1, unit_price_twd: 54321 }],
    });
    assert.equal(longNote.status, 400, longNote.text);
    assert.match(longNote.body.error, /2000/);
    const manyItems = await call(admin, 'POST', '/api/sales', {
      customer_id: customerId, date: today, tax_rate: 0,
      items: Array.from({ length: 501 }, () => ({ product_id: productId, qty: 1, unit_price_twd: 54321 })),
    });
    assert.equal(manyItems.status, 400, manyItems.text);
    assert.match(manyItems.body.error, /500/);
  });

  await t.test('B-08: period close locks attachments, customer price, check clearing; statement covering closed period admin-only', async () => {
    // 支票收款（paid_date = today，關帳前建立）。
    const pay = await call(admin, 'POST', `/api/sales/${saleId}/payments`, {
      amount_twd: 10000, paid_date: today, method: 'check', check_no: 'AB1234567',
      check_due_date: shiftDate(today, 30),
    });
    assert.equal(pay.status, 201, pay.text);
    const paymentId = pay.body.data.id;

    const close = await call(admin, 'POST', '/api/settings/period-close', { through: today });
    assert.equal(close.status, 200, close.text);
    try {
      const upload = await callRaw(admin, 'POST', `/api/sales/${saleId}/attachments`, PDF2, {
        'Content-Type': 'application/pdf', 'X-Filename': encodeURIComponent('補件.pdf'),
      });
      assert.equal(upload.status, 409, `關帳期間單據附件新增應擋：${upload.text}`);
      assert.match(upload.body.error, /關帳/);
      const delAtt = await call(admin, 'DELETE', `/api/attachments/${t.ctx.attachmentId}`);
      assert.equal(delAtt.status, 409, `關帳期間單據附件刪除應擋：${delAtt.text}`);

      const price = await call(admin, 'POST', '/api/customer-prices', {
        customer_id: customerId, product_id: productId, price_twd: 51000, effective_from: today,
      });
      assert.equal(price.status, 409, `客價生效日落入關帳期間應擋：${price.text}`);
      const delPrice = await call(admin, 'DELETE', `/api/customer-prices/${t.ctx.priceId}`);
      assert.equal(delPrice.status, 409, `刪除關帳期間生效客價應擋：${delPrice.text}`);

      const cleared = await call(operator, 'POST', `/api/payments/${paymentId}/check-cleared`, { cleared: 1 });
      assert.equal(cleared.status, 409, `支票兌現（paid_date 在關帳期間）應擋：${cleared.text}`);

      const opStmt = await call(operator, 'POST', '/api/statements', {
        type: 'supplier', party_id: supplierId, period_start: periodStart, period_end: today,
      });
      assert.equal(opStmt.status, 403, `operator 建涵蓋關帳期間對帳單應擋：${opStmt.text}`);
      const adminStmt = await call(admin, 'POST', '/api/statements', {
        type: 'supplier', party_id: supplierId, period_start: periodStart, period_end: today,
      });
      assert.equal(adminStmt.status, 200, `admin 建涵蓋關帳期間對帳單可：${adminStmt.text}`);
    } finally {
      const reopen = await call(admin, 'POST', '/api/settings/period-close/reopen', { reason: '批次2測試結束解鎖' });
      assert.equal(reopen.status, 200, reopen.text);
    }
    // 解鎖後恢復可操作。
    const clearedAfter = await call(operator, 'POST', `/api/payments/${paymentId}/check-cleared`, { cleared: 1 });
    assert.equal(clearedAfter.status, 200, clearedAfter.text);
  });
});
