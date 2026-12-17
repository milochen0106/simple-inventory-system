// 月結帳單：預覽、建立、開立/付款/作廢、期間鎖定。
//
// 核心規則（spec §6.10、§8.7）：
//  - 草稿明細即時查詢；開立時凍結完整顯示快照，避免日後主檔改名改變歷史帳單。
//  - 客戶帳單：net/tax/gross 用 TWD 分；稅額按各列未稅金額分攤，保證直欄加總等於單據稅額。
//  - 供應商帳單：net/tax/gross 用 TWD 分（全台幣，不含關稅運費）；twd 欄等於 gross。
//  - issued 與 paid 都鎖定期間；鎖定範圍是「同類型＋同對象」。
//  - 作廢時只把「沒有被其他已付款帳單涵蓋」的單據退回未付款。

import { AppError } from '../errors.mjs';
import { nowIso, tx, writeAudit } from '../db.mjs';
import { apportion, periodFor } from '../../shared/domain.mjs';
import { getParty } from './parties.mjs';
import { addPayment, syncDocPayment } from './payments.mjs';
import { partyEntries } from './ledger-entries.mjs';
import { assertNotClosed, getPeriodClose } from './controls.mjs';
import { assertDateInRange, todayTaipei, validDateStr } from './payment-terms.mjs';
import { assertTextLength, MAX_LABEL_LENGTH, MAX_NOTE_LENGTH } from './text-limits.mjs';
import { pagedQuery } from './pagination.mjs';

const DOC_TYPES = new Set(['customer', 'supplier']);
const DOC_STATUSES = new Set(['draft', 'issued', 'paid', 'void']);

function optionalText(value, label = '備註', max = MAX_NOTE_LENGTH) {
  if (value == null || value === '') return null;
  assertTextLength(value, label, max);
  return String(value);
}

function normalizeDate(value) {
  const m = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (m) assertDateInRange(value, '對帳單期間日期');
  if (!m) {
    throw new AppError(
      `日期「${value}」格式不正確，應為 YYYY-MM-DD（例：2026-12-03）。`,
      'BAD_REQUEST',
      { date: value },
    );
  }
  const [, y, mo, d] = m;
  const probe = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (
    probe.getUTCFullYear() !== Number(y)
    || probe.getUTCMonth() !== Number(mo) - 1
    || probe.getUTCDate() !== Number(d)
  ) {
    throw new AppError(
      `日期「${value}」不存在，請確認年月日是否正確。`,
      'BAD_REQUEST',
      { date: value },
    );
  }
  return assertDateInRange(`${y}-${mo}-${d}`, '對帳單期間日期');
}

function productLabel(row) {
  const extras = [row.product_spec, row.product_material].filter(
    (v) => v != null && v !== '',
  );
  return extras.length ? `${row.product_name}（${extras.join('，')}）` : row.product_name;
}

/**
 * 同類型＋同對象、非 draft 且期間涵蓋該日期 → 鎖定，丟 LOCKED。
 * 呼叫端：createPurchase/createSale（新單日期）、updatePurchase/updateSale（舊＋新日期）、deletePurchase/deleteSale（存檔日期）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {'customer'|'supplier'} type
 * @param {number} partyId
 * @param {string} date YYYY-MM-DD
 */
export function assertPeriodUnlocked(db, type, partyId, date) {
  const row = db.prepare(`
    select id, doc_no, label, period_start, period_end
      from statements
     where type = ? and party_id = ? and status in ('issued', 'paid')
       and period_start <= ? and period_end >= ?
     order by period_start, id
     limit 1
  `).get(type, partyId, date, date);

  if (row) {
    throw new AppError(
      `此日期已被帳單 ${row.doc_no} 鎖定，請先作廢該帳單`,
      'LOCKED',
      { statement_id: row.id, doc_no: row.doc_no },
    );
  }
}

