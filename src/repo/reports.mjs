// Sprint 6 發票彙總匯出：供會計申報勾稽的 CSV（銷貨／進貨／退貨折讓三段）。
// 金額單位：新台幣元，小數 2 位（由整數分換算）。
import { AppError } from '../errors.mjs';
import { costCentsFromMilli, fmtUnitCost, mulDivHalfUp, periodFor, qtyToMilli } from '../../shared/domain.mjs';
import { todayTaipei } from './controls.mjs';
import { assertDateInRange, paymentMethodLabel, validDateStr } from './payment-terms.mjs';
import { unclearedChecks } from './payments.mjs';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const INVOICE_STATUS_LABELS = { not_issued: '未開立', issued: '已開立', void: '已作廢' };

function csvField(value) {
  let s = value == null ? '' : String(value);
  // E4：CSV 公式注入防護（同 routes.mjs csvField）。
  if (typeof value === 'string' && /^\s*[=+\-@|]/.test(s) && !/^\s*[-+]\d+(\.\d+)?\s*$/.test(s)) {
    s = `'${s}`;
  }
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvLine(values) {
  return values.map(csvField).join(',');
}

/** 整數分 → 元字串（小數 2 位），例：105000 → "1050.00"。 */
function yuan(cents) {
  const n = Number(cents ?? 0);
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(n));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function normalizeBound(value, label) {
  if (value == null || String(value).trim() === '') return null;
  const date = String(value).trim();
  if (!DATE_PATTERN.test(date) || !validDateStr(date)) {
    throw new AppError(`${label}「${value}」格式不正確，應為 YYYY-MM-DD。`, 'BAD_REQUEST', { [label]: value });
  }
  // 低6：格式外亦驗真實日期（2026-02-31 拒絕，不靜默偏移報表範圍）。
  const probe = new Date(Date.UTC(
    Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)),
  ));
  if (probe.getUTCFullYear() !== Number(date.slice(0, 4))
    || probe.getUTCMonth() !== Number(date.slice(5, 7)) - 1
    || probe.getUTCDate() !== Number(date.slice(8, 10))) {
    throw new AppError(`${label}「${value}」不是真實存在的日期。`, 'BAD_REQUEST', { [label]: value });
  }
  return assertDateInRange(date, label);
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ from?: string, to?: string, includePurchases?: boolean }} opts
 *   includePurchases=false（唯讀角色）時不輸出進貨段與進貨退貨列。
 * @returns {string} CSV 文字（不含 BOM，由路由層加）
 */
