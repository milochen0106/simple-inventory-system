// Sprint 6 發票彙總匯出：供會計申報勾稽的 CSV（銷貨／進貨／退貨折讓三段）。
// 金額單位：新台幣元，小數 2 位（由整數分換算）。
import { AppError } from '../errors.mjs';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const INVOICE_STATUS_LABELS = { not_issued: '未開立', issued: '已開立', void: '已作廢' };

function csvField(value) {
  let s = value == null ? '' : String(value);
  // E4：CSV 公式注入防護（同 routes.mjs csvField）。
  if (typeof value === 'string' && /^\s*[=+\-@]/.test(s) && !/^\s*[-+]\d+(\.\d+)?\s*$/.test(s)) {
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
  if (!DATE_PATTERN.test(date)) {
    throw new AppError(`${label}「${value}」格式不正確，應為 YYYY-MM-DD。`, 'BAD_REQUEST', { [label]: value });
  }
  return date;
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ from?: string, to?: string, includePurchases?: boolean }} opts
 *   includePurchases=false（唯讀角色）時不輸出進貨段與進貨退貨列。
 * @returns {string} CSV 文字（不含 BOM，由路由層加）
 */
export function invoiceSummaryCsv(db, { from = '', to = '', includePurchases = true } = {}) {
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
      row.date, row.doc_no, row.party_name, row.tax_id ?? '',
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
        row.date, row.doc_no, row.party_name, row.tax_id ?? '',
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
      row.party_name ?? '', row.tax_id ?? '',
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
