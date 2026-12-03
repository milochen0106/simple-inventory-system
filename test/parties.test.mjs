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

function addPurchase(db, supplierId, { docNo, totalCny, rate, paid, totalCostTwd = 0 }) {
  db.prepare(
    `insert into purchases
       (doc_no, supplier_id, date, exchange_rate, total_cny, total_cost_twd, paid)
     values (?, ?, '2026-12-03', ?, ?, ?, ?)`,
  ).run(docNo, supplierId, rate, totalCny, totalCostTwd, paid);
}

function addSale(db, customerId, { docNo, totalTwd, paid }) {
  db.prepare(
    `insert into sales (doc_no, customer_id, date, total_twd, paid)
     values (?, ?, '2026-12-03', ?, ?)`,
  ).run(docNo, customerId, totalTwd, paid);
}

test('supplier payment_type must be prepaid or monthly', () => {
  const db = openDb();

  const prepaid = createParty(db, 'supplier', { name: '現付供應商', payment_type: 'prepaid' });
  const monthly = createParty(db, 'supplier', { name: '月結供應商', payment_type: 'monthly' });
  const defaulted = createParty(db, 'supplier', { name: '預設供應商' });

  assert.equal(getParty(db, 'supplier', prepaid).payment_type, 'prepaid');
  assert.equal(getParty(db, 'supplier', monthly).payment_type, 'monthly');
  assert.equal(getParty(db, 'supplier', defaulted).payment_type, 'monthly');

  assert.throws(
    () => createParty(db, 'supplier', { name: '錯誤', payment_type: 'weekly' }),
    (err) => err instanceof AppError
      && err.code === 'BAD_REQUEST'
      && /prepaid|monthly/.test(err.message),
  );

  // 客戶固定月結，不得設成現付。
  assert.throws(
    () => createParty(db, 'customer', { name: '客戶', payment_type: 'prepaid' }),
    (err) => err instanceof AppError && /monthly/.test(err.message),
  );
});

test('getParty returns unpaid_cents summing unpaid documents only', () => {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '東莞宏達' });

  // total_cost_twd 故意填大數字：應付只看 total_cny × exchange_rate。
  addPurchase(db, supplierId, {
    docNo: 'P-1', totalCny: 100000, rate: 4.35, paid: 0, totalCostTwd: 999999,
  });
  addPurchase(db, supplierId, {
    docNo: 'P-2', totalCny: 200000, rate: 4.5, paid: 1, totalCostTwd: 999999,
  });
  addPurchase(db, supplierId, {
    docNo: 'P-3', totalCny: 50000, rate: 4, paid: 0, totalCostTwd: 999999,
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
  addPurchase(db, supplierId, { docNo: 'P-1', totalCny: 100, rate: 4.35, paid: 0 });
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
    tax_id: '12345678',
    note: '主力供應商',
  });
  createParty(db, 'supplier', { name: '寧波精工', contact: '林小姐' });

  assert.equal(listParties(db, 'supplier', { q: '宏達' }).length, 1);
  assert.equal(listParties(db, 'supplier', { q: '陳先生' })[0].id, target);
  assert.equal(listParties(db, 'supplier', { q: '12345678' })[0].id, target);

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