export function invoiceSummaryCsv(db, { from = '', to = '', includePurchases = true, maskTaxId = false } = {}) {
  const start = normalizeBound(from, 'from');
  const end = normalizeBound(to, 'to');
  if (start && end && end < start) {
    throw new AppError('結束日期不可早於起始日期。', 'BAD_REQUEST', { from: start, to: end });
  }
  const range = (column) => {
    const clauses = [];
    const params = [];
    if (start) { clauses.push(`${column} >= ?`); params.push(start); }
    if (end) { clauses.push(`${column} <= ?`); params.push(end); }
    return { sql: clauses.length ? ` where ${clauses.join(' and ')}` : '', params };
  };

  const lines = [
    '# 發票彙總（金額單位：新台幣元）',
    `# 期間：${start ?? '不限'} ～ ${end ?? '不限'}`,
  ];

  // ── 銷貨段 ──
  const salesRange = range('s.date');
  const sales = db.prepare(`
    select s.date, s.doc_no, c.name as party_name, c.tax_id,
           s.subtotal_twd, s.tax_twd, s.total_twd,
           s.invoice_no, s.invoice_date, s.invoice_status
      from sales s join customers c on c.id = s.customer_id
      ${salesRange.sql}
     order by s.date, s.id
  `).all(...salesRange.params);
  lines.push('[銷貨]');
  lines.push(csvLine(['日期', '單號', '客戶', '統編', '未稅金額', '稅額', '含稅金額', '發票號碼', '發票日期', '發票狀態']));
  let salesSubtotal = 0; let salesTax = 0; let salesTotal = 0;
  for (const row of sales) {
    salesSubtotal += Number(row.subtotal_twd);
    salesTax += Number(row.tax_twd);
    salesTotal += Number(row.total_twd);
    lines.push(csvLine([
      row.date, row.doc_no, row.party_name, maskTaxId ? '' : (row.tax_id ?? ''),
      yuan(row.subtotal_twd), yuan(row.tax_twd), yuan(row.total_twd),
      row.invoice_no ?? '', row.invoice_date ?? '',
      INVOICE_STATUS_LABELS[row.invoice_status] ?? row.invoice_status,
    ]));
  }
  // L4：合計依發票狀態分列（申報用已開立與未開立/作廢分開），總合計保留勾稽。
  for (const status of ['issued', 'not_issued', 'void']) {
    const part = sales.filter((row) => row.invoice_status === status);
    lines.push(csvLine([
      `銷貨合計（${INVOICE_STATUS_LABELS[status]}）`, '', '', '',
      yuan(part.reduce((sum, row) => sum + Number(row.subtotal_twd), 0)),
      yuan(part.reduce((sum, row) => sum + Number(row.tax_twd), 0)),
      yuan(part.reduce((sum, row) => sum + Number(row.total_twd), 0)),
      '', '', '',
    ]));
  }
  lines.push(csvLine(['銷貨合計', '', '', '', yuan(salesSubtotal), yuan(salesTax), yuan(salesTotal), '', '', '']));

  // ── 進貨段（唯讀角色不匯出） ──
  if (includePurchases) {
    const purchasesRange = range('p.date');
    const purchases = db.prepare(`
      select p.date, p.doc_no, s.name as party_name, s.tax_id,
             p.subtotal_twd, p.tax_twd, p.total_twd,
             p.supplier_invoice_no, p.supplier_invoice_date
        from purchases p join suppliers s on s.id = p.supplier_id
        ${purchasesRange.sql}
       order by p.date, p.id
    `).all(...purchasesRange.params);
    lines.push('[進貨]');
    lines.push(csvLine(['日期', '單號', '供應商', '統編', '未稅金額', '稅額', '含稅金額', '供應商發票號碼', '發票日期']));
    let subtotal = 0; let tax = 0; let total = 0;
    for (const row of purchases) {
      subtotal += Number(row.subtotal_twd);
      tax += Number(row.tax_twd);
      total += Number(row.total_twd);
      lines.push(csvLine([
        row.date, row.doc_no, row.party_name, maskTaxId ? '' : (row.tax_id ?? ''),
        yuan(row.subtotal_twd), yuan(row.tax_twd), yuan(row.total_twd),
        row.supplier_invoice_no ?? '', row.supplier_invoice_date ?? '',
      ]));
    }
    // L4：進貨依有無供應商發票分列（無發票不可扣抵進項）。
    for (const [label, part] of [
      ['進貨合計（有供應商發票）', purchases.filter((row) => row.supplier_invoice_no)],
      ['進貨合計（無供應商發票）', purchases.filter((row) => !row.supplier_invoice_no)],
    ]) {
      lines.push(csvLine([
        label, '', '', '',
        yuan(part.reduce((sum, row) => sum + Number(row.subtotal_twd), 0)),
        yuan(part.reduce((sum, row) => sum + Number(row.tax_twd), 0)),
        yuan(part.reduce((sum, row) => sum + Number(row.total_twd), 0)),
        '', '',
      ]));
    }
    lines.push(csvLine(['進貨合計', '', '', '', yuan(subtotal), yuan(tax), yuan(total), '', '']));
  }

  // ── 退貨折讓段 ──
  const returnsRange = range('r.date');
  const typeClause = includePurchases ? '' : " and r.type = 'sales_return'";
  const returns = db.prepare(`
    select r.date, r.doc_no, r.type,
           case when r.type = 'sales_return' then c.name else s.name end as party_name,
           case when r.type = 'sales_return' then c.tax_id else s.tax_id end as tax_id,
           r.subtotal_twd, r.tax_twd, r.total_twd,
           r.allowance_no, r.allowance_date,
           case when r.type = 'sales_return' then so.doc_no else po.doc_no end as original_doc_no
      from returns r
      left join customers c on r.type = 'sales_return' and c.id = r.party_id
      left join suppliers s on r.type = 'purchase_return' and s.id = r.party_id
      left join sales so on r.type = 'sales_return' and so.id = r.original_doc_id
      left join purchases po on r.type = 'purchase_return' and po.id = r.original_doc_id
      ${returnsRange.sql}${returnsRange.sql ? typeClause : (typeClause ? ` where 1 = 1${typeClause}` : '')}
     order by r.date, r.id
  `).all(...returnsRange.params);
  lines.push('[退貨折讓]');
  lines.push(csvLine(['日期', '退貨單號', '類型', '往來對象', '統編', '未稅金額', '稅額', '含稅金額', '折讓單號', '折讓日期', '原單號']));
  let retSubtotal = 0; let retTax = 0; let retTotal = 0;
  for (const row of returns) {
    retSubtotal += Number(row.subtotal_twd);
    retTax += Number(row.tax_twd);
    retTotal += Number(row.total_twd);
    lines.push(csvLine([
      row.date, row.doc_no,
      row.type === 'sales_return' ? '銷貨退貨' : '進貨退貨',
      row.party_name ?? '', maskTaxId ? '' : (row.tax_id ?? ''),
      yuan(row.subtotal_twd), yuan(row.tax_twd), yuan(row.total_twd),
      row.allowance_no ?? '', row.allowance_date ?? '', row.original_doc_no ?? '',
    ]));
  }
  // L4：折讓合計依銷貨/進貨退貨獨立分列，總合計保留勾稽。
  for (const [label, part] of [
    ['銷貨退貨折讓合計', returns.filter((row) => row.type === 'sales_return')],
    ['進貨退貨折讓合計', returns.filter((row) => row.type === 'purchase_return')],
  ]) {
    if (!includePurchases && label.startsWith('進貨')) continue;
    lines.push(csvLine([
      label, '', '', '', '',
      yuan(part.reduce((sum, row) => sum + Number(row.subtotal_twd), 0)),
      yuan(part.reduce((sum, row) => sum + Number(row.tax_twd), 0)),
      yuan(part.reduce((sum, row) => sum + Number(row.total_twd), 0)),
      '', '', '',
    ]));
  }
  lines.push(csvLine(['退貨折讓合計', '', '', '', '', yuan(retSubtotal), yuan(retTax), yuan(retTotal), '', '', '']));

  return lines.join('\r\n');
}

