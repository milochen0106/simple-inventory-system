// D10：部分付款紀錄、已付金額快取同步與帳齡。
import { AppError } from '../errors.mjs';
import { nowIso, tx, writeAudit } from '../db.mjs';
import { getAuthUserId } from '../auth-context.mjs';
import { fmtMoney } from '../../shared/domain.mjs';
import { anomalyAuditNote, assertNotClosed } from './controls.mjs';

const TABLES = { purchase: 'purchases', sale: 'sales' };
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export function paymentStatus(total, paidAmount) {
  if (paidAmount <= 0) return 'unpaid';
  if (paidAmount >= total) return 'paid';
  return 'partial';
}

function docRow(db, docType, docId) {
  const table = TABLES[docType];
  if (!table) throw new AppError(`單據類型「${docType}」不正確。`, 'BAD_REQUEST', { doc_type: docType });
  const row = db.prepare(`select * from ${table} where id = ?`).get(docId);
  if (!row) throw new AppError(`找不到${docType === 'purchase' ? '進貨' : '銷貨'}單（id：${docId}）`, 'NOT_FOUND', { id: docId });
  return row;
}

function normalizePaidDate(value, docDate) {
  const date = value ?? docDate;
  const m = typeof date === 'string' ? DATE_PATTERN.exec(date) : null;
  if (!m) throw new AppError(`付款日期「${date}」格式不正確，應為 YYYY-MM-DD。`, 'BAD_REQUEST', { paid_date: date });
  const probe = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (probe.getUTCFullYear() !== Number(m[1]) || probe.getUTCMonth() !== Number(m[2]) - 1 || probe.getUTCDate() !== Number(m[3])) {
    throw new AppError(`付款日期「${date}」不存在。`, 'BAD_REQUEST', { paid_date: date });
  }
  if (date < docDate) {
    throw new AppError(`付款日期 ${date} 不可早於單據日期 ${docDate}。`, 'BAD_REQUEST', { paid_date: date, doc_date: docDate });
  }
  return date;
}

/** 依 payments 加總重算單頭 paid_amount_twd / paid / paid_at。 */
export function syncDocPayment(db, docType, docId) {
  const table = TABLES[docType];
  const doc = docRow(db, docType, docId);
  const row = db.prepare(
    'select coalesce(sum(amount_twd),0) as total, max(paid_date) as last_date from payments where doc_type = ? and doc_id = ?',
  ).get(docType, docId);
  const paidAmount = Number(row.total);
  const paid = paidAmount >= Number(doc.total_twd) && Number(doc.total_twd) >= 0 && paidAmount > 0 ? 1
    : (Number(doc.total_twd) === 0 && paidAmount === 0 ? Number(doc.paid) : 0);
  // 總額 0 的單據：維持既有 paid 旗標語意（無金額可付）。
  const paidAt = paid ? (row.last_date ? `${row.last_date}T00:00:00.000Z` : doc.paid_at ?? nowIso()) : null;
  db.prepare(`update ${table} set paid_amount_twd = ?, paid = ?, paid_at = ?, updated_at = ? where id = ?`)
    .run(paidAmount, paid, paidAt, nowIso(), docId);
  return { paid_amount_twd: paidAmount, balance_twd: Number(doc.total_twd) - paidAmount, payment_status: paymentStatus(Number(doc.total_twd), paidAmount) };
}

export function listPayments(db, docType, docId) {
  docRow(db, docType, docId);
  return db.prepare('select * from payments where doc_type = ? and doc_id = ? order by paid_date, id').all(docType, docId);
}

