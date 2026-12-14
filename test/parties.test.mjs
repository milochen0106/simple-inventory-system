import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { AppError } from '../src/errors.mjs';
import {
  listParties,
  getParty,
  createParty,
  updateParty,
  deleteParty,
} from '../src/repo/parties.mjs';

function addPurchase(db, supplierId, { docNo, totalTwd, paid, totalCostTwd = 0 }) {
  db.prepare(
    `insert into purchases
       (doc_no, supplier_id, date, import_mode, subtotal_twd, tax_twd, total_twd, total_cost_twd, paid, paid_amount_twd)
     values (?, ?, '2026-12-03', 'overseas', ?, 0, ?, ?, ?, ?)`,
  ).run(docNo, supplierId, totalTwd, totalTwd, totalCostTwd, paid, paid ? totalTwd : 0);
}

function addSale(db, customerId, { docNo, totalTwd, paid }) {
  db.prepare(
    `insert into sales (doc_no, customer_id, date, total_twd, paid, paid_amount_twd)
     values (?, ?, '2026-12-03', ?, ?, ?)`,
  ).run(docNo, customerId, totalTwd, paid, paid ? totalTwd : 0);
}

test('supplier payment_type accepts custom values', () => {
  const db = openDb();

  const prepaid = createParty(db, 'supplier', { name: '現付供應商', payment_type: 'prepaid' });
  const monthly = createParty(db, 'supplier', { name: '月結供應商', payment_type: 'monthly' });
  const custom = createParty(db, 'supplier', { name: '週結供應商', payment_type: 'weekly' });
  const defaulted = createParty(db, 'supplier', { name: '預設供應商' });

  assert.equal(getParty(db, 'supplier', prepaid).payment_type, 'prepaid');
  assert.equal(getParty(db, 'supplier', monthly).payment_type, 'monthly');
  assert.equal(getParty(db, 'supplier', custom).payment_type, 'weekly');
  assert.equal(getParty(db, 'supplier', defaulted).payment_type, 'monthly');

  // 客戶固定月結，不得設成現付。
  assert.throws(
    () => createParty(db, 'customer', { name: '客戶', payment_type: 'prepaid' }),
    (err) => err instanceof AppError && /monthly/.test(err.message),
  );
});

test('getParty returns unpaid_cents summing unpaid documents only', () => {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '東莞宏達' });

  // total_cost_twd 故意填大數字：應付只看 total_twd（台幣分）。
  // 舊 CNY×匯率等值換算：100000×4.35=435000、200000×4.5=900000、50000×4=200000。
  addPurchase(db, supplierId, {
    docNo: 'P-1', totalTwd: 435000, paid: 0, totalCostTwd: 999999,
  });
  addPurchase(db, supplierId, {
    docNo: 'P-2', totalTwd: 900000, paid: 1, totalCostTwd: 999999,
  });
  addPurchase(db, supplierId, {
    docNo: 'P-3', totalTwd: 200000, paid: 0, totalCostTwd: 999999,
  });

  const supplier = getParty(db, 'supplier', supplierId);
  assert.equal(supplier.doc_count, 3);
  assert.equal(supplier.total_cents, 435000 + 900000 + 200000);
  assert.equal(supplier.unpaid_cents, 435000 + 200000);

  const customerId = createParty(db, 'customer', { name: '台中精密' });
  addSale(db, customerId, { docNo: 'S-1', totalTwd: 105000, paid: 0 });
  addSale(db, customerId, { docNo: 'S-2', totalTwd: 50000, paid: 1 });

  const customer = getParty(db, 'customer', customerId);
  assert.equal(customer.doc_count, 2);
  assert.equal(customer.total_cents, 155000);
  assert.equal(customer.unpaid_cents, 105000);
});

test('deleteParty refuses when documents reference it', () => {
  const db = openDb();

  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  addPurchase(db, supplierId, { docNo: 'P-1', totalTwd: 435, paid: 0 }); // 舊 100 分 × 4.35
  assert.throws(
    () => deleteParty(db, 'supplier', supplierId),
    (err) => err instanceof AppError
      && err.code === 'CONFLICT'
      && /進貨紀錄/.test(err.message),
  );

  const customerId = createParty(db, 'customer', { name: '客戶' });
  addSale(db, customerId, { docNo: 'S-1', totalTwd: 100, paid: 0 });
  assert.throws(
    () => deleteParty(db, 'customer', customerId),
    (err) => err instanceof AppError
      && err.code === 'CONFLICT'
      && /銷貨紀錄/.test(err.message),
  );
});

test('listParties searches text columns and hides inactive by default', () => {
  const db = openDb();
  const target = createParty(db, 'supplier', {
    name: '東莞宏達密封件',
    contact: '陳先生',
    phone: '04-1234567',
    tax_id: '22099131',
    note: '主力供應商',
  });
  createParty(db, 'supplier', { name: '寧波精工', contact: '林小姐' });

  assert.equal(listParties(db, 'supplier', { q: '宏達' }).length, 1);
  assert.equal(listParties(db, 'supplier', { q: '陳先生' })[0].id, target);
  assert.equal(listParties(db, 'supplier', { q: '22099131' })[0].id, target);

  updateParty(db, 'supplier', target, { is_active: 0 });
  assert.equal(listParties(db, 'supplier').length, 1);
  assert.equal(listParties(db, 'supplier', { includeInactive: true }).length, 2);
});

test('getParty throws NOT_FOUND and unknown kind is rejected', () => {
  const db = openDb();

  assert.throws(
    () => getParty(db, 'supplier', 999),
    (err) => err instanceof AppError && err.code === 'NOT_FOUND',
  );
  assert.throws(
    () => listParties(db, 'vendor'),
    (err) => err instanceof AppError && err.code === 'BAD_REQUEST',
  );
});

