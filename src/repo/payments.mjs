// D10：部分付款紀錄、已付金額快取同步與帳齡。
import { AppError } from '../errors.mjs';
import { nowIso, tx, writeAudit } from '../db.mjs';
import { getAuthUserId } from '../auth-context.mjs';
import { fmtMoney } from '../../shared/domain.mjs';
import { anomalyAuditNote, assertNotClosed } from './controls.mjs';
import { assertTextLength, MAX_CODE_LENGTH, MAX_NOTE_LENGTH } from './text-limits.mjs';
import { assertMoneyBound } from './guards.mjs';
import {
  assertDateInRange, normalizePaymentMethod, paymentMethodLabel, todayTaipei, validDateStr,
} from './payment-terms.mjs';
import { nextUpdatedAt } from './version.mjs';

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
  if (m) assertDateInRange(date, '付款日期');
  if (!m) throw new AppError(`付款日期「${date}」格式不正確，應為 YYYY-MM-DD。`, 'BAD_REQUEST', { paid_date: date });
  const probe = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (probe.getUTCFullYear() !== Number(m[1]) || probe.getUTCMonth() !== Number(m[2]) - 1 || probe.getUTCDate() !== Number(m[3])) {
    throw new AppError(`付款日期「${date}」不存在。`, 'BAD_REQUEST', { paid_date: date });
  }
  assertDateInRange(date, '付款日期');
  if (date < docDate) {
    throw new AppError(`付款日期 ${date} 不可早於單據日期 ${docDate}。`, 'BAD_REQUEST', { paid_date: date, doc_date: docDate });
  }
  return date;
}

/** 依 payments 加總重算單頭 paid_amount_twd / paid / paid_at。 */
export function syncDocPayment(db, docType, docId) {
  const table = TABLES[docType];
  const doc = docRow(db, docType, docId);
  // N-1：跳票付款失效，不計入已收（應收回沖）；未兌現支票仍結清單據
  // 應收帳款，改列應收票據曝險（見 aging/dashboard 分列），不重開餘額
  // 以免同一筆款被重複收取。
  const row = db.prepare(
    `select coalesce(sum(amount_twd),0) as total, max(paid_date) as last_date,
            coalesce(sum(case when method = 'check' and check_cleared = 0
                              then amount_twd else 0 end),0) as notes_total
       from payments
      where doc_type = ? and doc_id = ? and check_bounced = 0`,
  ).get(docType, docId);
  const paidAmount = Number(row.total);
  const paid = paidAmount >= Number(doc.total_twd) && Number(doc.total_twd) >= 0 && paidAmount > 0 ? 1
    : (Number(doc.total_twd) === 0 && paidAmount === 0 ? Number(doc.paid) : 0);
  // 總額 0 的單據：維持既有 paid 旗標語意（無金額可付）。
  const paidAt = paid ? (row.last_date ? `${row.last_date}T00:00:00.000Z` : doc.paid_at ?? nowIso()) : null;
  db.prepare(`update ${table} set paid_amount_twd = ?, paid = ?, paid_at = ?, updated_at = ? where id = ?`)
    .run(paidAmount, paid, paidAt, nextUpdatedAt(doc.updated_at), docId);
  return {
    paid_amount_twd: paidAmount,
    balance_twd: Number(doc.total_twd) - paidAmount,
    notes_twd: Number(row.notes_total ?? 0),
    exposure_twd: Number(doc.total_twd) - paidAmount + Number(row.notes_total ?? 0),
    payment_status: paymentStatus(Number(doc.total_twd), paidAmount),
  };
}

export function checkStatus(row, today = todayTaipei()) {
  if (row.method !== 'check') return null;
  if (Number(row.check_bounced ?? 0) === 1) return 'bounced';
  if (Number(row.check_cleared ?? 0) === 1) return 'cleared';
  if (row.check_due_date && row.check_due_date < today) return 'overdue_uncleared';
  return 'uncleared';
}

