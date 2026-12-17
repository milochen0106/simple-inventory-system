import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProductRows, buildProductListQuery } from '../public/views/products.js';
import {
  buildPurchaseTotals, validatePurchaseForm, buildPurchaseListQuery, purchaseRowClass,
  purchaseLandedCostLabel,
} from '../public/views/purchases.js';
import { buildSaleTotals, validateSaleForm, buildSaleListQuery, saleRowClass } from '../public/views/sales.js';
import { buildPartySummary, buildPartyRows, buildPartyPayload } from '../public/views/_party.js';
import { statementUrl, groupRowsForPrint, buildStatementSummaryCards } from '../public/views/statements.js';
import { buildDashboardCards } from '../public/views/dashboard.js';

test('buildProductRows marks low stock with a warning flag', () => {
  const rows = buildProductRows([{ id: 1, name: 'O-Ring', stock_qty: 80, safety_stock: 100 }]);
  assert.equal(rows[0].isLow, true);
});

test('buildProductRows shows 0 stock without crashing when there are no lots', () => {
  const rows = buildProductRows([{ id: 1, stock_qty: 0, safety_stock: 0 }]);
  assert.equal(rows[0].stockText, '0');
  assert.equal(rows[0].isLow, false);
});

test('rows sort by stock ascending when requested', () => {
  const rows = buildProductRows(
    [
      { id: 1, name: 'A', stock_qty: 50, safety_stock: 10 },
      { id: 2, name: 'B', stock_qty: 10, safety_stock: 10 },
      { id: 3, name: 'C', stock_qty: 100, safety_stock: 10 },
    ],
    { sortBy: 'stock_qty', sortDir: 'asc' }
  );
  assert.equal(rows[0].id, 2);
  assert.equal(rows[1].id, 1);
  assert.equal(rows[2].id, 3);
});

test('rows sort by stock descending when requested', () => {
  const rows = buildProductRows(
    [
      { id: 1, name: 'A', stock_qty: 50, safety_stock: 10 },
      { id: 2, name: 'B', stock_qty: 10, safety_stock: 10 },
    ],
    { sortBy: 'stock_qty', sortDir: 'desc' }
  );
  assert.equal(rows[0].id, 1);
  assert.equal(rows[1].id, 2);
});

test('buildProductRows handles missing stock_qty safely', () => {
  const rows = buildProductRows([{ id: 1, name: 'A' }]);
  assert.equal(rows[0].stock_qty, 0);
  assert.equal(rows[0].stockText, '0');
});

test('buildProductRows preserves product fields', () => {
  const rows = buildProductRows([{
    id: 7, name: 'UN 27*35*5', spec: 'UN', material: 'PU',
    stock_qty: 420, safety_stock: 100, note: '常用',
  }]);
  assert.equal(rows[0].name, 'UN 27*35*5');
  assert.equal(rows[0].spec, 'UN');
  assert.equal(rows[0].material, 'PU');
  assert.equal(rows[0].isLow, false);
  assert.equal(rows[0].note, '常用');
});

test('buildPurchaseTotals matches the spec example exactly', () => {
  const t = buildPurchaseTotals({
    import_mode: 'overseas', tax_rate: 0, tax_in_cost: false,
    customs_duty_twd: 30000, freight_twd: 15000,
    items: [{ qty: 500, unit_price_twd: 522, price_unit: 'pcs' }],
  });
  assert.equal(t.subtotal_twd, 261000);
  assert.equal(t.total_cost_twd, 306000);
});

test('buildPurchaseTotals adds tax into cost when tax_in_cost is true', () => {
  const t = buildPurchaseTotals({ import_mode: 'local', tax_rate: 0.05, tax_in_cost: true,
    customs_duty_twd: 0, freight_twd: 0, items: [{ qty: 100, unit_price_twd: 430, price_unit: 'pcs' }] });
  // subtotal 43000, tax 2150 入成本
  assert.equal(t.subtotal_twd, 43000);
  assert.equal(t.tax_twd, 2150);
  assert.equal(t.total_cost_twd, 45150);
});

test('buildPurchaseTotals excludes tax from cost for overseas imports', () => {
  const t = buildPurchaseTotals({ tax_rate: 0.05, tax_in_cost: true,
    import_mode: 'overseas', customs_duty_twd: 0, freight_twd: 0,
    items: [{ qty: 100, unit_price_twd: 430, price_unit: 'pcs' }] });
  assert.equal(t.tax_twd, 0);
  assert.equal(t.total_cost_twd, 43000);
});