/**
 * 找出鎖定指定日期的對帳單（D5-5，嚴格規則）。
 * 庫存調整沒有往來對象：只要日期落在「任一」非草稿帳單的期間內即視為鎖定，
 * 不分客戶／供應商，因為調整會改變全庫庫存與移動平均成本，影響所有往來對象的對帳基礎。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} date YYYY-MM-DD
 * @returns {{ id: number, doc_no: string, type: string, party_id: number, status: string, period_start: string, period_end: string } | null}
 */
export function findLockingStatement(db, date) {
  return db.prepare(`
    select id, doc_no, type, party_id, status, period_start, period_end
      from statements
     where status in ('issued', 'paid') and period_start <= ? and period_end >= ?
     order by period_start, id
     limit 1
  `).get(date, date) ?? null;
}

/**
 * 庫存調整專用的期間鎖定檢查（D5）：鎖定時丟 409 PERIOD_LOCKED，
 * 訊息與 details 含鎖定起訖期間、帳單單號與狀態。
 * 與進銷貨用的 assertPeriodUnlocked（同類型＋同對象，423 LOCKED）不同，
 * 調整單無往來對象，採上述嚴格規則。
 */
export function assertAdjustmentPeriodUnlocked(db, date) {
  const stmt = findLockingStatement(db, date);
  if (stmt) {
    throw new AppError(
      `調整日期 ${date} 落在已鎖定期間 ${stmt.period_start}～${stmt.period_end}`
      + `（帳單 ${stmt.doc_no}，狀態：${stmt.status}），無法調整。`
      + '如需更正，請在目前未鎖定的期間新增一筆原因為更正（correction）的調整，並於備註註明原調整單號。',
      'PERIOD_LOCKED',
      {
        period_start: stmt.period_start,
        period_end: stmt.period_end,
        statement_id: stmt.id,
        doc_no: stmt.doc_no,
        statement_status: stmt.status,
        type: stmt.type,
        party_id: stmt.party_id,
      },
    );
  }
}

/**
 * 單號 STYYYYMM-C-NNN / STYYYYMM-S-NNN：取該類型該月既有最大序號 +1
 * （刪除/作廢後不重用，避免撞唯一索引）。
 */
function docNumber(db, type, periodEnd) {
  const ym = String(periodEnd).slice(0, 7);
  const code = type === 'customer' ? 'C' : 'S';
  const prefix = `ST${ym.replace('-', '')}-${code}-`;
  const rows = db.prepare('select doc_no from statements where doc_no like ?').all(`${prefix}%`);
  let max = 0;
  for (const row of rows) {
    const n = Number(String(row.doc_no).slice(prefix.length));
    if (Number.isInteger(n) && n > max) max = n;
  }
  return `${prefix}${String(max + 1).padStart(3, '0')}`;
}

/**
 * 即時預覽對帳單明細。不寫入資料庫，只查詢。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ type:'customer'|'supplier', party_id:number, start:string, end:string }}
 * @returns {{ header:object, rows:object[], totals:object, overlaps:object[] }}
 */
