import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createProduct, updateProduct } from '../src/repo/products.mjs';
import { createParty, updateParty } from '../src/repo/parties.mjs';
import { createPurchase } from '../src/repo/purchases.mjs';
import { createSale } from '../src/repo/sales.mjs';
import {
  assertPeriodUnlocked,
  createStatement,
  deleteStatement,
  getStatement,
  listStatements,
  previewStatement,
  setStatementStatus,
} from '../src/repo/statements.mjs';

function setup() {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '義烏供應商' });
  const customerId = createParty(db, 'customer', { name: '台中客戶' });
  const otherCustomerId = createParty(db, 'customer', { name: '高雄客戶' });
  const productId = createProduct(db, {
    name: 'UN 27*35*5',
    material: 'PU',
    price_unit: 'pcs',
  });
  return { db, supplierId, customerId, otherCustomerId, productId };
}

function receiveLot(db, supplierId, productId, { date, qty, unitPriceTwd, overhead = 0 }) {
  return createPurchase(db, {
    supplier_id: supplierId,
    date,
    import_mode: 'overseas',
    tax_rate: 0,
    tax_in_cost: 0,
    customs_duty_twd: overhead,
    freight_twd: 0,
    items: [{ product_id: productId, qty, price_unit: '100pcs', unit_price_twd: unitPriceTwd }],
  });
}

/** 兩批次：A 2026-10-08 500個 @612、B 2026-11-18 300個 @655。 */
function twoLots(db, supplierId, productId) {
  // 舊 CNY 單價 × 匯率 4.35 等值換算：12000×4.35=52200、15000×4.35=65250（台幣分/100pcs）。
  receiveLot(db, supplierId, productId, {
    date: '2026-10-08', qty: 500, unitPriceTwd: 52200, overhead: 45000,
  });
  receiveLot(db, supplierId, productId, {
    date: '2026-11-18', qty: 300, unitPriceTwd: 65250, overhead: 750,
  });
}

function count(db, table) {
  return Number(db.prepare(`select count(*) as c from ${table}`).get().c);
}

function captureError(fn) {
  try { fn(); } catch (err) { return err; }
  return assert.fail('預期會丟出錯誤，但沒有');
}

test('preview lists every document in range, including already-paid ones', () => {
  const { db, customerId, productId } = setup();
  twoLots(db, customerId, productId);

  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-03', tax_rate: 0.05,
    items: [{ product_id: productId, qty: 120, price_unit: 'pcs', unit_price_twd: 800 }],
  });

  const { header, rows, totals } = previewStatement(db, {
    type: 'customer', party_id: customerId, start: '2026-11-26', end: '2026-12-25',
  });

  assert.equal(header.period_start, '2026-11-26');
  assert.equal(header.period_end, '2026-12-25');
  assert.equal(header.party.id, customerId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].doc_no, sale.doc_no);
  // 120 × 800 = 96,000；稅 5% = 4,800；含稅 100,800。
  assert.equal(rows[0].net, 96000);
  assert.equal(rows[0].tax, 4800);
  assert.equal(rows[0].gross, 100800);
  assert.equal(rows[0].currency, 'TWD');
  assert.equal(totals.net, 96000);
  assert.equal(totals.tax, 4800);
  assert.equal(totals.gross, 100800);
  assert.equal(totals.paid, 0);
  assert.equal(totals.balance, 100800);
  assert.equal(totals.currency, 'TWD');
});

test('totals split into gross, paid and balance', () => {
  const { db, customerId, productId } = setup();
  twoLots(db, customerId, productId);

  // 三筆銷貨：100,800 / 48,000 / 28,800，其中第二筆已收款。
  createSale(db, {
    customer_id: customerId, date: '2026-12-01', tax_rate: 0.05,
    items: [{ product_id: productId, qty: 120, price_unit: 'pcs', unit_price_twd: 800 }],
  });
  const s2 = createSale(db, {
    customer_id: customerId, date: '2026-12-05', tax_rate: 0,
    items: [{ product_id: productId, qty: 60, price_unit: 'pcs', unit_price_twd: 800 }],
  });
  const s3 = createSale(db, {
    customer_id: customerId, date: '2026-12-10', tax_rate: 0,
    items: [{ product_id: productId, qty: 36, price_unit: 'pcs', unit_price_twd: 800 }],
  });

  db.prepare('update sales set paid = 1, paid_at = ? where id = ?').run('2026-12-10T00:00:00Z', s2.id);

  const { totals } = previewStatement(db, {
    type: 'customer', party_id: customerId, start: '2026-11-26', end: '2026-12-25',
  });

  // 100,800 + 48,000 + 28,800 = 177,600；paid = 48,000；balance = 129,600。
  assert.equal(totals.gross, 177600);
  assert.equal(totals.paid, 48000);
  assert.equal(totals.balance, 129600);
});