test('purchase landed unit cost displays NT$ 4 decimals and masks reader', () => {
  assert.equal(purchaseLandedCostLabel(5062500, true), 'NT$50.6250');
  assert.equal(purchaseLandedCostLabel(30400, true), 'NT$0.3040');
  assert.equal(purchaseLandedCostLabel(5062500, false), '—');
  assert.equal(purchaseLandedCostLabel(null, true), '—');
  assert.equal(purchaseLandedCostLabel(undefined, true), '—');
});

test('form rejects a line with qty 0 before sending', () => {
  const result = validatePurchaseForm({ items: [{ qty: 0 }] });
  assert.equal(result.ok, false);
});

test('form rejects negative unit price', () => {
  const result = validatePurchaseForm({ items: [{ qty: 10, unit_price_twd: -5 }] });
  assert.equal(result.ok, false);
});

test('form rejects invalid import_mode and partial source memo', () => {
  assert.equal(validatePurchaseForm({ import_mode: 'cn', items: [{ qty: 10, unit_price_twd: 100 }] }).ok, false);
  assert.equal(validatePurchaseForm({
    supplier_id: 1, date: '2026-12-03', import_mode: 'overseas', source_currency: 'CNY',
    items: [{ product_id: 1, qty: 10, unit_price_twd: 100, price_unit: 'pcs' }],
  }).ok, false);
});

test('form accepts valid purchase', () => {
  const result = validatePurchaseForm({
    supplier_id: 1,
    date: '2026-12-03',
    import_mode: 'overseas',
    items: [{ product_id: 1, qty: 10, unit_price_twd: 1000, price_unit: 'pcs' }],
  });
  assert.equal(result.ok, true);
});

test('buildSaleTotals computes tax on the document total', () => {
  const t = buildSaleTotals({ tax_rate: 0.05, items: [
    { qty: 500, unit_price_twd: 120, price_unit: 'pcs' },
    { qty: 300, unit_price_twd: 120, price_unit: 'pcs' },
  ]});
  assert.equal(t.subtotal_twd, 96000);
  assert.equal(t.tax_twd, 4800);
  assert.equal(t.total_twd, 100800);
});

test('validateSaleForm flags a line exceeding available stock', () => {
  const v = validateSaleForm({ customer_id: 1, date: '2026-12-03', items: [{ product_id: 1, qty: 600 }] }, { 1: 420 });
  assert.equal(v.ok, false);
  assert.match(v.errors[0], /庫存不足/);
});

test('validateSaleForm sums duplicate lines of the same product before checking stock', () => {
  const v = validateSaleForm({ customer_id: 1, date: '2026-12-03', items: [{ product_id: 1, qty: 300 }, { product_id: 1, qty: 300 }] }, { 1: 420 });
  assert.equal(v.ok, false);
});

test('validateSaleForm passes when stock is sufficient', () => {
  const v = validateSaleForm({ customer_id: 1, date: '2026-12-03', items: [{ product_id: 1, qty: 100 }] }, { 1: 420 });
  assert.equal(v.ok, true);
});

test('buildPartySummary renders unpaid in red flag when over zero', () => {
  const s = buildPartySummary({ total_cents: 500000, unpaid_cents: 120000 });
  assert.equal(s.isOverdue, true);
  assert.equal(s.unpaidText, 'NT$1,200.00');
});

test('buildPartySummary handles zero documents', () => {
  const s = buildPartySummary({ total_cents: 0, unpaid_cents: 0 });
  assert.equal(s.isOverdue, false);
  assert.equal(s.totalText, 'NT$0.00');
  assert.equal(s.unpaidText, 'NT$0.00');
});

test('statementUrl builds the preview query from the 26-25 period', () => {
  const q = statementUrl({ type: 'customer', party_id: 3, start: '2026-11-26', end: '2026-12-25' });
  assert.match(q, /type=customer/);
  assert.match(q, /party_id=3/);
  assert.match(q, /start=2026-11-26/);
  assert.match(q, /end=2026-12-25/);
});