export function previewStatement(db, { type, party_id, start, end }) {
  if (!DOC_TYPES.has(type)) {
    throw new AppError(
      `帳單類型「${type}」不正確，必須是 customer 或 supplier。`,
      'BAD_REQUEST',
      { type },
    );
  }
  const startDate = normalizeDate(start);
  const endDate = normalizeDate(end);
  if (endDate < startDate) {
    throw new AppError('結束日期不可早於起始日期。', 'BAD_REQUEST', {
      period_start: start,
      period_end: end,
    });
  }

  const party = getParty(db, type, party_id);

  let rawRows;
  if (type === 'customer') {
    rawRows = db.prepare(`
      select si.id as item_id, s.id as doc_id, s.doc_no, s.date,
             p.name as product_name, p.spec as product_spec, p.material as product_material,
             si.qty, si.price_unit, si.unit_price_twd as unit_price,
             si.amount_twd as net,
             s.subtotal_twd, s.tax_twd, s.total_twd as gross, s.paid, s.paid_amount_twd
        from sale_items si
        join sales s on s.id = si.sale_id
        join products p on p.id = si.product_id
       where s.customer_id = ? and s.date >= ? and s.date <= ?
       order by s.date desc, s.id desc, si.id desc
    `).all(party_id, startDate, endDate);
  } else {
    rawRows = db.prepare(`
      select pi.id as item_id, pch.id as doc_id, pch.doc_no, pch.date,
             pr.name as product_name, pr.spec as product_spec, pr.material as product_material,
             pi.qty, pi.price_unit, pi.unit_price_twd as unit_price,
             pi.amount_twd as net,
             pch.subtotal_twd, pch.tax_twd, pch.total_twd as gross,
             pch.paid, pch.paid_amount_twd
        from purchase_items pi
        join purchases pch on pch.id = pi.purchase_id
        join products pr on pr.id = pi.product_id
       where pch.supplier_id = ? and pch.date >= ? and pch.date <= ?
       order by pch.date desc, pch.id desc, pi.id desc
    `).all(party_id, startDate, endDate);
  }

  // 群組成單據，每張單內部再把稅額分攤到各列，保證直欄加總等於單據金額。
  const docs = new Map();
  for (const row of rawRows) {
    if (!docs.has(row.doc_id)) {
      docs.set(row.doc_id, {
        doc_id: row.doc_id,
        doc_no: row.doc_no,
        date: row.date,
        paid: row.paid === 1,
        paid_amount: Number(row.paid_amount_twd ?? 0),
        lines: [],
        subtotal: Number(row.subtotal_twd),
        tax: Number(row.tax_twd),
        gross: Number(row.gross),
        currency: 'TWD',
      });
    }
    docs.get(row.doc_id).lines.push(row);
  }

  if (type === 'supplier') {
    for (const doc of docs.values()) doc.twd_total = doc.gross;
  }

  const rows = [];
  let totNet = 0, totTax = 0, totGross = 0, totPaid = 0, totTwd = 0;

  for (const doc of docs.values()) {
    // 稅額依各列未稅金額權重分攤，最後一列吸收尾差。
    const lineTaxes = apportion(
      doc.lines.map((l) => ({ amountTwd: l.net })),
      doc.tax,
    );

    if (type === 'supplier') {
      // twd 依各列含稅金額權重分攤自 doc.twd_total（= gross）。
      const lineTwds = apportion(
        doc.lines.map((l, i) => ({ amountTwd: l.net + lineTaxes[i] })),
        doc.twd_total,
      );
      doc.lines.forEach((l, i) => {
        const tax = lineTaxes[i];
        const twd = lineTwds[i];
        const gross = l.net + tax;
        rows.push({
          doc_id: l.doc_id,
          doc_no: l.doc_no,
          date: l.date,
          label: productLabel(l),
          qty: l.qty,
          unit_price: l.unit_price,
          price_unit: l.price_unit,
          net: l.net,
          tax,
          gross,
          currency: doc.currency,
          twd,
        });
      });
      totTwd += doc.twd_total; // 以單據權威金額為準，不加總四捨五入後的各列
    } else {
      doc.lines.forEach((l, i) => {
        const tax = lineTaxes[i];
        const gross = l.net + tax;
        rows.push({
          doc_id: l.doc_id,
          doc_no: l.doc_no,
          date: l.date,
          label: productLabel(l),
          qty: l.qty,
          unit_price: l.unit_price,
          price_unit: l.price_unit,
          net: l.net,
          tax,
          gross,
          currency: doc.currency,
        });
      });
    }

    totNet += doc.subtotal;
    totTax += doc.tax;
    totGross += doc.gross;
    totPaid += doc.paid_amount;
  }

  const totals = {
    net: totNet,
    tax: totTax,
    gross: totGross,
    paid: totPaid,
    balance: totGross - totPaid,
    currency: 'TWD',
  };
  if (type === 'supplier') totals.twd = totTwd;

  const overlaps = db.prepare(`
    select id, doc_no, label, period_start, period_end
      from statements
     where type = ? and party_id = ? and status in ('issued', 'paid')
       and period_start <= ? and period_end >= ?
     order by period_start, id
  `).all(type, party_id, endDate, startDate);

  // D9-6：期間退貨另列（沖抵已反映在原單 paid_amount，balance 不重複扣減）。
  const returnType = type === 'customer' ? 'sales_return' : 'purchase_return';
  const returnRows = db.prepare(`
    select r.id, r.doc_no, r.date, r.subtotal_twd, r.tax_twd, r.total_twd,
           r.settlement, r.pending_amount_twd, r.allowance_no
      from returns r
     where r.type = ? and r.party_id = ? and r.date >= ? and r.date <= ?
     order by r.date, r.id
  `).all(returnType, party_id, startDate, endDate);
  totals.returns_gross = returnRows.reduce((sum, r) => sum + Number(r.total_twd), 0);
  totals.pending_returns = returnRows.reduce((sum, r) => sum + Number(r.pending_amount_twd), 0);
  // Batch1 B組：totals.net/tax/gross（供應商另含 twd）為扣期間退貨後淨額，
  // 與逐筆流水口徑一致；扣退貨前單據合計保留於 docs_net/docs_tax/docs_gross。
  // paid/balance 維持單據口徑（paid 含退貨沖抵付款，balance = docs_gross − paid），
  // 避免沖抵重複扣減；期末應收/應付以 closing_balance 為準。
  totals.docs_net = totals.net;
  totals.docs_tax = totals.tax;
  totals.docs_gross = totals.gross;
  totals.returns_net = returnRows.reduce((sum, r) => sum + Number(r.subtotal_twd), 0);
  totals.returns_tax = returnRows.reduce((sum, r) => sum + Number(r.tax_twd), 0);
  totals.net -= totals.returns_net;
  totals.tax -= totals.returns_tax;
  totals.gross -= totals.returns_gross;
  if (type === 'supplier') totals.twd = totals.gross;

  // L3：逐筆流水（期初＋單據－退貨－收付款＋退款＝期末），列印同步顯示。
  const flow = partyEntries(db, type, party_id, { start: startDate, end: endDate });
  totals.opening_balance = flow.opening_balance;
  totals.closing_balance = flow.closing_balance;
  totals.payments_total = flow.totals.payments_total;
  totals.refunds_total = flow.totals.refunds_total;

  return {
    header: { party, period_start: startDate, period_end: endDate },
    rows,
    returns: returnRows,
    entries: flow.entries,
    totals,
    overlaps,
  };
}