export function listPayments(db, docType, docId) {
  docRow(db, docType, docId);
  return db.prepare('select * from payments where doc_type = ? and doc_id = ? order by paid_date, id')
    .all(docType, docId)
    .map((row) => ({
      ...row, method_label: paymentMethodLabel(row.method), check_status: checkStatus(row),
    }));
}

/**
 * 未兌現票據彙總（N-1）：method=check、未兌現、未跳票。
 * docType 'sale'=應收票據、'purchase'=應付票據；可依對象分組或限定單一對象。
 * 舊資料缺到期日者仍計入票據曝險（overdue 僅到期日 < today 者）。
 */
export function notesSummary(db, docType, { today = todayTaipei(), partyId = null } = {}) {
  const isSale = docType === 'sale';
  const rows = db.prepare(`
    select d.${isSale ? 'customer_id' : 'supplier_id'} as party_id,
           coalesce(sum(p.amount_twd), 0) as notes_twd,
           coalesce(sum(case when p.check_due_date is not null and p.check_due_date < ?
                             then p.amount_twd else 0 end), 0) as notes_overdue_twd,
           count(*) as notes_count,
           coalesce(sum(case when p.check_due_date is not null and p.check_due_date < ?
                             then 1 else 0 end), 0) as notes_overdue_count
      from payments p
      join ${isSale ? 'sales' : 'purchases'} d on d.id = p.doc_id
     where p.doc_type = ? and p.method = 'check'
       and p.check_cleared = 0 and p.check_bounced = 0
       ${partyId == null ? '' : `and d.${isSale ? 'customer_id' : 'supplier_id'} = ?`}
     group by party_id`).all(today, today, docType, ...(partyId == null ? [] : [partyId]));
  const byParty = new Map(rows.map((row) => [row.party_id, {
    party_id: row.party_id,
    notes_twd: Number(row.notes_twd),
    notes_overdue_twd: Number(row.notes_overdue_twd),
    notes_count: Number(row.notes_count),
    notes_overdue_count: Number(row.notes_overdue_count),
  }]));
  const totals = [...byParty.values()].reduce((acc, row) => ({
    notes_twd: acc.notes_twd + row.notes_twd,
    notes_overdue_twd: acc.notes_overdue_twd + row.notes_overdue_twd,
    notes_count: acc.notes_count + row.notes_count,
    notes_overdue_count: acc.notes_overdue_count + row.notes_overdue_count,
  }), { notes_twd: 0, notes_overdue_twd: 0, notes_count: 0, notes_overdue_count: 0 });
  return { by_party: byParty, ...totals };
}

/** 低4：已收/已付以 payments 加總為準（跳票失效不計），不信任單頭快取。 */
export function paidAmountSum(db, docType, docId) {
  const row = db.prepare(
    `select coalesce(sum(amount_twd), 0) as total from payments
      where doc_type = ? and doc_id = ? and check_bounced = 0`,
  ).get(docType, docId);
  return Number(row.total);
}

/**
 * 建立收付款。statement_id（對帳單結清來源）僅供系統內部路徑以第三參數
 * opts 傳入，刻意不讀 data.statement_id，避免 API 呼叫端偽造來源標記
 * 使手動付款在對帳單作廢時被誤刪（或反之逃避刪除守衛）。
 */