test('groupRowsForPrint repeats the header and puts totals only on the last page', () => {
  const rows = Array.from({ length: 45 }, (_, i) => ({ doc_no: String(i) }));
  const g = groupRowsForPrint(rows, 20);
  assert.equal(g.pages.length, 3);
  assert.equal(g.showTotalsOnLast, true);
  assert.equal(g.pages[0].rows.length, 20);
  assert.equal(g.pages[1].rows.length, 20);
  assert.equal(g.pages[2].rows.length, 5);
  assert.equal(g.pages[0].showTotals, false);
  assert.equal(g.pages[1].showTotals, false);
  assert.equal(g.pages[2].showTotals, true);
});

test('groupRowsForPrint on zero rows still yields one page with zero totals', () => {
  const g = groupRowsForPrint([], 20);
  assert.equal(g.pages.length, 1);
  assert.equal(g.pages[0].rows.length, 0);
  assert.equal(g.pages[0].showTotals, true);
  assert.equal(g.showTotalsOnLast, true);
});

test('buildDashboardCards labels the period on every period card', () => {
  const cards = buildDashboardCards({
    period: { start: '2026-11-26', end: '2026-12-25', label: '2026-12 月結' },
    purchases: { net: 0, count: 0 },
    sales: { net: 0, gross: 0, count: 0 },
    gross_profit: 0,
    margin: 0,
    receivable: 0,
  });
  assert.equal(cards.length, 4);
  assert.match(cards[0].range, /11\/26/);
});

test('buildDashboardCards renders margin 0 without NaN on an empty database', () => {
  const cards = buildDashboardCards({
    period: { start: '2026-11-26', end: '2026-12-25', label: '2026-12 月結' },
    purchases: { net: 0, count: 0 },
    sales: { net: 0, gross: 0, count: 0 },
    gross_profit: 0,
    margin: 0,
    receivable: 0,
  });
  assert.ok(cards.every((c) => !String(c.value).includes('NaN')));
});

test('all view modules export a render function', async () => {
  const viewPaths = [
    '../public/views/dashboard.js',
    '../public/views/products.js',
    '../public/views/purchases.js',
    '../public/views/sales.js',
    '../public/views/suppliers.js',
    '../public/views/customers.js',
    '../public/views/returns.js',
    '../public/views/statements.js',
    '../public/views/settings.js',
  ];
  for (const p of viewPaths) {
    const mod = await import(p);
    assert.equal(typeof mod.render, 'function', `${p} must export render()`);
  }
});

test('buildProductListQuery builds filter query and omits empties', () => {
  const q = buildProductListQuery({ q: 'oil', material: 'NBR', low: true, includeInactive: true, sort: 'stock_qty', dir: 'desc' });
  assert.match(q, /q=oil/);
  assert.match(q, /material=NBR/);
  assert.match(q, /low=true/);
  assert.match(q, /includeInactive=true/);
  assert.match(q, /sort=stock_qty/);
  assert.match(q, /dir=desc/);
});

test('buildProductListQuery omits false/empty defaults', () => {
  const q = buildProductListQuery({ q: '', material: '', low: false, includeInactive: false, sort: '', dir: '' });
  assert.equal(q, '');
});

test('buildPurchaseListQuery supports date range exact date status and sort', () => {
  const q = buildPurchaseListQuery({ q: 'P2026', from: '2026-12-01', to: '2026-12-31', date: '2026-12-03', supplier_id: 2, paid: '0', sort: 'total_cost_twd', dir: 'asc' });
  assert.match(q, /q=P2026/);
  assert.match(q, /from=2026-12-01/);
  assert.match(q, /to=2026-12-31/);
  assert.match(q, /date=2026-12-03/);
  assert.match(q, /supplier_id=2/);
  assert.match(q, /paid=0/);
  assert.match(q, /sort=total_cost_twd/);
  assert.match(q, /dir=asc/);
});

test('buildSaleListQuery supports date range exact date status and sort', () => {
  const q = buildSaleListQuery({ q: 'S2026', from: '2026-12-01', to: '2026-12-31', date: '2026-12-03', customer_id: 3, paid: '1', sort: 'total_twd', dir: 'desc' });
  assert.match(q, /q=S2026/);
  assert.match(q, /from=2026-12-01/);
  assert.match(q, /to=2026-12-31/);
  assert.match(q, /date=2026-12-03/);
  assert.match(q, /customer_id=3/);
  assert.match(q, /paid=1/);
  assert.match(q, /sort=total_twd/);
  assert.match(q, /dir=desc/);
});