/**
 * 建立月結帳單（草稿），回傳新 id。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ type:'customer'|'supplier', party_id:number, period_start:string, period_end:string, label?:string, note?:string }}
 * @returns {number}
 */
export function createStatement(db, { type, party_id, period_start, period_end, label, note } = {}) {
  if (!DOC_TYPES.has(type)) {
    throw new AppError(`帳單類型「${type}」不正確。`, 'BAD_REQUEST', { type });
  }

  const startDate = normalizeDate(period_start);
  const endDate = normalizeDate(period_end);
  if (endDate < startDate) {
    throw new AppError('結束日期不可早於起始日期。', 'BAD_REQUEST', {
      period_start,
      period_end,
    });
  }

  getParty(db, type, party_id); // NOT_FOUND if missing

  return tx(db, () => {
    const conflicts = db.prepare(`
      select id, doc_no, period_start, period_end, status from statements
       where type = ? and party_id = ? and status != 'void'
         and period_start <= ? and period_end >= ?
       order by period_start, id`).all(type, party_id, endDate, startDate);
    if (conflicts.length) {
      throw new AppError(
        `對帳期間與既有對帳單重疊：${conflicts.map((c) => `${c.doc_no}（${c.period_start}～${c.period_end}）`).join('、')}，請先作廢衝突對帳單。`,
        'CONFLICT', { conflicts },
      );
    }
    const docNo = docNumber(db, type, endDate);
    assertTextLength(label, '對帳單標籤', MAX_LABEL_LENGTH);
    const finalLabel = label || periodFor(endDate).label;
    const at = nowIso();
    const result = db.prepare(`
      insert into statements (type, party_id, period_start, period_end, label, doc_no, status, note, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)
    `).run(type, party_id, startDate, endDate, finalLabel, docNo, optionalText(note), at, at);
    const id = Number(result.lastInsertRowid);
    writeAudit(db, { action: 'create', table: 'statements', recordId: id, after: getStatement(db, id) });
    return id;
  });
}