export function addPayment(db, docType, docId, data = {}, { statement_id = null } = {}) {
  return tx(db, () => {
    const doc = docRow(db, docType, docId);
    const amount = data.amount_twd;
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new AppError('付款金額必須是大於 0 的整數（分）。', 'BAD_REQUEST', { amount_twd: amount });
    }
    assertMoneyBound(amount, '付款金額', { field: 'amount_twd' });
    // 低4：餘額以 payments 加總判斷，快取漂移不致超付/誤擋。
    const balance = Number(doc.total_twd) - paidAmountSum(db, docType, docId);
    if (amount > balance) {
      throw new AppError(`付款金額 NT$${fmtMoney(amount)} 超過未付餘額 NT$${fmtMoney(balance)}。`, 'BAD_REQUEST', { amount_twd: amount, balance_twd: balance });
    }
    const paidDate = normalizePaidDate(data.paid_date, doc.date);
    assertNotClosed(db, paidDate, docType === 'purchase' ? '付款' : '收款');
    assertTextLength(data.note, '備註', MAX_NOTE_LENGTH);
    assertTextLength(data.check_no, '支票號碼', MAX_CODE_LENGTH);
    const methodInfo = normalizePaymentMethod(data);
    // N-7：支票必填票號與到期日，且到期日不得早於收票日（paid_date），
    // 否則未兌現票據無法追蹤到期與跳票。
    if (methodInfo.method === 'check') {
      if (!methodInfo.check_no) {
        throw new AppError('付款方式為支票時，票號必填。', 'BAD_REQUEST', { check_no: data.check_no ?? null });
      }
      if (!methodInfo.check_due_date) {
        throw new AppError('付款方式為支票時，支票到期日必填。', 'BAD_REQUEST', { check_due_date: data.check_due_date ?? null });
      }
      if (methodInfo.check_due_date < paidDate) {
        throw new AppError(
          `支票到期日 ${methodInfo.check_due_date} 不得早於收票日 ${paidDate}。`,
          'BAD_REQUEST', { check_due_date: methodInfo.check_due_date, paid_date: paidDate },
        );
      }
    }
    const noteParts = [
      methodInfo.original_method ? `方式（原始）：${methodInfo.original_method}` : null,
      data.note ? String(data.note) : null,
    ].filter(Boolean);
    if (statement_id != null
      && !db.prepare('select id from statements where id = ?').get(statement_id)) {
      throw new AppError(`找不到來源對帳單（id：${statement_id}）`, 'NOT_FOUND', { statement_id });
    }
    const result = db.prepare(
      `insert into payments (doc_type, doc_id, amount_twd, paid_date, method,
              check_no, check_due_date, check_cleared, note, statement_id, created_at, created_by)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(docType, docId, amount, paidDate,
      methodInfo.method, methodInfo.check_no, methodInfo.check_due_date,
      methodInfo.check_cleared,
      noteParts.length ? noteParts.join('；') : null,
      statement_id ?? null,
      nowIso(), data.created_by ?? getAuthUserId() ?? null);
    const id = Number(result.lastInsertRowid);
    const summary = syncDocPayment(db, docType, docId);
    const payment = db.prepare('select * from payments where id = ?').get(id);
    writeAudit(db, { action: 'create', table: 'payments', recordId: id, after: payment, note: anomalyAuditNote(data) });
    return { ...payment, ...summary };
  });
}

/**
 * 刪除收付款。系統建立的連結付款不可單獨刪除，否則與來源單據脫鉤：
 * - 退貨沖抵付款（returns.offset_payment_id 指向）：請改刪退貨單連帶移除。
 * - 對帳單結清付款（payments.statement_id 非空）：請改作廢對帳單連帶撤銷。
 * 內部連帶刪除路徑（刪退貨單）以 opts.allowLinked 明確放行。
 */
export function deletePayment(db, paymentId, { allowLinked = false } = {}) {
  return tx(db, () => {
    const payment = db.prepare('select * from payments where id = ?').get(paymentId);
    if (!payment) throw new AppError(`找不到付款紀錄（id：${paymentId}）`, 'NOT_FOUND', { id: paymentId });
    if (Number(payment.check_bounced ?? 0) === 1) {
      throw new AppError(
        `此筆為跳票紀錄（支票 ${payment.check_no ?? ''}），付款已失效回沖，紀錄須留痕不可刪除；如為誤標，請管理者先取消跳票標記。`,
        'CONFLICT', { id: paymentId, check_no: payment.check_no },
      );
    }
    if (!allowLinked) {
      const offsetReturn = db.prepare(
        'select doc_no from returns where offset_payment_id = ? order by id limit 1',
      ).get(paymentId);
      if (offsetReturn) {
        throw new AppError(
          `此筆為退貨沖抵付款（退貨單 ${offsetReturn.doc_no}），不可單獨刪除；如需撤銷請由管理者刪除該退貨單，沖抵將連帶移除。`,
          'CONFLICT',
          { id: paymentId, return_doc_no: offsetReturn.doc_no },
        );
      }
      if (payment.statement_id != null) {
        const stmt = db.prepare('select doc_no from statements where id = ?').get(payment.statement_id);
        throw new AppError(
          `此筆為對帳單結清付款（對帳單 ${stmt?.doc_no ?? payment.statement_id}），不可單獨刪除；如需撤銷請作廢該對帳單，結清付款將連帶移除。`,
          'CONFLICT',
          { id: paymentId, statement_id: payment.statement_id, statement_doc_no: stmt?.doc_no ?? null },
        );
      }
    }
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
  docRow(db, docType, docId);
  const paidAmount = paidAmountSum(db, docType, docId); // 低4：加總為準
  if (newTotal < paidAmount) {
    throw new AppError(
      `修改後含稅總額 NT$${fmtMoney(newTotal)} 低於已付金額 NT$${fmtMoney(paidAmount)}，請先刪除付款紀錄。`,
      'CONFLICT', { total_twd: newTotal, paid_amount_twd: paidAmount },
    );
  }
}

/**
 * 帳齡（M2）：預設以到期日分桶（未到期／逾期 1–30／31–60／61–90／90+），
 * basis='doc' 保留單據日檢視（0–30／31–60／61–90／91+，舊欄位相容）。
 * 兩種基準合計（total）必須一致——同一批未付餘額，僅分桶不同。
 * due_date 為空的舊單（理論上遷移已回填）以單據日代替並計入 estimated_count。
 */
export function aging(db, type, today, { basis = 'due' } = {}) {
  if (!['customer', 'supplier'].includes(type)) {
    throw new AppError(`帳齡類型「${type}」不正確，應為 customer 或 supplier。`, 'BAD_REQUEST', { type });
  }
  if (!['due', 'doc'].includes(basis)) {
    throw new AppError(`帳齡基準「${basis}」不正確，應為 due（到期日）或 doc（單據日）。`, 'BAD_REQUEST', { basis });
  }
  const ref = validDateStr(today) ?? todayTaipei();
  const isCustomer = type === 'customer';
  const rows = db.prepare(`
    select d.${isCustomer ? 'customer_id' : 'supplier_id'} as party_id, p.name as party_name,
           d.date, d.due_date, d.due_date_estimated,
           (d.total_twd - d.paid_amount_twd) as balance
      from ${isCustomer ? 'sales' : 'purchases'} d
      join ${isCustomer ? 'customers' : 'suppliers'} p on p.id = d.${isCustomer ? 'customer_id' : 'supplier_id'}
     where d.total_twd - d.paid_amount_twd > 0
     order by p.name, d.date`).all();
  const emptyBuckets = () => (basis === 'due'
    ? { not_due: 0, overdue_1_30: 0, overdue_31_60: 0, overdue_61_90: 0, overdue_90_plus: 0 }
    : { d0_30: 0, d31_60: 0, d61_90: 0, d91_plus: 0 });
  const byParty = new Map();
  const refMs = Date.parse(`${ref}T00:00:00Z`);
  let estimatedCount = 0;
  for (const row of rows) {
    if (Number(row.due_date_estimated) === 1) estimatedCount += 1;
    const baseDate = basis === 'due' ? (row.due_date ?? row.date) : row.date;
    const days = Math.floor((refMs - Date.parse(`${baseDate}T00:00:00Z`)) / 86400000);
    let bucket;
    if (basis === 'due') {
      bucket = days <= 0 ? 'not_due'
        : days <= 30 ? 'overdue_1_30'
          : days <= 60 ? 'overdue_31_60'
            : days <= 90 ? 'overdue_61_90' : 'overdue_90_plus';
    } else {
      bucket = days <= 30 ? 'd0_30' : days <= 60 ? 'd31_60' : days <= 90 ? 'd61_90' : 'd91_plus';
    }
    if (!byParty.has(row.party_id)) {
      byParty.set(row.party_id, {
        party_id: row.party_id, party_name: row.party_name, ...emptyBuckets(), total: 0,
      });
    }
    const entry = byParty.get(row.party_id);
    entry[bucket] += Number(row.balance);
    entry.total += Number(row.balance);
  }
  // N-1 分列：帳齡桶與 total 為應收/應付帳款（單據未付餘額）；未兌現票據
  // 另列 notes_twd（逾期未兌現 notes_overdue_twd），總曝險 exposure_twd
  // = total + notes_twd。僅持有票據、帳款已結清的對象也須出現。
  const notes = notesSummary(db, isCustomer ? 'sale' : 'purchase', { today: ref });
  for (const [partyId, note] of notes.by_party) {
    if (!byParty.has(partyId)) {
      const party = db.prepare(
        `select name from ${isCustomer ? 'customers' : 'suppliers'} where id = ?`,
      ).get(partyId);
      byParty.set(partyId, {
        party_id: partyId, party_name: party?.name ?? `#${partyId}`, ...emptyBuckets(), total: 0,
      });
    }
  }
  const parties = [...byParty.values()].map((entry) => {
    const note = notes.by_party.get(entry.party_id);
    const notesTwd = note?.notes_twd ?? 0;
    return {
      ...entry,
      notes_twd: notesTwd,
      notes_overdue_twd: note?.notes_overdue_twd ?? 0,
      notes_count: note?.notes_count ?? 0,
      exposure_twd: entry.total + notesTwd,
    };
  }).sort((a, b) => String(a.party_name).localeCompare(String(b.party_name), 'zh-Hant'));
  const totals = { ...emptyBuckets(), total: 0 };
  for (const p of parties) for (const k of Object.keys(totals)) totals[k] += p[k];
  totals.notes_twd = notes.notes_twd;
  totals.notes_overdue_twd = notes.notes_overdue_twd;
  totals.notes_count = notes.notes_count;
  totals.exposure_twd = totals.total + notes.notes_twd;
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
  return {
    type, today: ref, basis, parties, totals,
    pending_returns: pendingReturns, estimated_due_count: estimatedCount,
  };
}

