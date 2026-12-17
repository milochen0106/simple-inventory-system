// 出貨單/進貨單列印資料（Sprint 11 / F5）：A4 列印版式的資料來源。
// 安全邊界：以白名單逐欄組裝。出貨單不含任何成本欄位；進貨單為內部
// 單據（reader 403），L-3 補關稅/運費/總成本，仍不含 landed 分攤與原幣。
// 金額整數分，顯示換算在前端。

import { AppError } from '../errors.mjs';
import { getSale } from './sales.mjs';
import { getPurchase } from './purchases.mjs';

function companySettings(db) {
  const rows = Object.fromEntries(
    db.prepare('select key, value from settings').all().map((r) => [r.key, r.value]),
  );
  return {
    name: rows.company_name || '',
    tax_id: rows.company_tax_id || '',
    phone: rows.company_phone || '',
    address: rows.company_address || '',
  };
}

/** L-3：公司抬頭未設定提醒（前端預覽顯示，不印在單據上）。 */
function companyWarnings(company) {
  const warnings = [];
  if (!company.name) {
    warnings.push('公司名稱未設定，列印抬頭將顯示「（未設定公司名稱）」；請至設定頁填寫公司名稱。');
  }
  if (!company.tax_id) {
    warnings.push('公司統一編號未設定，列印抬頭將缺統編；請至設定頁填寫。');
  }
  return warnings;
}

function partyInfo(db, table, id) {
  const row = db.prepare(
    `select name, tax_id, phone, mobile, address, contact from ${table} where id = ?`,
  ).get(id);
  return {
    name: row?.name ?? '',
    tax_id: row?.tax_id ?? '',
    phone: row?.phone || row?.mobile || '',
    address: row?.address ?? '',
    contact: row?.contact ?? '',
  };
}

function printItem(item, { expandComponents = false } = {}) {
  const out = {
    sku: item.product_sku ?? '',
    name: item.product_name ?? '',
    spec: item.product_spec ?? '',
    qty: item.qty,
    unit: item.price_unit,
    unit_price_twd: item.unit_price_twd,
    amount_twd: item.amount_twd,
    note: item.note ?? '',
  };
  if (expandComponents && item.components?.length) {
    // set 組成展開：僅品名/規格/用量，不含零件成本快照。
    out.components = item.components.map((c) => ({
      sku: c.component_sku ?? '',
      name: c.component_name ?? '',
      spec: c.component_spec ?? '',
      qty_per_set: c.qty_per_set,
      total_qty: Math.round(Number(item.qty) * Number(c.qty_per_set) * 1000) / 1000,
      unit: 'pcs',
    }));
  }
  return out;
}

/** 出貨單（銷貨單）列印資料：公司抬頭、客戶、單號日期、明細、稅額合計、備註、簽收欄。 */
export function salePrintDocument(db, id, { expandComponents = false } = {}) {
  const { header, items } = getSale(db, id);
  const company = companySettings(db);
  return {
    kind: 'sale',
    title: '出貨單',
    company,
    warnings: companyWarnings(company),
    party_label: '客戶',
    party: partyInfo(db, 'customers', header.customer_id),
    doc_no: header.doc_no,
    date: header.date,
    due_date: header.due_date ?? null,
    invoice_no: header.invoice_no ?? null,
    items: items.map((item) => printItem(item, { expandComponents })),
    expand_components: Boolean(expandComponents),
    subtotal_twd: header.subtotal_twd,
    tax_rate: header.tax_rate,
    tax_twd: header.tax_twd,
    total_twd: header.total_twd,
    paid_amount_twd: Number(header.paid_amount_twd ?? 0),
    balance_twd: Number(header.total_twd) - Number(header.paid_amount_twd ?? 0),
    note: header.note ?? '',
    signature_label: '客戶簽收',
  };
}

/** 進貨單列印資料：同版式；L-3 含關稅/運費/總成本與已付/餘額，不含 landed 分攤/原幣。 */
export function purchasePrintDocument(db, id) {
  const { header, items } = getPurchase(db, id);
  const company = companySettings(db);
  return {
    kind: 'purchase',
    title: '進貨單',
    company,
    warnings: companyWarnings(company),
    party_label: '供應商',
    party: partyInfo(db, 'suppliers', header.supplier_id),
    doc_no: header.doc_no,
    date: header.date,
    due_date: header.due_date ?? null,
    invoice_no: header.supplier_invoice_no ?? null,
    items: items.map((item) => printItem(item)),
    expand_components: false,
    subtotal_twd: header.subtotal_twd,
    tax_rate: header.tax_rate,
    tax_twd: header.tax_twd,
    total_twd: header.total_twd,
    customs_duty_twd: Number(header.customs_duty_twd ?? 0),
    freight_twd: Number(header.freight_twd ?? 0),
    total_cost_twd: Number(header.total_cost_twd ?? header.total_twd),
    paid_amount_twd: Number(header.paid_amount_twd ?? 0),
    balance_twd: Number(header.total_twd) - Number(header.paid_amount_twd ?? 0),
    note: header.note ?? '',
    signature_label: '驗收簽名',
  };
}

export function printDocument(db, kind, id, opts = {}) {
  if (kind === 'sale') return salePrintDocument(db, id, opts);
  if (kind === 'purchase') return purchasePrintDocument(db, id);
  throw new AppError(`未知的列印單據類型「${kind}」。`, 'BAD_REQUEST', { kind });
}