/**
 * 變更帳單狀態（D11）：draft→issued、issued→paid、draft/issued/paid→void；void 為終態。
 * → paid 時對期間內未付清單據建立付款紀錄（D10-5，note 標記對帳單號）；
 * → void 時刪除本對帳單自動建立的付款紀錄，手動付款保留。
 * N-4：結清可指定收款日期與方式（opts.paid_date／method／check_no／
 * check_due_date），預設今天／原方式「對帳單結清」。指定日期落入關帳
 * 期間時擋下並提示改指定關帳日後日期，不必解鎖；整批同一交易，
 * 任一單據失敗（支票檢核等）全數回滾、狀態維持 issued。
 */
export function setStatementStatus(db, id, status, opts = {}) {
  if (!DOC_STATUSES.has(status)) {
    throw new AppError(`帳單狀態「${status}」不正確。`, 'BAD_REQUEST', { status });
  }
  return tx(db, () => {
    const stmt = db.prepare('select * from statements where id = ?').get(id);
    if (!stmt) throw new AppError(`找不到帳單（id：${id}）`, 'NOT_FOUND', { id });
    const from = stmt.status;
    if (from === status) return;
    const before = getStatement(db, id);
    const allowed =
      (from === 'draft' && status === 'issued')
      || (from === 'issued' && status === 'paid')
      || (status === 'void' && from !== 'void');
    if (!allowed) {
      throw new AppError(
        `帳單 ${stmt.doc_no} 不能從 ${from} 變更為 ${status}。`,
        'BAD_REQUEST', { from, to: status, doc_no: stmt.doc_no },
      );
    }
    const now = nowIso();
    const updates = { status, updated_at: now };
    if (status === 'issued') {
      updates.issued_at = now;
      const snapshot = previewStatement(db, {
        type: stmt.type, party_id: stmt.party_id,
        start: stmt.period_start, end: stmt.period_end,
      });
      updates.snapshot_json = JSON.stringify({
        header: snapshot.header, rows: snapshot.rows, totals: snapshot.totals,
        returns: snapshot.returns, entries: snapshot.entries,
      });
    }
    if (status === 'paid') updates.paid_at = now;
    const setClause = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
    db.prepare(`update statements set ${setClause} where id = ?`).run(...Object.values(updates), id);

    const docType = stmt.type === 'customer' ? 'sale' : 'purchase';
    const table = stmt.type === 'customer' ? 'sales' : 'purchases';
    const partyCol = stmt.type === 'customer' ? 'customer_id' : 'supplier_id';
    if (status === 'paid') {
      const docs = db.prepare(
        `select id, date, total_twd, paid_amount_twd from ${table}
          where ${partyCol} = ? and date >= ? and date <= ? and total_twd - paid_amount_twd > 0`,
      ).all(stmt.party_id, stmt.period_start, stmt.period_end);
      const specifiedDate = opts.paid_date == null || opts.paid_date === ''
        ? null : validDateStr(opts.paid_date);
      if (opts.paid_date != null && opts.paid_date !== '' && !specifiedDate) {
        throw new AppError(
          `結清收款日期「${opts.paid_date}」格式不正確，應為 YYYY-MM-DD。`,
          'BAD_REQUEST', { paid_date: opts.paid_date },
        );
      }
      if (specifiedDate) assertDateInRange(specifiedDate, '結清收款日期');
      const paidDate = specifiedDate ?? todayTaipei();
      const { closed_through: closedThrough } = getPeriodClose(db);
      if (closedThrough && paidDate <= closedThrough) {
        throw new AppError(
          `結清收款日期 ${paidDate} 落入關帳期間（關帳至 ${closedThrough}，含當日），`
          + `請改指定 ${closedThrough} 之後的收款日期再結清，不必解鎖。`,
          'PERIOD_CLOSED',
          { code: 'PERIOD_CLOSED', closed_through: closedThrough, paid_date: paidDate },
        );
      }
      const latestDocDate = docs.reduce((max, doc) => (doc.date > max ? doc.date : max), '');
      if (specifiedDate && latestDocDate && specifiedDate < latestDocDate) {
        throw new AppError(
          `結清收款日期 ${specifiedDate} 早於期間內單據日期 ${latestDocDate}，請改指定 ${latestDocDate} 之後的日期。`,
          'BAD_REQUEST', { paid_date: specifiedDate, doc_date: latestDocDate },
        );
      }
      const method = opts.method == null || String(opts.method).trim() === ''
        ? '對帳單結清' : opts.method;
      for (const doc of docs) {
        addPayment(db, docType, doc.id, {
          amount_twd: Number(doc.total_twd) - Number(doc.paid_amount_twd),
          // 未指定日期且今天早於單據日（未來單據）時沿用舊行為以單據日入帳。
          paid_date: specifiedDate ?? (paidDate >= doc.date ? paidDate : doc.date),
          method,
          check_no: opts.check_no ?? null,
          check_due_date: opts.check_due_date ?? null,
          note: `對帳單結清 ${stmt.doc_no}`,
        }, { statement_id: stmt.id });
      }
    }
    if (status === 'void') {
      removeStatementPayments(db, stmt);
    }
    writeAudit(db, {
      action: 'update', table: 'statements', recordId: id, before, after: getStatement(db, id),
      note: status === 'paid'
        ? `對帳單結清：收款日期 ${opts.paid_date || todayTaipei()}、方式 ${opts.method || '對帳單結清（未指定）'}`
        : null,
    });
  });
}