// ───────────────── Sprint 9 F2 收付款彙總／F3 存貨評價＋進銷存彙總 ─────────────────

/** 期間正規化：未給起訖時預設本月結期（26 日～次月 25 日）。 */
function normalizePeriod(from, to) {
  const start = normalizeBound(from, 'from');
  const end = normalizeBound(to, 'to');
  if (!start && !end) {
    const period = periodFor(todayTaipei());
    return { from: period.start, to: period.end };
  }
  const resolved = { from: start ?? '0000-01-01', to: end ?? '9999-12-31' };
  if (resolved.to < resolved.from) {
    throw new AppError('結束日期不可早於起始日期。', 'BAD_REQUEST', resolved);
  }
  return resolved;
}

function groupSum(rows, keyOf, labelOf) {
  const map = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    const entry = map.get(key) ?? { ...labelOf(row), count: 0, amount_twd: 0 };
    entry.count += 1;
    entry.amount_twd += Number(row.amount_twd);
    map.set(key, entry);
  }
  return [...map.values()].sort((a, b) => b.amount_twd - a.amount_twd);
}

/**
 * F2 收付款彙總：期間內 payments 逐筆＋依對象/方式彙總，合計與 payments 表勾稽。
 * 收款 = sale 付款（客戶），付款 = purchase 付款（供應商）；含退貨沖抵與對帳單結清。
 * N-3 分列：total_twd = cash_total（現金/匯款/票據等實際流入）+ offset_total
 * （退貨沖抵等非現金沖抵）；breakdown 再分現金類／票據（未兌現子項）／
 * 對帳單結清未指定方式／沖抵。跳票付款失效，不計入合計，另列
 * bounced_total_twd，逐筆明細仍留痕標示。
 */