test('supplier preview carries TWD amounts per row without exchange rate', () => {
  const { db, supplierId, productId } = setup();
  twoLots(db, supplierId, productId);

  const purchase = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-03', import_mode: 'overseas',
    tax_rate: 0, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
    // 舊 CNY 12000 分/100pcs × 4.35 = 台幣 52200 分/100pcs。
    items: [{ product_id: productId, qty: 500, price_unit: '100pcs', unit_price_twd: 52200 }],
  });

  const { header, rows, totals } = previewStatement(db, {
    type: 'supplier', party_id: supplierId, start: '2026-11-26', end: '2026-12-25',
  });

  assert.equal(header.party.id, supplierId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].doc_no, purchase.doc_no);
  // net = 500 × 52200 ÷ 100 = 261,000（台幣分），tax = 0，gross = net。
  assert.equal(rows[0].net, 261000);
  assert.equal(rows[0].tax, 0);
  assert.equal(rows[0].gross, 261000);
  assert.equal(rows[0].currency, 'TWD');
  assert.equal(rows[0].rate, undefined);
  assert.equal(rows[0].twd, rows[0].gross);
  assert.equal(totals.currency, 'TWD');
  assert.equal(totals.twd, 261000);
});

test('createStatement then setStatementStatus paid marks all docs in range as paid', () => {
  const { db, customerId, productId } = setup();
  twoLots(db, customerId, productId);

  createSale(db, {
    customer_id: customerId, date: '2026-12-01', tax_rate: 0,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  createSale(db, {
    customer_id: customerId, date: '2026-12-15', tax_rate: 0,
    items: [{ product_id: productId, qty: 20, price_unit: 'pcs', unit_price_twd: 1000 }],
  });

  const stmtId = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-25',
    label: '2026-12 月結',
  });
  assert.equal(count(db, 'statements'), 1);
  const stmt = db.prepare('select * from statements where id = ?').get(stmtId);
  assert.equal(stmt.status, 'draft');
  assert.equal(stmt.label, '2026-12 月結');

  setStatementStatus(db, stmtId, 'issued');
  assert.equal(db.prepare('select status from statements where id = ?').get(stmtId).status, 'issued');
  const issued = db.prepare('select issued_at from statements where id = ?').get(stmtId);
  assert.ok(issued.issued_at);

  setStatementStatus(db, stmtId, 'paid');
  const s1 = db.prepare('select paid from sales where date = ?').get('2026-12-01');
  const s2 = db.prepare('select paid from sales where date = ?').get('2026-12-15');
  assert.equal(s1.paid, 1);
  assert.equal(s2.paid, 1);
});

test('voiding a paid statement unmarks only its own docs', () => {
  const { db, customerId, productId } = setup();
  twoLots(db, customerId, productId);

  createSale(db, {
    customer_id: customerId, date: '2026-12-01', tax_rate: 0,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  createSale(db, {
    customer_id: customerId, date: '2026-12-15', tax_rate: 0,
    items: [{ product_id: productId, qty: 20, price_unit: 'pcs', unit_price_twd: 1000 }],
  });

  const stmtA = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-10', label: 'A',
  });
  const stmtB = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-25', label: 'B',
  });
  setStatementStatus(db, stmtA, 'issued');
  setStatementStatus(db, stmtA, 'paid'); // 涵蓋 12/01
  setStatementStatus(db, stmtB, 'issued'); // 涵蓋 12/01 和 12/15，但非 paid

  // 模擬 stmtB 之後也變 paid：直接把 12/15 標記。
  db.prepare('update sales set paid = 1 where date = ?').run('2026-12-15');

  // 作廢 stmtA：12/01 在 stmtA 期間內且 paid=1，但 stmtB 不是 paid → 退回 unpaid。
  // 12/15 不在 stmtA 期間內 → 不動。
  setStatementStatus(db, stmtA, 'draft');

  const s1 = db.prepare('select paid from sales where date = ?').get('2026-12-01');
  const s2 = db.prepare('select paid from sales where date = ?').get('2026-12-15');
  assert.equal(s1.paid, 0);
  assert.equal(s2.paid, 1);
});