/**
 * 刪除某對帳單自動建立的付款紀錄並同步單頭快取。
 * 以 statement_id 來源欄位精確比對（schema v15），不以備註文字比對：
 * 手動付款即使備註恰為「對帳單結清 <doc_no>」也不會被誤刪。
 */
function removeStatementPayments(db, stmt) {
  const rows = db.prepare(
    'select id, doc_type, doc_id, paid_date, check_bounced from payments where statement_id = ?',
  ).all(stmt.id);
  // F1：關帳期間內的結清付款不可因作廢/刪除對帳單被移除（跳票留痕列除外，
  // 其付款已失效，作廢僅解除來源連結、不動金額）。
  for (const row of rows) {
    if (Number(row.check_bounced ?? 0) !== 1) assertNotClosed(db, row.paid_date, '收付款');
  }
  const affected = new Map();
  for (const row of rows) {
    if (Number(row.check_bounced ?? 0) === 1) {
      // N-1：跳票紀錄留痕不可刪；解除 statement_id 連結避免日後誤刪。
      db.prepare('update payments set statement_id = null where id = ?').run(row.id);
      writeAudit(db, {
        action: 'update', table: 'payments', recordId: row.id, before: row,
        after: { ...row, statement_id: null },
        note: `對帳單 ${stmt.doc_no} 作廢：跳票紀錄保留留痕，解除結清來源連結`,
      });
      continue;
    }
    db.prepare('delete from payments where id = ?').run(row.id);
    affected.set(`${row.doc_type}:${row.doc_id}`, row);
    writeAudit(db, { action: 'delete', table: 'payments', recordId: row.id, before: row, after: null, note: `對帳單 ${stmt.doc_no} 作廢撤銷` });
  }
  for (const row of affected.values()) syncDocPayment(db, row.doc_type, row.doc_id);
}