export function paymentsSummary(db, { from = '', to = '', uncleared_checks = false, include_overdue_checks = false, today = null } = {}) {
  const period = normalizePeriod(from, to);
  const rows = db.prepare(`
    select p.id, p.doc_type, p.doc_id, p.amount_twd, p.paid_date, p.method,
           p.check_no, p.check_due_date, p.check_cleared, p.check_bounced, p.note,
           case when p.doc_type = 'sale' then s.doc_no else pu.doc_no end as doc_no,
           case when p.doc_type = 'sale' then s.customer_id else pu.supplier_id end as party_id,
           case when p.doc_type = 'sale' then c.name else su.name end as party_name
      from payments p
      left join sales s on p.doc_type = 'sale' and s.id = p.doc_id
      left join customers c on c.id = s.customer_id
      left join purchases pu on p.doc_type = 'purchase' and pu.id = p.doc_id
      left join suppliers su on su.id = pu.supplier_id
     where p.paid_date >= ? and p.paid_date <= ?
     order by p.paid_date, p.id
  `).all(period.from, period.to).map((row) => ({
    id: Number(row.id),
    kind: row.doc_type === 'sale' ? 'receipt' : 'payment',
    doc_type: row.doc_type,
    doc_id: Number(row.doc_id),
    doc_no: row.doc_no ?? null,
    party_id: row.party_id == null ? null : Number(row.party_id),
    party_name: row.party_name ?? null,
    paid_date: row.paid_date,
    method: row.method ?? null,
    method_label: paymentMethodLabel(row.method),
    check_no: row.check_no ?? null,
    check_due_date: row.check_due_date ?? null,
    check_cleared: Number(row.check_cleared ?? 0),
    check_bounced: Number(row.check_bounced ?? 0),
    category: row.method === '退貨沖抵' ? 'offset'
      : row.method === 'check' ? 'check'
        : row.method === '對帳單結清' ? 'statement' : 'cash',
    amount_twd: Number(row.amount_twd),
    note: row.note ?? null,
  }));
  const summarize = (allEntries) => {
    const entries = allEntries.filter((r) => r.check_bounced !== 1);
    const bounced = allEntries.filter((r) => r.check_bounced === 1);
    const sumBy = (pred) => entries.filter(pred).reduce((sum, r) => sum + r.amount_twd, 0);
    const offsetTotal = sumBy((r) => r.category === 'offset');
    const total = entries.reduce((sum, r) => sum + r.amount_twd, 0);
    return {
      by_party: groupSum(entries, (r) => `party:${r.party_id}`, (r) => ({
        party_id: r.party_id, party_name: r.party_name,
      })),
      by_method: groupSum(entries, (r) => `method:${r.method_label}`, (r) => ({
        method: r.method, method_label: r.method_label,
      })),
      count: entries.length,
      total_twd: total,
      cash_total: total - offsetTotal,
      offset_total: offsetTotal,
      breakdown: {
        cash_twd: sumBy((r) => r.category === 'cash'),
        check_twd: sumBy((r) => r.category === 'check'),
        check_uncleared_twd: sumBy((r) => r.category === 'check' && r.check_cleared !== 1),
        statement_twd: sumBy((r) => r.category === 'statement'),
        offset_twd: offsetTotal,
      },
      bounced_count: bounced.length,
      bounced_total_twd: bounced.reduce((sum, r) => sum + r.amount_twd, 0),
    };
  };
  const result = {
    period,
    receipts: summarize(rows.filter((r) => r.kind === 'receipt')),
    payments_out: summarize(rows.filter((r) => r.kind === 'payment')),
    entries: rows,
  };
  // M2：結帳報表可篩未兌現支票（票到期日 >= 今天且未標記兌現，不限報表期間）。
  if (uncleared_checks) {
    result.uncleared_checks = unclearedChecks(db, { today: today ?? todayTaipei(), includeOverdue: include_overdue_checks });
  }
  return result;
}