export function addPayment(db, docType, docId, data = {}) {
  return tx(db, () => {
    const doc = docRow(db, docType, docId);
    const amount = data.amount_twd;
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new AppError('付款金額必須是大於 0 的整數（分）。', 'BAD_REQUEST', { amount_twd: amount });
    }
    const balance = Number(doc.total_twd) - Number(doc.paid_amount_twd ?? 0);
    if (amount > balance) {
      throw new AppError(`付款金額 NT$${fmtMoney(amount)} 超過未付餘額 NT$${fmtMoney(balance)}。`, 'BAD_REQUEST', { amount_twd: amount, balance_twd: balance });
    }
    const paidDate = normalizePaidDate(data.paid_date, doc.date);
    assertNotClosed(db, paidDate, docType === 'purchase' ? '付款' : '收款');
    const result = db.prepare(
      `insert into payments (doc_type, doc_id, amount_twd, paid_date, method, note, created_at, created_by)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(docType, docId, amount, paidDate,
      data.method ? String(data.method) : null,
      data.note ? String(data.note) : null,
      nowIso(), data.created_by ?? getAuthUserId() ?? null);
    const id = Number(result.lastInsertRowid);
    const summary = syncDocPayment(db, docType, docId);
    const payment = db.prepare('select * from payments where id = ?').get(id);
    writeAudit(db, { action: 'create', table: 'payments', recordId: id, after: payment, note: anomalyAuditNote(data) });
    return { ...payment, ...summary };
  });
}

export function deletePayment(db, paymentId) {
  return tx(db, () => {
    const payment = db.prepare('select * from payments where id = ?').get(paymentId);
    if (!payment) throw new AppError(`找不到付款紀錄（id：${paymentId}）`, 'NOT_FOUND', { id: paymentId });
    assertNotClosed(db, payment.paid_date, payment.doc_type === 'purchase' ? '付款' : '收款');
    db.prepare('delete from payments where id = ?').run(paymentId);
    const summary = syncDocPayment(db, payment.doc_type, payment.doc_id);
    writeAudit(db, { action: 'delete', table: 'payments', recordId: paymentId, before: payment, after: null });
    return summary;
  });
}

export function hasPayments(db, docType, docId) {
  return Number(db.prepare('select count(*) as c from payments where doc_type = ? and doc_id = ?').get(docType, docId).c) > 0;
}

export function assertNoPayments(db, docType, docId) {
  if (hasPayments(db, docType, docId)) {
    throw new AppError('此單據已有付款紀錄，請先由管理者刪除付款紀錄後再刪除單據。', 'CONFLICT', { doc_type: docType, doc_id: docId });
  }
}

export function assertTotalCoversPaid(db, docType, docId, newTotal) {
  const doc = docRow(db, docType, docId);
  const paidAmount = Number(doc.paid_amount_twd ?? 0);
  if (newTotal < paidAmount) {
    throw new AppError(
      `修改後含稅總額 NT$${fmtMoney(newTotal)} 低於已付金額 NT$${fmtMoney(paidAmount)}，請先刪除付款紀錄。`,
      'CONFLICT', { total_twd: newTotal, paid_amount_twd: paidAmount },
    );
  }
}

/** 帳齡：依單據日期距 today 天數分桶，未付餘額加總。 */
export function aging(db, type, today) {
  if (!['customer', 'supplier'].includes(type)) {
    throw new AppError(`帳齡類型「${type}」不正確，應為 customer 或 supplier。`, 'BAD_REQUEST', { type });
  }
  const ref = today && DATE_PATTERN.test(today) ? today : new Date().toISOString().slice(0, 10);
  const isCustomer = type === 'customer';
  const rows = db.prepare(`
    select d.${isCustomer ? 'customer_id' : 'supplier_id'} as party_id, p.name as party_name,
           d.date, (d.total_twd - d.paid_amount_twd) as balance
      from ${isCustomer ? 'sales' : 'purchases'} d
      join ${isCustomer ? 'customers' : 'suppliers'} p on p.id = d.${isCustomer ? 'customer_id' : 'supplier_id'}
     where d.total_twd - d.paid_amount_twd > 0
     order by p.name, d.date`).all();
  const byParty = new Map();
  const refMs = Date.parse(`${ref}T00:00:00Z`);
  for (const row of rows) {
    const days = Math.floor((refMs - Date.parse(`${row.date}T00:00:00Z`)) / 86400000);
    const bucket = days <= 30 ? 'd0_30' : days <= 60 ? 'd31_60' : days <= 90 ? 'd61_90' : 'd91_plus';
    if (!byParty.has(row.party_id)) {
      byParty.set(row.party_id, { party_id: row.party_id, party_name: row.party_name, d0_30: 0, d31_60: 0, d61_90: 0, d91_plus: 0, total: 0 });
    }
    const entry = byParty.get(row.party_id);
    entry[bucket] += Number(row.balance);
    entry.total += Number(row.balance);
  }
  const parties = [...byParty.values()];
  const totals = { d0_30: 0, d31_60: 0, d61_90: 0, d91_plus: 0, total: 0 };
  for (const p of parties) for (const k of Object.keys(totals)) totals[k] += p[k];
  // D9-6：待處理退貨（沖抵超出餘額或待處理結算）另列提示，不併入帳齡桶。
  const pendingReturns = db.prepare(`
    select r.party_id, p.name as party_name, coalesce(sum(r.pending_amount_twd), 0) as amount
      from returns r
      join ${isCustomer ? 'customers' : 'suppliers'} p on p.id = r.party_id
     where r.type = ? and r.pending_amount_twd > 0
     group by r.party_id, p.name
     order by p.name
  `).all(isCustomer ? 'sales_return' : 'purchase_return')
    .map((row) => ({ party_id: row.party_id, party_name: row.party_name, amount: Number(row.amount) }));
  totals.pending_returns = pendingReturns.reduce((sum, row) => sum + row.amount, 0);
  return { type, today: ref, parties, totals, pending_returns: pendingReturns };
}