test('deleteParty removes an unreferenced party', () => {
  const db = openDb();
  const id = createParty(db, 'customer', { name: '無交易客戶' });

  deleteParty(db, 'customer', id);

  assert.throws(
    () => getParty(db, 'customer', id),
    (err) => err instanceof AppError && err.code === 'NOT_FOUND',
  );
});

test('party create, update, and delete audit before/after values', () => {
  const db = openDb();
  const id = createParty(db, 'supplier', { name: '稽核供應商' });
  updateParty(db, 'supplier', id, { phone: '02-1234-5678' });
  deleteParty(db, 'supplier', id);
  const events = db.prepare("select action, before_json, after_json from audit_log where table_name='suppliers' order by id").all();
  assert.deepEqual(events.map((event) => event.action), ['create', 'update', 'delete']);
  assert.equal(JSON.parse(events[0].after_json).name, '稽核供應商');
  assert.equal(JSON.parse(events[1].before_json).phone, null);
  assert.equal(JSON.parse(events[1].after_json).phone, '02-1234-5678');
  assert.equal(events[2].after_json, null);
});

test('create/get/list party includes mobile, fax, address', () => {
  const db = openDb();
  const id = createParty(db, 'supplier', {
    name: '聯絡供應商',
    contact: '王小姐',
    phone: '02-11112222',
    mobile: '0912-345-678',
    fax: '02-33334444',
    address: '台中市西屯區工業一路1號',
    tax_id: '25004046',
    note: '備註',
  });

  const party = getParty(db, 'supplier', id);
  assert.equal(party.mobile, '0912-345-678');
  assert.equal(party.fax, '02-33334444');
  assert.equal(party.address, '台中市西屯區工業一路1號');
  assert.equal(party.phone, '02-11112222');

  const listed = listParties(db, 'supplier', { q: '聯絡供應商' });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].mobile, '0912-345-678');
  assert.equal(listed[0].fax, '02-33334444');
  assert.equal(listed[0].address, '台中市西屯區工業一路1號');

  const cid = createParty(db, 'customer', {
    name: '聯絡客戶',
    mobile: '0988-000-111',
    fax: '03-55556666',
    address: '新北市板橋區文化路2號',
  });
  const customer = getParty(db, 'customer', cid);
  assert.equal(customer.mobile, '0988-000-111');
  assert.equal(customer.fax, '03-55556666');
  assert.equal(customer.address, '新北市板橋區文化路2號');
});

test('updateParty preserves and changes mobile, fax, address', () => {
  const db = openDb();
  const id = createParty(db, 'supplier', {
    name: '更新供應商',
    phone: '02-00000000',
    mobile: '0900-111-222',
    fax: '02-22223333',
    address: '舊地址',
  });

  updateParty(db, 'supplier', id, { mobile: '0911-222-333', address: '新地址' });
  let party = getParty(db, 'supplier', id);
  assert.equal(party.phone, '02-00000000');
  assert.equal(party.mobile, '0911-222-333');
  assert.equal(party.fax, '02-22223333');
  assert.equal(party.address, '新地址');

  updateParty(db, 'supplier', id, { fax: '', mobile: null });
  party = getParty(db, 'supplier', id);
  assert.equal(party.fax, null);
  assert.equal(party.mobile, null);
  assert.equal(party.address, '新地址');
});

test('listParties search includes mobile, fax, address', () => {
  const db = openDb();
  const id = createParty(db, 'customer', {
    name: '搜尋客戶',
    mobile: '0977-888-999',
    fax: '07-12341234',
    address: '高雄市前鎮區成功路99號',
  });
  createParty(db, 'customer', { name: '其他客戶' });

  assert.equal(listParties(db, 'customer', { q: '0977-888' })[0]?.id, id);
  assert.equal(listParties(db, 'customer', { q: '07-12341234' })[0]?.id, id);
  assert.equal(listParties(db, 'customer', { q: '前鎮區成功路' })[0]?.id, id);
});

test('listParties filters by payment_type/status and sorts with whitelist', () => {
  const db = openDb();
  const a = createParty(db, 'supplier', { name: 'A-現付', payment_type: 'prepaid' });
  const b = createParty(db, 'supplier', { name: 'B-月結', payment_type: 'monthly' });
  const c = createParty(db, 'supplier', { name: 'C-月結', payment_type: 'monthly' });
  addPurchase(db, b, { docNo: 'P-1', totalTwd: 10000, paid: 0, totalCostTwd: 10000 });
  addPurchase(db, c, { docNo: 'P-2', totalTwd: 50000, paid: 0, totalCostTwd: 50000 });

  const prepaid = listParties(db, 'supplier', { payment_type: 'prepaid', includeInactive: true });
  assert.deepEqual(prepaid.map((r) => r.id), [a]);

  const monthly = listParties(db, 'supplier', { status: 'monthly', includeInactive: true });
  assert.deepEqual(monthly.map((r) => r.name).sort(), ['B-月結', 'C-月結']);

  const byUnpaidDesc = listParties(db, 'supplier', { includeInactive: true, sort: 'unpaid_cents', dir: 'desc' });
  assert.equal(byUnpaidDesc[0].id, c);
  assert.equal(byUnpaidDesc[1].id, b);

  const byNameDesc = listParties(db, 'supplier', { includeInactive: true, sort: 'name', dir: 'desc' });
  assert.deepEqual(byNameDesc.map((r) => r.name), ['C-月結', 'B-月結', 'A-現付']);

  // unknown sort falls back to default id
  const fallback = listParties(db, 'supplier', { includeInactive: true, sort: 'name;drop', dir: 'desc' });
  assert.deepEqual(fallback.map((r) => r.id), [a, b, c]);
});