/** F2 CSV：彙總段＋逐筆明細；maskSupplierPayments（reader）時供應商付款金額留空。 */
export function paymentsSummaryCsv(db, { from = '', to = '', maskSupplierPayments = false } = {}) {
  const summary = paymentsSummary(db, { from, to });
  const amount = (kind, cents) => (maskSupplierPayments && kind === 'payment' ? '' : yuan(cents));
  const lines = [
    '# 收付款彙總（金額單位：新台幣元）',
    `# 期間：${summary.period.from} ～ ${summary.period.to}`,
    '[收款彙總（依客戶）]',
    csvLine(['客戶', '筆數', '金額']),
    ...summary.receipts.by_party.map((r) => csvLine([r.party_name ?? '', r.count, yuan(r.amount_twd)])),
    csvLine(['收款合計', summary.receipts.count, yuan(summary.receipts.total_twd)]),
    csvLine(['其中：現金/匯款', '', yuan(summary.receipts.breakdown.cash_twd)]),
    csvLine(['其中：票據（未兌現）', '', `${yuan(summary.receipts.breakdown.check_twd)}（${yuan(summary.receipts.breakdown.check_uncleared_twd)}）`]),
    csvLine(['其中：對帳單結清（未指定方式）', '', yuan(summary.receipts.breakdown.statement_twd)]),
    csvLine(['現金/票據流入合計（cash_total）', '', yuan(summary.receipts.cash_total)]),
    csvLine(['非現金沖抵合計（offset_total）', '', yuan(summary.receipts.offset_total)]),
    ...(summary.receipts.bounced_count
      ? [csvLine(['跳票失效（不計入合計）', summary.receipts.bounced_count, yuan(summary.receipts.bounced_total_twd)])]
      : []),
    '[收款彙總（依方式）]',
    csvLine(['方式', '筆數', '金額']),
    ...summary.receipts.by_method.map((r) => csvLine([r.method_label, r.count, yuan(r.amount_twd)])),
    '[付款彙總（依供應商）]',
    csvLine(['供應商', '筆數', '金額']),
    ...summary.payments_out.by_party.map((r) => csvLine([r.party_name ?? '', r.count, amount('payment', r.amount_twd)])),
    csvLine(['付款合計', summary.payments_out.count, amount('payment', summary.payments_out.total_twd)]),
    csvLine(['其中：現金/匯款', '', amount('payment', summary.payments_out.breakdown.cash_twd)]),
    csvLine(['其中：票據（未兌現）', '', summary.payments_out.breakdown.check_twd == null || maskSupplierPayments
      ? '' : `${yuan(summary.payments_out.breakdown.check_twd)}（${yuan(summary.payments_out.breakdown.check_uncleared_twd)}）`]),
    csvLine(['其中：對帳單結清（未指定方式）', '', amount('payment', summary.payments_out.breakdown.statement_twd)]),
    csvLine(['現金/票據流出合計（cash_total）', '', amount('payment', summary.payments_out.cash_total)]),
    csvLine(['非現金沖抵合計（offset_total）', '', amount('payment', summary.payments_out.offset_total)]),
    ...(summary.payments_out.bounced_count
      ? [csvLine(['跳票失效（不計入合計）', summary.payments_out.bounced_count, amount('payment', summary.payments_out.bounced_total_twd)])]
      : []),
    '[付款彙總（依方式）]',
    csvLine(['方式', '筆數', '金額']),
    ...summary.payments_out.by_method.map((r) => csvLine([r.method_label, r.count, amount('payment', r.amount_twd)])),
    '[逐筆明細]',
    csvLine(['日期', '收/付', '對象', '單號', '方式', '票號', '支票到期日', '已兌現', '跳票', '金額', '備註']),
    ...summary.entries.map((r) => csvLine([
      r.paid_date, r.kind === 'receipt' ? '收款' : '付款', r.party_name ?? '',
      r.doc_no ?? '', r.method_label, r.check_no ?? '', r.check_due_date ?? '',
      r.method === 'check' ? (r.check_cleared ? '是' : '否') : '',
      r.check_bounced ? '是（失效）' : '',
      amount(r.kind, r.amount_twd), r.note ?? '',
    ])),
  ];
  return lines.join('\r\n');
}

/**
 * F3 存貨評價（目前）：零件庫存量 × 平均成本；set 顯示可組數與組成本參考，
 * 不重複計入存貨總額（零件已計入）。
 */
export function inventoryValuation(db) {
  const products = db.prepare(
    'select id, sku, name, spec, material, product_type, stock_qty, avg_cost_milli, is_active from products order by product_type, name, id',
  ).all();
  const parts = [];
  const sets = [];
  // 中-10：set 組成一次載入分組（原逐 set 查詢，10k SKU 下 N+1）。
  const componentsBySet = new Map();
  for (const c of db.prepare(`
        select sc.set_product_id, sc.component_product_id, sc.qty_per_set,
               cp.name as component_name, cp.sku as component_sku,
               cp.stock_qty as component_stock_qty,
               cp.avg_cost_milli as component_avg_cost_milli
          from set_components sc join products cp on cp.id = sc.component_product_id
         order by sc.set_product_id, sc.id
      `).all()) {
    if (!componentsBySet.has(Number(c.set_product_id))) {
      componentsBySet.set(Number(c.set_product_id), []);
    }
    componentsBySet.get(Number(c.set_product_id)).push(c);
  }
  for (const p of products) {
    if (p.product_type === 'set') {
      const components = (componentsBySet.get(Number(p.id)) ?? []).map((c) => ({
        component_product_id: Number(c.component_product_id),
        component_name: c.component_name,
        component_sku: c.component_sku,
        qty_per_set: Number(c.qty_per_set),
        component_stock_qty: Number(c.component_stock_qty),
        component_avg_cost_milli: Number(c.component_avg_cost_milli),
        buildable_by_component: Math.floor(
          qtyToMilli(Number(c.component_stock_qty), '庫存') / qtyToMilli(Number(c.qty_per_set), '每組用量'),
        ),
      }));
      // 組成本（毫分/組）= Σ 每組用量千分位 × 零件平均成本毫分 ÷ 1000，half-up 至毫分。
      const setCost = mulDivHalfUp(
        components.reduce(
          (sum, c) => sum + qtyToMilli(c.qty_per_set, '每組用量') * c.component_avg_cost_milli, 0,
        ),
        1, 1000,
      );
      sets.push({
        product_id: Number(p.id), sku: p.sku, name: p.name, spec: p.spec, material: p.material,
        product_type: 'set', is_active: Number(p.is_active),
        buildable_qty: components.length
          ? Math.min(...components.map((c) => c.buildable_by_component)) : 0,
        set_cost_milli: setCost,
        components,
      });
    } else {
      const stockQty = Number(p.stock_qty);
      const avgCost = Number(p.avg_cost_milli);
      parts.push({
        product_id: Number(p.id), sku: p.sku, name: p.name, spec: p.spec, material: p.material,
        product_type: 'part', is_active: Number(p.is_active),
        stock_qty: stockQty, avg_cost_milli: avgCost,
        value_twd: costCentsFromMilli(stockQty, avgCost), // 逐商品彙總 half-up 至分
      });
    }
  }
  return {
    as_of: todayTaipei(),
    parts,
    sets,
    total_value_twd: parts.reduce((sum, r) => sum + r.value_twd, 0),
  };
}

