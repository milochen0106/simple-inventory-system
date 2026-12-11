// 月結帳單：預覽、建立、開立/付款/作廢、期間鎖定。
//
// 核心規則（spec §6.10、§8.7）：
//  - 草稿明細即時查詢；開立時凍結完整顯示快照，避免日後主檔改名改變歷史帳單。
//  - 客戶帳單：net/tax/gross 用 TWD 分；稅額按各列未稅金額分攤，保證直欄加總等於單據稅額。
//  - 供應商帳單：net/tax/gross 用 CNY 分，另附匯率與台幣折算
//    （逐行 amount_cny × rate 各自 half-up 後加總，稅額整張換算一次；不含關稅運費）。
//  - issued 與 paid 都鎖定期間；鎖定範圍是「同類型＋同對象」。
//  - 作廢時只把「沒有被其他已付款帳單涵蓋」的單據退回未付款。

import { AppError } from '../errors.mjs';
import { nowIso, tx, writeAudit } from '../db.mjs';
import { apportion, payableTwd, periodFor } from '../../shared/domain.mjs';
import { getParty } from './parties.mjs';

const DOC_TYPES = new Set(['customer', 'supplier']);
const DOC_STATUSES = new Set(['draft', 'issued', 'paid']);

function optionalText(value) {
  if (value == null || value === '') return null;
  return String(value);
}

