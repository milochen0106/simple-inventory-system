// 出貨單/進貨單列印資料（Sprint 11 / F5）：A4 列印版式的資料來源。
// 安全邊界：以白名單逐欄組裝，成本欄位（cost/landed/分攤/關稅運費/原幣）
// 結構上不可能進入列印資料——不依賴事後遮蔽。金額整數分，顯示換算在前端。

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
  return {
    kind: 'sale',
    title: '出貨單',
    company: companySettings(db),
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
    note: header.note ?? '',
    signature_label: '客戶簽收',
  };
}

/** 進貨單列印資料：同版式；不含成本分攤（landed/關稅/運費/總成本/原幣備註皆排除）。 */
export function purchasePrintDocument(db, id) {
  const { header, items } = getPurchase(db, id);
  return {
    kind: 'purchase',
    title: '進貨單',
    company: companySettings(db),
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
    note: header.note ?? '',
    signature_label: '驗收簽名',
  };
}

export function printDocument(db, kind, id, opts = {}) {
  if (kind === 'sale') return salePrintDocument(db, id, opts);
  if (kind === 'purchase') return purchasePrintDocument(db, id);
  throw new AppError(`未知的列印單據類型「${kind}」。`, 'BAD_REQUEST', { kind });
}