test('purchase and sale row classes provide visual distinction', () => {
  assert.equal(purchaseRowClass(), 'row-purchase');
  assert.equal(saleRowClass(), 'row-sale');
});

test('buildPartyRows includes home phone, mobile, fax, address', () => {
  const rows = buildPartyRows([{
    id: 1, name: '供應商A', contact: '王小姐', phone: '02-11112222', mobile: '0912-345-678',
    fax: '02-33334444', address: '台中市西屯區工業一路1號', tax_id: '12345678',
    payment_type: 'monthly', is_active: 1, total_cents: 10000, unpaid_cents: 2000, doc_count: 2,
  }]);
  assert.equal(rows[0].phone, '02-11112222');
  assert.equal(rows[0].mobile, '0912-345-678');
  assert.equal(rows[0].fax, '02-33334444');
  assert.equal(rows[0].address, '台中市西屯區工業一路1號');
});

test('buildPartyRows defaults missing contact fields to empty strings', () => {
  const rows = buildPartyRows([{ id: 2, name: '客戶B' }]);
  assert.equal(rows[0].phone, '');
  assert.equal(rows[0].mobile, '');
  assert.equal(rows[0].fax, '');
  assert.equal(rows[0].address, '');
});

test('buildPartyPayload maps and trims home phone, mobile, fax, address', () => {
  const payload = buildPartyPayload({
    name: ' 名稱 ', contact: ' 聯絡人 ', phone: ' 02-1111 ', mobile: ' 0912 ',
    fax: ' 02-2222 ', address: ' 台北市信義區 ', tax_id: ' A123 ', note: ' 備註 ',
    payment_type: 'prepaid',
  }, 'supplier');
  assert.deepEqual(payload, {
    name: '名稱',
    contact: '聯絡人',
    phone: '02-1111',
    mobile: '0912',
    fax: '02-2222',
    address: '台北市信義區',
    tax_id: 'A123',
    note: '備註',
    payment_type: 'prepaid',
  });
});

test('buildPartyPayload omits payment_type for customers', () => {
  const payload = buildPartyPayload({
    name: '客戶', contact: '', phone: '', mobile: '', fax: '', address: '', tax_id: '', note: '',
    payment_type: 'monthly',
  }, 'customer');
  assert.equal(Object.hasOwn(payload, 'payment_type'), false);
  assert.equal(payload.mobile, '');
  assert.equal(payload.fax, '');
  assert.equal(payload.address, '');
});

test('buildStatementSummaryCards returns reconciliation cards with doc count and totals', () => {
  const cards = buildStatementSummaryCards({
    rows: [
      { doc_id: 10, net: 10000, tax: 500, gross: 10500 },
      { doc_id: 10, net: 5000, tax: 250, gross: 5250 },
      { doc_id: 11, net: 20000, tax: 1000, gross: 21000 },
    ],
    totals: { net: 35000, tax: 1750, gross: 36750, paid: 10500, balance: 26250, currency: 'TWD' },
  }, 'customer');
  assert.equal(cards.length, 6);
  assert.deepEqual(cards.map((c) => c.label), ['單據數', '未稅金額', '稅額', '含稅金額', '已收款', '應收餘額']);
  assert.equal(cards[0].value, '2');
  assert.equal(cards[1].value, 'NT$350.00');
  assert.equal(cards[2].value, 'NT$17.50');
  assert.equal(cards[3].value, 'NT$367.50');
  assert.equal(cards[4].value, 'NT$105.00');
  assert.equal(cards[5].value, 'NT$262.50');
  assert.equal(cards[5].tone, 'danger');
});

test('buildStatementSummaryCards uses supplier labels and no danger tone when settled', () => {
  const cards = buildStatementSummaryCards({
    rows: [],
    totals: { net: 0, tax: 0, gross: 0, paid: 0, balance: 0, currency: 'CNY' },
  }, 'supplier');
  assert.deepEqual(cards.map((c) => c.label), ['單據數', '未稅金額', '稅額', '含稅金額', '已付款', '應付餘額']);
  assert.equal(cards[0].value, '0');
  assert.equal(cards[5].tone, '');
});