/** 列出帳單，type 空字串表示全部。 */
export function listStatements(db, { type = '', page, page_size } = {}) {
  const where = [];
  const params = [];
  if (type) {
    where.push('type = ?');
    params.push(type);
  }
  const whereSql = where.length ? ` where ${where.join(' and ')}` : '';
  // 中-10：帶 page/page_size 時分頁；未帶維持陣列相容。
  return pagedQuery(db, {
    countSql: `select count(*) as c from statements${whereSql}`,
    sql: `select id, type, party_id, period_start, period_end, label, doc_no, status,
                      issued_at, paid_at, note, created_at, updated_at
                 from statements${whereSql} order by created_at desc, id desc`,
    params, page, pageSize: page_size,
  });
}

/** 取得單張帳單的完整內容（單頭、明細、合計）。 */
export function getStatement(db, id) {
  const stmt = db.prepare('select * from statements where id = ?').get(id);
  if (!stmt) {
    throw new AppError(`找不到帳單（id：${id}）`, 'NOT_FOUND', { id });
  }
  if (stmt.snapshot_json) {
    const snapshot = JSON.parse(stmt.snapshot_json);
    return {
      ...snapshot,
      header: {
        ...snapshot.header,
        doc_no: stmt.doc_no,
        label: stmt.label,
        type: stmt.type,
        status: stmt.status,
        issued_at: stmt.issued_at,
      },
    };
  }
  const { header, rows, totals, returns, entries } = previewStatement(db, {
    type: stmt.type,
    party_id: stmt.party_id,
    start: stmt.period_start,
    end: stmt.period_end,
  });
  return {
    header: { ...header, doc_no: stmt.doc_no, label: stmt.label, type: stmt.type, status: stmt.status },
    rows,
    returns,
    entries,
    totals,
  };
}

/** 刪除帳單：先撤銷其自動付款紀錄（同作廢），再刪除單頭。 */
export function deleteStatement(db, id) {
  return tx(db, () => {
    const stmt = db.prepare('select * from statements where id = ?').get(id);
    if (!stmt) throw new AppError(`找不到帳單（id：${id}）`, 'NOT_FOUND', { id });
    const before = getStatement(db, id);
    removeStatementPayments(db, stmt);
    writeAudit(db, { action: 'delete', table: 'statements', recordId: id, before, after: null });
    db.prepare('delete from statements where id = ?').run(id);
  });
}

/**
 * E6：找出涵蓋指定日期的草稿對帳單（同類型＋同對象）。
 * 草稿數字即時變動、未定版；期間內新增/修改/刪除單據時提示使用者。
 */
export function findDraftStatements(db, type, partyId, date) {
  return db.prepare(`
    select id, doc_no, label, period_start, period_end
      from statements
     where type = ? and party_id = ? and status = 'draft'
       and period_start <= ? and period_end >= ?
     order by period_start, id
  `).all(type, partyId, date, date);
}

/** E6：草稿提示文字（無草稿回空陣列）。 */
export function draftStatementWarnings(db, type, partyId, date) {
  return findDraftStatements(db, type, partyId, date).map((stmt) =>
    `此日期落在草稿對帳單 ${stmt.doc_no}（${stmt.period_start}～${stmt.period_end}）期間內，`
    + '草稿未定版，數字可能變動；若已印出草稿給對方核對，請重新產生。');
}