/**
 * 未兌現支票（M2/N-1）：method=check、未標記兌現、未跳票。
 * 預設列票到期日 >= today 者（舊資料無到期日者一併列出並標示，
 * 以免曝險漏計）；includeOverdue=true 時一併列出已到期未兌現者
 * （overdue 標示，overdue_twd 合計）。
 */
export function unclearedChecks(db, { today = todayTaipei(), includeOverdue = false } = {}) {
  const ref = validDateStr(today) ?? todayTaipei();
  const rows = db.prepare(`
    select p.id, p.doc_type, p.doc_id, p.amount_twd, p.paid_date, p.method,
           p.check_no, p.check_due_date, p.check_cleared, p.check_bounced, p.note,
           case when p.doc_type = 'sale' then s.doc_no else pu.doc_no end as doc_no,
           case when p.doc_type = 'sale' then c.name else su.name end as party_name
      from payments p
      left join sales s on p.doc_type = 'sale' and s.id = p.doc_id
      left join customers c on c.id = s.customer_id
      left join purchases pu on p.doc_type = 'purchase' and pu.id = p.doc_id
      left join suppliers su on su.id = pu.supplier_id
     where p.method = 'check' and p.check_cleared = 0 and p.check_bounced = 0
       ${includeOverdue ? '' : 'and (p.check_due_date is null or p.check_due_date >= ?)'}
     order by coalesce(p.check_due_date, '9999-12-31'), p.id`).all(...(includeOverdue ? [] : [ref]));
  const entries = rows.map((row) => ({
    ...row,
    amount_twd: Number(row.amount_twd),
    kind: row.doc_type === 'sale' ? 'receipt' : 'payment',
    overdue: Boolean(row.check_due_date && row.check_due_date < ref),
    check_status: checkStatus(row, ref),
  }));
  return {
    today: ref,
    entries,
    count: entries.length,
    total_twd: entries.reduce((sum, row) => sum + row.amount_twd, 0),
    receipts_twd: entries.filter((r) => r.kind === 'receipt')
      .reduce((sum, row) => sum + row.amount_twd, 0),
    payments_twd: entries.filter((r) => r.kind === 'payment')
      .reduce((sum, row) => sum + row.amount_twd, 0),
    overdue_twd: entries.filter((r) => r.overdue)
      .reduce((sum, row) => sum + row.amount_twd, 0),
    overdue_count: entries.filter((r) => r.overdue).length,
  };
}

