// Sprint 6 發票登錄勾稽：號碼格式（2 碼英文＋8 碼數字）、唯一性、狀態正規化。
// 發票由會計開立，ERP 只登錄號碼與狀態供勾稽，不串接電子發票。
import { AppError } from '../errors.mjs';
import { assertDateInRange } from './payment-terms.mjs';

const INVOICE_NO_PATTERN = /^[A-Z]{2}\d{8}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const INVOICE_STATUSES = ['not_issued', 'issued', 'void'];

/** 空白回 null；小寫自動轉大寫；格式不符丟 400。 */
export function normalizeInvoiceNo(value, label = '發票號碼') {
  if (value == null || String(value).trim() === '') return null;
  const no = String(value).trim().toUpperCase();
  if (!INVOICE_NO_PATTERN.test(no)) {
    throw new AppError(
      `${label}「${value}」格式不正確，應為 2 碼英文加 8 碼數字（例：AB12345678）。`,
      'BAD_REQUEST',
      { invoice_no: value },
    );
  }
  return no;
}

export function normalizeInvoiceDate(value, label = '發票日期') {
  if (value == null || String(value).trim() === '') return null;
  const date = String(value).trim();
  const m = DATE_PATTERN.exec(date);
  if (m) assertDateInRange(date, label);
  const probe = m
    ? new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))))
    : null;
  if (!m || probe.getUTCFullYear() !== Number(date.slice(0, 4))
    || probe.getUTCMonth() !== Number(date.slice(5, 7)) - 1
    || probe.getUTCDate() !== Number(date.slice(8, 10))) {
    throw new AppError(`${label}「${value}」格式不正確，應為 YYYY-MM-DD。`, 'BAD_REQUEST', { invoice_date: value });
  }
  return assertDateInRange(date, label);
}

/**
 * 銷貨發票三欄正規化：
 * - status 未提供：有號碼 → issued，無號碼 → not_issued。
 * - issued / void 必須有號碼（作廢保留號碼，不可再用於其他單據）。
 * - not_issued 清空號碼與日期。
 */
export function normalizeSaleInvoice({ invoice_no, invoice_date, invoice_status } = {}) {
  const no = normalizeInvoiceNo(invoice_no);
  const date = normalizeInvoiceDate(invoice_date);
  let status = invoice_status;
  if (status == null || status === '') status = no ? 'issued' : 'not_issued';
  if (!INVOICE_STATUSES.includes(status)) {
    throw new AppError(
      `發票狀態「${invoice_status}」不正確，必須是 not_issued（未開立）、issued（已開立）或 void（已作廢）。`,
      'BAD_REQUEST',
      { invoice_status },
    );
  }
  // L-2：只填日期不填號碼不得靜默丟棄，明確拒絕。
  if (date && !no) {
    throw new AppError(
      '已填寫發票日期但未填發票號碼：請補填發票號碼，或清空發票日期後再儲存。',
      'BAD_REQUEST',
      { invoice_date: date },
    );
  }
  if (status === 'not_issued') {
    return { invoice_no: null, invoice_date: null, invoice_status: status };
  }
  if (!no) {
    throw new AppError(
      `發票狀態為${status === 'void' ? '已作廢' : '已開立'}時必須填寫發票號碼。`,
      'BAD_REQUEST',
      { invoice_status: status },
    );
  }
  return { invoice_no: no, invoice_date: date, invoice_status: status };
}

/** 進貨供應商發票兩欄正規化。 */
export function normalizePurchaseInvoice({ supplier_invoice_no, supplier_invoice_date } = {}) {
  const no = normalizeInvoiceNo(supplier_invoice_no, '供應商發票號碼');
  const date = normalizeInvoiceDate(supplier_invoice_date, '供應商發票日期');
  if (date && !no) {
    throw new AppError(
      '已填寫供應商發票日期但未填供應商發票號碼：請補填號碼，或清空日期後再儲存。',
      'BAD_REQUEST',
      { supplier_invoice_date: date },
    );
  }
  return { supplier_invoice_no: no, supplier_invoice_date: date };
}

/**
 * 發票號碼唯一性（銷貨與進貨分開檢核）：重複丟 409 並列既有單號。
 * table/column 只由呼叫端常數傳入，不接受使用者輸入。
 */
export function assertInvoiceNoUnique(db, table, column, invoiceNo, excludeId = null) {
  if (!invoiceNo) return;
  const row = db.prepare(
    `select id, doc_no from ${table} where ${column} = ? and (? is null or id != ?) limit 1`,
  ).get(invoiceNo, excludeId, excludeId);
  if (row) {
    throw new AppError(
      `發票號碼 ${invoiceNo} 已登錄於單據 ${row.doc_no}，不可重複登錄。`,
      'CONFLICT',
      { invoice_no: invoiceNo, existing_doc_no: row.doc_no, existing_id: row.id },
    );
  }
}