test('voiding leaves docs covered by another paid statement still paid', () => {
  const { db, customerId, productId } = setup();
  twoLots(db, customerId, productId);

  createSale(db, {
    customer_id: customerId, date: '2026-12-01', tax_rate: 0,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  });

  const stmtA = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-10', label: 'A',
  });
  const stmtB = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-25', label: 'B',
  });
  setStatementStatus(db, stmtA, 'issued');
  setStatementStatus(db, stmtA, 'paid');
  setStatementStatus(db, stmtB, 'issued');
  setStatementStatus(db, stmtB, 'paid'); // 兩張都 paid，都涵蓋 12/01

  // 作廢 stmtA：12/01 還被 stmtB（paid）涵蓋 → 保持 paid。
  setStatementStatus(db, stmtA, 'draft');

  const s1 = db.prepare('select paid from sales where date = ?').get('2026-12-01');
  assert.equal(s1.paid, 1);
});

test('overlaps are reported when creating a second statement over the same range', () => {
  const { db, customerId } = setup();

  const stmtId = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-25', label: '2026-12 月結',
  });
  setStatementStatus(db, stmtId, 'issued');

  const { overlaps } = previewStatement(db, {
    type: 'customer', party_id: customerId,
    start: '2026-12-01', end: '2026-12-10',
  });

  assert.equal(overlaps.length, 1);
  assert.equal(overlaps[0].doc_no, 'ST202612-C-001');
  assert.equal(overlaps[0].label, '2026-12 月結');
});

test('preview on an empty period returns zero totals and no rows', () => {
  const { db, customerId } = setup();

  const { rows, totals, overlaps } = previewStatement(db, {
    type: 'customer', party_id: customerId,
    start: '2026-11-26', end: '2026-12-25',
  });

  assert.equal(rows.length, 0);
  assert.equal(totals.net, 0);
  assert.equal(totals.tax, 0);
  assert.equal(totals.gross, 0);
  assert.equal(totals.paid, 0);
  assert.equal(totals.balance, 0);
  assert.equal(overlaps.length, 0);
});

test('statement doc number uses format A STYYYYMM-C-NNN / STYYYYMM-S-NNN', () => {
  const { db, supplierId, customerId } = setup();

  const c1 = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-25', label: 'C1',
  });
  const c2 = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-12-26', period_end: '2027-01-25', label: 'C2',
  });
  const s1 = createStatement(db, {
    type: 'supplier', party_id: supplierId,
    period_start: '2026-11-26', period_end: '2026-12-25', label: 'S1',
  });

  const rows = db.prepare('select id, doc_no from statements order by id').all();
  const byId = new Map(rows.map((r) => [Number(r.id), r.doc_no]));
  assert.equal(byId.get(c1), 'ST202612-C-001');
  assert.equal(byId.get(c2), 'ST202701-C-001');
  assert.equal(byId.get(s1), 'ST202612-S-001');
});

test('preview rows are ordered newest first for screen while totals are unaffected', () => {
  const { db, customerId, productId } = setup();
  twoLots(db, customerId, productId);

  createSale(db, {
    customer_id: customerId, date: '2026-12-01', tax_rate: 0,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  createSale(db, {
    customer_id: customerId, date: '2026-12-15', tax_rate: 0,
    items: [{ product_id: productId, qty: 20, price_unit: 'pcs', unit_price_twd: 1000 }],
  });

  const { rows, totals } = previewStatement(db, {
    type: 'customer', party_id: customerId, start: '2026-11-26', end: '2026-12-25',
  });

  assert.deepEqual(rows.map((r) => r.date), ['2026-12-15', '2026-12-01']);
  assert.equal(totals.net, 30000);
  assert.equal(totals.gross, 30000);
  assert.equal(totals.balance, 30000);
});

test('issued statement preserves its full display snapshot until voided and reissued', () => {
  const { db, customerId, productId } = setup();
  twoLots(db, customerId, productId);
  createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 2000 }],
  });
  const statementId = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-12-01', period_end: '2026-12-25', label: '2026-12 月結',
  });
  setStatementStatus(db, statementId, 'issued');
  const issued = getStatement(db, statementId);
  assert.equal(issued.header.party.name, '台中客戶');
  assert.equal(issued.rows[0].label, 'UN 27*35*5（PU）');
  assert.equal(typeof db.prepare('select snapshot_json from statements where id=?').get(statementId).snapshot_json, 'string');

  updateProduct(db, productId, { name: '改名商品' });
  updateParty(db, 'customer', customerId, { name: '改名客戶' });
  const stillIssued = getStatement(db, statementId);
  assert.equal(stillIssued.header.party.name, '台中客戶');
  assert.equal(stillIssued.rows[0].label, 'UN 27*35*5（PU）');

  setStatementStatus(db, statementId, 'draft');
  assert.equal(getStatement(db, statementId).header.party.name, '改名客戶');
  setStatementStatus(db, statementId, 'issued');
  assert.equal(getStatement(db, statementId).header.party.name, '改名客戶');
  assert.equal(getStatement(db, statementId).rows[0].label, '改名商品（PU）');
});