/** F3 存貨評價 CSV；maskCosts（reader）時成本/金額欄留空。 */
export function inventoryValuationCsv(db, { maskCosts = false } = {}) {
  const valuation = inventoryValuation(db);
  const money = (cents) => (maskCosts ? '' : yuan(cents));
  // 單位成本（毫分）→ 元小數 4 位（CSV 數值不加千分位逗號）。
  const unitCost = (milli) => (maskCosts ? '' : fmtUnitCost(milli).replace(/,/g, ''));
  const lines = [
    '# 存貨評價表（金額單位：新台幣元；平均成本/組成本為單位成本，小數 4 位；set 組成本僅供參考，不計入存貨總額）',
    `# 評價日：${valuation.as_of}`,
    '[零件存貨]',
    csvLine(['SKU', '品名', '規格', '材質', '庫存量', '平均成本', '存貨金額']),
    ...valuation.parts.map((r) => csvLine([
      r.sku ?? '', r.name, r.spec ?? '', r.material ?? '', r.stock_qty,
      unitCost(r.avg_cost_milli), money(r.value_twd),
    ])),
    csvLine(['期末存貨合計', '', '', '', '', '', money(valuation.total_value_twd)]),
    '[set 套件（參考，不計入合計）]',
    csvLine(['SKU', '品名', '規格', '可組數', '組成本（參考）']),
    ...valuation.sets.map((r) => csvLine([
      r.sku ?? '', r.name, r.spec ?? '', r.buildable_qty, unitCost(r.set_cost_milli),
    ])),
  ];
  return lines.join('\r\n');
}

/**
 * F3 進銷存彙總：期間進/銷/退/調未稅金額與數量，總計＋逐商品。
 * 調整出庫成本未存快照，amount_out_twd 為 null（不以目前平均成本冒充）。
 */