/** 標記支票兌現／取消標記（稽核留痕）。 */
export function setCheckCleared(db, paymentId, cleared) {
  return tx(db, () => {
    const payment = db.prepare('select * from payments where id = ?').get(paymentId);
    if (!payment) throw new AppError(`找不到付款紀錄（id：${paymentId}）`, 'NOT_FOUND', { id: paymentId });
    if (payment.method !== 'check') {
      throw new AppError('此收付款紀錄不是支票，無兌現狀態可標記。', 'BAD_REQUEST', { id: paymentId, method: payment.method });
    }
    if (Number(payment.check_bounced ?? 0) === 1) {
      throw new AppError(
        `支票 ${payment.check_no ?? ''} 已跳票（付款失效），不可標記兌現；如誤標請管理者先取消跳票標記。`,
        'CONFLICT', { id: paymentId, check_no: payment.check_no },
      );
    }
    // 低5：cleared 僅接受 1/true/0/false，傳錯值回 400，不靜默取消兌現。
    if (![1, true, 0, false].includes(cleared)) {
      throw new AppError(
        '「cleared」必須是 1/true（已兌現）或 0/false（取消標記）。',
        'BAD_REQUEST', { cleared: cleared ?? null },
      );
    }
    assertNotClosed(db, payment.paid_date, '支票兌現標記（收付款）');
    const value = cleared === 1 || cleared === true ? 1 : 0;
    db.prepare('update payments set check_cleared = ? where id = ?').run(value, paymentId);
    const after = db.prepare('select * from payments where id = ?').get(paymentId);
    writeAudit(db, {
      action: 'update', table: 'payments', recordId: paymentId,
      before: payment, after,
      note: `支票 ${payment.check_no} ${value ? '標記已兌現' : '取消兌現標記'}`,
    });
    return { ...after, method_label: paymentMethodLabel(after.method) };
  });
}