function normalizeDate(value) {
  const m = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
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
  return `${y}-${mo}-${d}`;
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
     where type = ? and party_id = ? and status != 'draft'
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
     where status != 'draft' and period_start <= ? and period_end >= ?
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

/** 單號 STYYYYMM-C-NNN / STYYYYMM-S-NNN，依 period_end 的年月與該類型該月已有筆數遞增。 */
function docNumber(db, type, periodEnd) {
  const ym = String(periodEnd).slice(0, 7); // YYYY-MM
  const code = type === 'customer' ? 'C' : 'S';
  const row = db.prepare(
    `select count(*) as cnt from statements
      where type = ? and substr(period_end, 1, 7) = ?`,
  ).get(type, ym);
  const nn = Number(row.cnt) + 1;
  return `ST${ym.replace('-', '')}-${code}-${String(nn).padStart(3, '0')}`;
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
             s.subtotal_twd, s.tax_twd, s.total_twd as gross, s.paid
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
             pi.qty, pi.price_unit, pi.unit_price_cny as unit_price,
             pi.amount_cny as net,
             pch.exchange_rate as rate, pch.subtotal_cny, pch.tax_cny, pch.total_cny as gross,
             pch.paid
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
        lines: [],
        subtotal: type === 'customer' ? Number(row.subtotal_twd) : Number(row.subtotal_cny),
        tax: type === 'customer' ? Number(row.tax_twd) : Number(row.tax_cny),
        // SQL 把 total_twd / total_cny 別名為 gross，所以用 row.gross 取值。
        gross: Number(row.gross),
        currency: type === 'customer' ? 'TWD' : 'CNY',
        rate: type === 'supplier' ? Number(row.rate) : undefined,
      });
    }
    docs.get(row.doc_id).lines.push(row);
  }

  // 供應商台幣折算：逐行貨款各自換算後加總，稅額整張換算一次。
  if (type === 'supplier') {
    for (const doc of docs.values()) {
      doc.twd_total = payableTwd({
        lineAmountsCny: doc.lines.map((line) => Number(line.net)),
        taxCny: doc.tax,
        rate: doc.rate,
      });
    }
  }

  const rows = [];
  let totNet = 0, totTax = 0, totGross = 0, totPaid = 0, totTwd = 0;

  for (const doc of docs.values()) {
    // 稅額依各列未稅金額權重分攤，最後一列吸收尾差。
    const lineTaxes = apportion(
      doc.lines.map((l) => ({ amountCny: l.net })),
      doc.tax,
    );

    if (type === 'supplier') {
      // 台幣折算依各列含稅金額權重分攤自 doc.twd_total。
      const lineTwds = apportion(
        doc.lines.map((l, i) => ({ amountCny: l.net + lineTaxes[i] })),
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
          rate: doc.rate,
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
    if (doc.paid) totPaid += doc.gross;
  }

  const totals = {
    net: totNet,
    tax: totTax,
    gross: totGross,
    paid: totPaid,
    balance: totGross - totPaid,
    currency: type === 'customer' ? 'TWD' : 'CNY',
  };
  if (type === 'supplier') totals.twd = totTwd;

  const overlaps = db.prepare(`
    select id, doc_no, label, period_start, period_end
      from statements
     where type = ? and party_id = ? and status != 'draft'
       and period_start <= ? and period_end >= ?
     order by period_start, id
  `).all(type, party_id, endDate, startDate);

  return {
    header: { party, period_start: startDate, period_end: endDate },
    rows,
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
    const docNo = docNumber(db, type, endDate);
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
 * 變更帳單狀態：draft→issued、issued→paid、任意→draft（作廢）。
 * → paid 時把期間內所有單據標記為已付款；作廢時只把未被其他已付款帳單涵蓋的單據退回未付款。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {'draft'|'issued'|'paid'} status
 */
export function setStatementStatus(db, id, status) {
  if (!DOC_STATUSES.has(status)) {
    throw new AppError(`帳單狀態「${status}」不正確。`, 'BAD_REQUEST', { status });
  }

  return tx(db, () => {
    const stmt = db.prepare('select * from statements where id = ?').get(id);
    if (!stmt) {
      throw new AppError(`找不到帳單（id：${id}）`, 'NOT_FOUND', { id });
    }

    const from = stmt.status;
    if (from === status) return; // 冪等
    const before = getStatement(db, id);

    const allowed =
      (from === 'draft' && status === 'issued')
      || (from === 'issued' && status === 'paid')
      || status === 'draft';

    if (!allowed) {
      throw new AppError(
        `帳單 ${stmt.doc_no} 不能從 ${from} 變更為 ${status}。`,
        'BAD_REQUEST',
        { from, to: status, doc_no: stmt.doc_no },
      );
    }

    const now = nowIso();
    const updates = { status, updated_at: now };
    if (status === 'issued') {
      updates.issued_at = now;
      const snapshot = previewStatement(db, {
        type: stmt.type,
        party_id: stmt.party_id,
        start: stmt.period_start,
        end: stmt.period_end,
      });
      updates.snapshot_json = JSON.stringify({
        header: snapshot.header,
        rows: snapshot.rows,
        totals: snapshot.totals,
      });
    }
    if (status === 'paid') updates.paid_at = now;
    if (status === 'draft') {
      updates.issued_at = null;
      updates.paid_at = null;
      updates.snapshot_json = null;
    }

    const setClause = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
    const params = Object.values(updates);
    db.prepare(`update statements set ${setClause} where id = ?`).run(...params, id);

    if (status === 'paid') {
      if (stmt.type === 'customer') {
        db.prepare(`
          update sales set paid = 1, paid_at = ?
            where customer_id = ? and date >= ? and date <= ? and paid = 0
        `).run(now, stmt.party_id, stmt.period_start, stmt.period_end);
      } else {
        db.prepare(`
          update purchases set paid = 1, paid_at = ?
            where supplier_id = ? and date >= ? and date <= ? and paid = 0
        `).run(now, stmt.party_id, stmt.period_start, stmt.period_end);
      }
    }

    if (status === 'draft') {
      // 只把「沒有被其他已付款帳單涵蓋」的已付款單據退回未付款。
      if (stmt.type === 'customer') {
        db.prepare(`
          update sales set paid = 0, paid_at = null
            where customer_id = ? and date >= ? and date <= ? and paid = 1
              and not exists (
                select 1 from statements s2
                where s2.type = ? and s2.party_id = ? and s2.id != ?
                  and s2.status = 'paid'
                  and s2.period_start <= sales.date and s2.period_end >= sales.date
              )
        `).run(stmt.party_id, stmt.period_start, stmt.period_end, stmt.type, stmt.party_id, stmt.id);
      } else {
        db.prepare(`
          update purchases set paid = 0, paid_at = null
            where supplier_id = ? and date >= ? and date <= ? and paid = 1
              and not exists (
                select 1 from statements s2
                where s2.type = ? and s2.party_id = ? and s2.id != ?
                  and s2.status = 'paid'
                  and s2.period_start <= purchases.date and s2.period_end >= purchases.date
              )
        `).run(stmt.party_id, stmt.period_start, stmt.period_end, stmt.type, stmt.party_id, stmt.id);
      }
    }

    writeAudit(db, { action: 'update', table: 'statements', recordId: id, before, after: getStatement(db, id) });
  });
}

/** 列出帳單，type 空字串表示全部。 */
export function listStatements(db, { type = '' } = {}) {
  const where = [];
  const params = [];
  if (type) {
    where.push('type = ?');
    params.push(type);
  }
  const sql = `select id, type, party_id, period_start, period_end, label, doc_no, status,
                      issued_at, paid_at, note, created_at, updated_at
                 from statements ${where.length ? 'where ' + where.join(' and ') : ''} order by created_at desc`;
  return db.prepare(sql).all(...params);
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
  const { header, rows, totals } = previewStatement(db, {
    type: stmt.type,
    party_id: stmt.party_id,
    start: stmt.period_start,
    end: stmt.period_end,
  });
  return {
    header: { ...header, doc_no: stmt.doc_no, label: stmt.label, type: stmt.type, status: stmt.status },
    rows,
    totals,
  };
}

/** 刪除帳單：作廢副作用同 setStatementStatus('draft')，再刪除單頭。 */
export function deleteStatement(db, id) {
  return tx(db, () => {
    const stmt = db.prepare('select * from statements where id = ?').get(id);
    if (!stmt) {
      throw new AppError(`找不到帳單（id：${id}）`, 'NOT_FOUND', { id });
    }
    const before = getStatement(db, id);

    const now = nowIso();
    if (stmt.type === 'customer') {
      db.prepare(`
        update sales set paid = 0, paid_at = null
          where customer_id = ? and date >= ? and date <= ? and paid = 1
            and not exists (
              select 1 from statements s2
              where s2.type = ? and s2.party_id = ? and s2.id != ?
                and s2.status = 'paid'
                and s2.period_start <= sales.date and s2.period_end >= sales.date
            )
      `).run(stmt.party_id, stmt.period_start, stmt.period_end, stmt.type, stmt.party_id, stmt.id);
    } else {
      db.prepare(`
        update purchases set paid = 0, paid_at = null
          where supplier_id = ? and date >= ? and date <= ? and paid = 1
            and not exists (
              select 1 from statements s2
              where s2.type = ? and s2.party_id = ? and s2.id != ?
                and s2.status = 'paid'
                and s2.period_start <= purchases.date and s2.period_end >= purchases.date
            )
      `).run(stmt.party_id, stmt.period_start, stmt.period_end, stmt.type, stmt.party_id, stmt.id);
    }

    writeAudit(db, { action: 'delete', table: 'statements', recordId: id, before, after: null });

    db.prepare('delete from statements where id = ?').run(id);
  });
}