export function inventoryFlowSummary(db, { from = '', to = '' } = {}) {
  const period = normalizePeriod(from, to);
  const headerTotals = (table, extraWhere = '', params = []) => {
    const row = db.prepare(`
      select count(*) as count, coalesce(sum(subtotal_twd), 0) as net_twd,
             coalesce(sum(tax_twd), 0) as tax_twd, coalesce(sum(total_twd), 0) as gross_twd
        from ${table} where date >= ? and date <= ? ${extraWhere}
    `).get(period.from, period.to, ...params);
    return {
      count: Number(row.count), net_twd: Number(row.net_twd),
      tax_twd: Number(row.tax_twd), gross_twd: Number(row.gross_twd),
    };
  };
  const itemQty = (itemTable, docTable, extraWhere = '', params = []) => {
    const rows = db.prepare(`
      select i.price_unit,
             coalesce(sum(cast(round(i.qty * 1000) as integer)), 0) as qty_milli,
             coalesce(sum(i.amount_twd), 0) as amount_twd
        from ${itemTable} i join ${docTable} d on d.id = i.${docTable === 'purchases' ? 'purchase_id' : docTable === 'sales' ? 'sale_id' : 'return_id'}
       where d.date >= ? and d.date <= ? ${extraWhere}
       group by i.price_unit
    `).all(period.from, period.to, ...params);
    const byUnit = { pcs: 0, set: 0 };
    let amount = 0;
    for (const row of rows) {
      byUnit[row.price_unit] = Number(row.qty_milli) / 1000;
      amount += Number(row.amount_twd);
    }
    return { qty_pcs: byUnit.pcs, qty_set: byUnit.set, items_amount_twd: amount };
  };
  const purchases = { ...headerTotals('purchases'), ...itemQty('purchase_items', 'purchases') };
  const sales = { ...headerTotals('sales'), ...itemQty('sale_items', 'sales') };
  const salesReturns = {
    ...headerTotals('returns', "and type = 'sales_return'"),
    ...itemQty('return_items', 'returns', "and d.type = 'sales_return'"),
  };
  const purchaseReturns = {
    ...headerTotals('returns', "and type = 'purchase_return'"),
    ...itemQty('return_items', 'returns', "and d.type = 'purchase_return'"),
  };
  const adjRows = db.prepare(`
    select qty_delta, unit_cost_milli from inventory_adjustments
     where date >= ? and date <= ? order by date, id
  `).all(period.from, period.to);
  const adjustments = {
    count: adjRows.length,
    qty_in: adjRows.filter((r) => Number(r.qty_delta) > 0)
      .reduce((sum, r) => sum + qtyToMilli(Number(r.qty_delta), '數量'), 0) / 1000,
    qty_out: adjRows.filter((r) => Number(r.qty_delta) < 0)
      .reduce((sum, r) => sum + qtyToMilli(Number(r.qty_delta), '數量'), 0) / 1000,
    qty_delta: adjRows.reduce((sum, r) => sum + qtyToMilli(Number(r.qty_delta), '數量'), 0) / 1000,
    amount_in_twd: adjRows.filter((r) => Number(r.qty_delta) > 0)
      .reduce((sum, r) => sum + costCentsFromMilli(Number(r.qty_delta), Number(r.unit_cost_milli ?? 0)), 0),
    amount_out_twd: null,
  };

  // 逐商品（明細金額加總應與單頭未稅合計勾稽）。
  const byProductMap = new Map();
  const ensure = (row) => {
    if (!byProductMap.has(row.product_id)) {
      byProductMap.set(row.product_id, {
        product_id: Number(row.product_id), sku: row.sku, name: row.name,
        spec: row.spec, product_type: row.product_type,
        purchase_qty: 0, purchase_amount_twd: 0,
        sales_qty: 0, sales_amount_twd: 0, sales_component_qty: 0,
        sales_return_qty: 0, sales_return_amount_twd: 0, sales_return_component_qty: 0,
        purchase_return_qty: 0, purchase_return_amount_twd: 0,
        adjustment_qty_delta: 0,
      });
    }
    return byProductMap.get(row.product_id);
  };
  const productItems = (itemTable, docTable, qtyKey, amountKey, extraWhere = '') => {
    const fk = docTable === 'purchases' ? 'purchase_id' : docTable === 'sales' ? 'sale_id' : 'return_id';
    const rows = db.prepare(`
      select p.id as product_id, p.sku, p.name, p.spec, p.product_type,
             coalesce(sum(cast(round(i.qty * 1000) as integer)), 0) as qty_milli,
             coalesce(sum(i.amount_twd), 0) as amount_twd
        from ${itemTable} i
        join ${docTable} d on d.id = i.${fk}
        join products p on p.id = i.product_id
       where d.date >= ? and d.date <= ? ${extraWhere}
       group by p.id
    `).all(period.from, period.to);
    for (const row of rows) {
      const entry = ensure(row);
      entry[qtyKey] += Number(row.qty_milli) / 1000;
      entry[amountKey] += Number(row.amount_twd);
    }
  };
  productItems('purchase_items', 'purchases', 'purchase_qty', 'purchase_amount_twd');
  productItems('sale_items', 'sales', 'sales_qty', 'sales_amount_twd');
  productItems('return_items', 'returns', 'sales_return_qty', 'sales_return_amount_twd', "and d.type = 'sales_return'");
  productItems('return_items', 'returns', 'purchase_return_qty', 'purchase_return_amount_twd', "and d.type = 'purchase_return'");
  // set 零件扣料/回補（Batch1 B組）：零件列銷貨量含 set 組成扣料、銷退量含
  // set 回補，逐商品量才能與庫存勾稽（進−銷＋銷退−進退±調整＝期末變化）。
  // 金額不分攤 set 售價至零件（避免與 set 列重複計），零件金額僅直接交易；
  // 扣料/回補量另列 sales_component_qty / sales_return_component_qty 揭露。
  const componentQty = (componentTable, itemTable, docTable, fk, qtyKey, componentKey, extraWhere = '') => {
    const rows = db.prepare(`
      select p.id as product_id, p.sku, p.name, p.spec, p.product_type,
             coalesce(sum(
               (cast(round(i.qty * 1000) as integer)
                * cast(round(c.qty_per_set * 1000) as integer)) / 1000
             ), 0) as qty_milli
        from ${componentTable} c
        join ${itemTable} i on i.id = c.${itemTable === 'sale_items' ? 'sale_item_id' : 'return_item_id'}
        join ${docTable} d on d.id = i.${fk}
        join products p on p.id = c.component_product_id
       where d.date >= ? and d.date <= ? ${extraWhere}
       group by p.id
    `).all(period.from, period.to);
    for (const row of rows) {
      const entry = ensure(row);
      entry[qtyKey] += Number(row.qty_milli) / 1000;
      entry[componentKey] += Number(row.qty_milli) / 1000;
    }
  };
  componentQty('sale_item_components', 'sale_items', 'sales', 'sale_id',
    'sales_qty', 'sales_component_qty');
  componentQty('return_item_components', 'return_items', 'returns', 'return_id',
    'sales_return_qty', 'sales_return_component_qty', "and d.type = 'sales_return'");

  const adjByProduct = db.prepare(`
    select p.id as product_id, p.sku, p.name, p.spec, p.product_type,
           coalesce(sum(cast(round(a.qty_delta * 1000) as integer)), 0) as qty_delta_milli
      from inventory_adjustments a join products p on p.id = a.product_id
     where a.date >= ? and a.date <= ? group by p.id
  `).all(period.from, period.to);
  for (const row of adjByProduct) {
    ensure(row).adjustment_qty_delta += Number(row.qty_delta_milli) / 1000;
  }

  return {
    period,
    purchases,
    sales,
    sales_returns: salesReturns,
    purchase_returns: purchaseReturns,
    adjustments,
    by_product: [...byProductMap.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-TW')),
  };
}

/** F3 進銷存彙總 CSV；maskPurchases（reader）時進貨/進貨退貨/調整入庫金額留空。 */
export function inventoryFlowCsv(db, { from = '', to = '', maskPurchases = false } = {}) {
  const flow = inventoryFlowSummary(db, { from, to });
  const purchaseMoney = (cents) => (maskPurchases ? '' : yuan(cents));
  const section = (label, s, masked) => csvLine([
    label, s.count, s.qty_pcs, s.qty_set,
    masked ? purchaseMoney(s.net_twd) : yuan(s.net_twd),
    masked ? purchaseMoney(s.tax_twd) : yuan(s.tax_twd),
    masked ? purchaseMoney(s.gross_twd) : yuan(s.gross_twd),
  ]);
  const lines = [
    '# 進銷存彙總（金額單位：新台幣元，未稅為主）',
    `# 期間：${flow.period.from} ～ ${flow.period.to}`,
    '[彙總]',
    csvLine(['類別', '單據數', '數量（pcs）', '數量（set 組）', '未稅金額', '稅額', '含稅金額']),
    section('進貨', flow.purchases, true),
    section('銷貨', flow.sales, false),
    section('銷貨退貨', flow.sales_returns, false),
    section('進貨退貨', flow.purchase_returns, true),
    csvLine([
      '庫存調整', flow.adjustments.count, flow.adjustments.qty_delta, '',
      purchaseMoney(flow.adjustments.amount_in_twd), '', '',
    ]),
    '# 調整未稅金額僅含入庫調整（qty>0 × 單位成本）；出庫調整成本未存快照，不列金額。',
    '# 零件銷貨量含 set 組成扣料、銷退量含 set 回補（另列兩欄揭露）；零件金額僅直接交易，不分攤 set 售價。',
    '[逐商品]',
    csvLine(['SKU', '品名', '規格', '類型', '進貨量', '進貨未稅', '銷貨量', '銷貨未稅',
      '銷退量', '銷退未稅', '進退量', '進退未稅', '調整量', '銷貨含set扣料量', '銷退含set回補量']),
    ...flow.by_product.map((r) => csvLine([
      r.sku ?? '', r.name, r.spec ?? '', r.product_type,
      r.purchase_qty, purchaseMoney(r.purchase_amount_twd),
      r.sales_qty, yuan(r.sales_amount_twd),
      r.sales_return_qty, yuan(r.sales_return_amount_twd),
      r.purchase_return_qty, purchaseMoney(r.purchase_return_amount_twd),
      r.adjustment_qty_delta,
      r.sales_component_qty ?? 0, r.sales_return_component_qty ?? 0,
    ])),
  ];
  return lines.join('\r\n');
}