/**
 * 標記支票跳票／退票或取消標記（N-1，管理者操作由路由把關）。
 * 跳票：付款失效——syncDocPayment 不再計入已收，單據餘額（應收/應付
 * 帳款）回沖，可再收/付款；原紀錄保留標示跳票日期與原因，稽核留痕，
 * 不可刪除。已兌現者不可直接跳票（先取消兌現標記確認銀行狀態）。
 * 取消跳票：恢復付款效力；若期間已再收款，恢復會使已收超過單據總額，
 * 擋下避免超付。跳票日期預設今天，受關帳保護（以跳票日為準，
 * 收票日在關帳期間者仍可於關帳日後登錄跳票回沖）。
 */
export function setCheckBounced(db, paymentId, { bounced = true, note = null, date = null } = {}) {
  return tx(db, () => {
    const payment = db.prepare('select * from payments where id = ?').get(paymentId);
    if (!payment) throw new AppError(`找不到付款紀錄（id：${paymentId}）`, 'NOT_FOUND', { id: paymentId });
    if (payment.method !== 'check') {
      throw new AppError('此收付款紀錄不是支票，無跳票狀態可標記。', 'BAD_REQUEST', { id: paymentId, method: payment.method });
    }
    assertTextLength(note, '跳票備註', MAX_NOTE_LENGTH);
    const value = bounced === 1 || bounced === true ? 1 : 0;
    if (value === 1) {
      if (Number(payment.check_bounced ?? 0) === 1) {
        throw new AppError(`支票 ${payment.check_no ?? ''} 已標記跳票，不可重複標記。`, 'CONFLICT', { id: paymentId });
      }
      if (Number(payment.check_cleared ?? 0) === 1) {
        throw new AppError(
          `支票 ${payment.check_no ?? ''} 已標記兌現，不可直接標記跳票；請先確認銀行狀態並取消兌現標記。`,
          'CONFLICT', { id: paymentId, check_no: payment.check_no },
        );
      }
      const bounceDate = date == null || date === '' ? todayTaipei() : validDateStr(date);
      if (!bounceDate) {
        throw new AppError(`跳票日期「${date}」格式不正確，應為 YYYY-MM-DD。`, 'BAD_REQUEST', { date });
      }
      assertDateInRange(bounceDate, '跳票日期');
      if (bounceDate < payment.paid_date) {
        throw new AppError(
          `跳票日期 ${bounceDate} 不可早於收票日 ${payment.paid_date}。`,
          'BAD_REQUEST', { date: bounceDate, paid_date: payment.paid_date },
        );
      }
      assertNotClosed(db, bounceDate, '支票跳票標記（收付款）');
      db.prepare(
        'update payments set check_bounced = 1, check_bounced_at = ?, check_bounce_note = ? where id = ?',
      ).run(bounceDate, note ? String(note).trim() : null, paymentId);
    } else {
      if (Number(payment.check_bounced ?? 0) !== 1) {
        throw new AppError(`支票 ${payment.check_no ?? ''} 未標記跳票，無需取消。`, 'CONFLICT', { id: paymentId });
      }
      assertNotClosed(db, todayTaipei(), '取消跳票標記（收付款）');
      const doc = docRow(db, payment.doc_type, payment.doc_id);
      const effective = paidAmountSum(db, payment.doc_type, payment.doc_id); // 低4
      if (effective + Number(payment.amount_twd) > Number(doc.total_twd)) {
        throw new AppError(
          `取消跳票將使已${payment.doc_type === 'purchase' ? '付' : '收'}金額超過單據總額`
          + `（現已${payment.doc_type === 'purchase' ? '付' : '收'} NT$${fmtMoney(effective)}`
          + `＋本票 NT$${fmtMoney(payment.amount_twd)} > 總額 NT$${fmtMoney(doc.total_twd)}），`
          + '可能已再收款；請先處理重複收款再取消跳票。',
          'CONFLICT', { id: paymentId, paid_amount_twd: effective, total_twd: Number(doc.total_twd) },
        );
      }
      db.prepare(
        'update payments set check_bounced = 0, check_bounced_at = null, check_bounce_note = null where id = ?',
      ).run(paymentId);
    }
    const summary = syncDocPayment(db, payment.doc_type, payment.doc_id);
    const after = db.prepare('select * from payments where id = ?').get(paymentId);
    writeAudit(db, {
      action: 'update', table: 'payments', recordId: paymentId,
      before: payment, after,
      note: value
        ? `支票 ${payment.check_no ?? ''} 跳票/退票，付款失效回沖${payment.doc_type === 'purchase' ? '應付' : '應收'}帳款`
          + `${note ? `：${String(note).trim()}` : ''}`
        : `支票 ${payment.check_no ?? ''} 取消跳票標記，恢復付款效力`,
    });
    return {
      ...after, method_label: paymentMethodLabel(after.method),
      check_status: checkStatus(after), ...summary,
    };
  });
}
