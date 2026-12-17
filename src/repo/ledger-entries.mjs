// L3：往來逐筆流水（對帳單與 partyLedger 共用）。
//
// 勾稽恆等式：期初餘額 ＋ 本期單據（含稅）－ 本期退貨（含稅）
//            － 本期收／付款（不含退貨沖抵付款）＋ 本期退款 ＝ 期末餘額。
// 退貨沖抵在原單建立的付款紀錄（returns.offset_payment_id）不另列，
// 否則與退貨列重複扣減；退款結算的退貨以「退款」列加回，
// 使已付清後退款的餘額回到 0。期初餘額以同恆等式計算期間前全部交易。

const CONFIG = {
  customer: {
    docTable: 'sales', partyColumn: 'customer_id', docType: 'sale',
    returnType: 'sales_return', docLabel: '銷貨', paymentLabel: '收款',
  },
  supplier: {
    docTable: 'purchases', partyColumn: 'supplier_id', docType: 'purchase',
    returnType: 'purchase_return', docLabel: '進貨', paymentLabel: '付款',
  },
};

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {'customer'|'supplier'} kind
 * @param {number} partyId
 * @param {{ start?: string|null, end?: string|null }} range
 *   start 為 null 表示自始（期初 0）；end 為 null 表示不限迄日。
 * @returns {{ opening_balance:number, closing_balance:number, entries:object[],
 *             totals:{ docs_gross:number, returns_gross:number,
 *                      payments_total:number, refunds_total:number } }}
 *   entries 首列為期初餘額列，其後逐筆（日期升冪，同日單據→退貨→退款→收付款），
 *   每列含 signed amount（增加為正）與 running balance。
 */
export function partyEntries(db, kind, partyId, { start = null, end = null } = {}) {
  const cfg = CONFIG[kind];
  if (!cfg) throw new Error(`partyEntries kind 不正確：${kind}`);

  // 中-10：日期範圍下推 SQL；期初餘額以聚合計算，不再載入該對象全部歷史
  // 於 JS 逐筆加總（多年單據量下線性膨脹）。恆等式與逐筆列定義不變：
  // 期初 = 期間前單據 − 退貨 + 退款 − 收付款（不含退貨沖抵）+ 跳票回沖。
  let opening = 0;
  if (start) {
    const docSum = db.prepare(
      `select coalesce(sum(total_twd), 0) as v from ${cfg.docTable}
        where ${cfg.partyColumn} = ? and date < ?`,
    ).get(partyId, start).v;
    const retSum = db.prepare(
      `select coalesce(sum(total_twd), 0) as v,
              coalesce(sum(case when settlement = 'refund' then total_twd else 0 end), 0) as refund
         from returns where type = ? and party_id = ? and date < ?`,
    ).get(cfg.returnType, partyId, start);
    const paySum = db.prepare(
      `select coalesce(sum(p.amount_twd), 0) as v from payments p
         join ${cfg.docTable} d on d.id = p.doc_id
        where p.doc_type = ? and d.${cfg.partyColumn} = ? and p.paid_date < ?
          and p.id not in (select offset_payment_id from returns where offset_payment_id is not null)`,
    ).get(cfg.docType, partyId, start).v;
    const bounceSum = db.prepare(
      `select coalesce(sum(p.amount_twd), 0) as v from payments p
         join ${cfg.docTable} d on d.id = p.doc_id
        where p.doc_type = ? and d.${cfg.partyColumn} = ? and p.check_bounced = 1
          and coalesce(p.check_bounced_at, p.paid_date) < ?
          and p.id not in (select offset_payment_id from returns where offset_payment_id is not null)`,
    ).get(cfg.docType, partyId, start).v;
    opening = Number(docSum) - Number(retSum.v) + Number(retSum.refund)
      - Number(paySum) + Number(bounceSum);
  }

  const range = (column) => {
    const clauses = [];
    const params = [];
    if (start) { clauses.push(`${column} >= ?`); params.push(start); }
    if (end) { clauses.push(`${column} <= ?`); params.push(end); }
    return { sql: clauses.length ? ` and ${clauses.join(' and ')}` : '', params };
  };
  const docRange = range('date');
  const docs = db.prepare(`
    select id, doc_no, date, subtotal_twd, tax_twd, total_twd
      from ${cfg.docTable}
     where ${cfg.partyColumn} = ?${docRange.sql}
     order by date, id
  `).all(partyId, ...docRange.params);
  const returns = db.prepare(`
    select id, doc_no, date, subtotal_twd, tax_twd, total_twd, settlement,
           pending_amount_twd, allowance_no, original_doc_id
      from returns
     where type = ? and party_id = ?${docRange.sql}
     order by date, id
  `).all(cfg.returnType, partyId, ...docRange.params);
  // 收付款列以 paid_date 歸屬；跳票回沖列以跳票日歸屬，兩者任一落在期間內
  // 都須載入（原付款日在期間前、跳票在期間內者，僅回沖列入本期）。
  const payRangeClauses = [];
  const payParams = [];
  if (start && end) {
    payRangeClauses.push(`((p.paid_date >= ? and p.paid_date <= ?)
      or (p.check_bounced = 1 and coalesce(p.check_bounced_at, p.paid_date) >= ?
          and coalesce(p.check_bounced_at, p.paid_date) <= ?))`);
    payParams.push(start, end, start, end);
  } else if (start) {
    payRangeClauses.push(`(p.paid_date >= ?
      or (p.check_bounced = 1 and coalesce(p.check_bounced_at, p.paid_date) >= ?))`);
    payParams.push(start, start);
  } else if (end) {
    payRangeClauses.push(`(p.paid_date <= ?
      or (p.check_bounced = 1 and coalesce(p.check_bounced_at, p.paid_date) <= ?))`);
    payParams.push(end, end);
  }
  const payments = db.prepare(`
    select p.id, p.doc_id, p.amount_twd, p.paid_date, p.method, p.note, d.doc_no,
           p.check_no, p.check_bounced, p.check_bounced_at
      from payments p
      join ${cfg.docTable} d on d.id = p.doc_id
     where p.doc_type = ? and d.${cfg.partyColumn} = ?
       and p.id not in (select offset_payment_id from returns where offset_payment_id is not null)
       ${payRangeClauses.length ? `and ${payRangeClauses.join(' and ')}` : ''}
     order by p.paid_date, p.id
  `).all(cfg.docType, partyId, ...payParams);

  const raw = [];
  for (const doc of docs) {
    raw.push({
      date: doc.date, order: 0, id: doc.id, type: cfg.docType,
      label: cfg.docLabel, doc_no: doc.doc_no,
      net: Number(doc.subtotal_twd), tax: Number(doc.tax_twd),
      amount: Number(doc.total_twd),
    });
  }
  for (const ret of returns) {
    raw.push({
      date: ret.date, order: 1, id: ret.id, type: 'return',
      label: kind === 'customer' ? '銷貨退貨' : '進貨退貨', doc_no: ret.doc_no,
      net: -Number(ret.subtotal_twd), tax: -Number(ret.tax_twd),
      amount: -Number(ret.total_twd),
      settlement: ret.settlement,
      pending_amount_twd: Number(ret.pending_amount_twd ?? 0),
      allowance_no: ret.allowance_no ?? null,
    });
    if (ret.settlement === 'refund') {
      raw.push({
        date: ret.date, order: 2, id: ret.id, type: 'refund',
        label: kind === 'customer' ? '退款' : '退貨退款收回', doc_no: ret.doc_no,
        net: null, tax: null, amount: Number(ret.total_twd),
      });
    }
  }
  for (const pay of payments) {
    raw.push({
      date: pay.paid_date, order: 3, id: pay.id, type: 'payment',
      label: cfg.paymentLabel, doc_no: pay.doc_no,
      net: null, tax: null, amount: -Number(pay.amount_twd),
      method: pay.method ?? null, note: pay.note ?? null,
      check_bounced: Number(pay.check_bounced ?? 0),
    });
    // N-1：跳票回沖列（跳票日加回餘額），與原收款列淨額為零、留痕可追。
    if (Number(pay.check_bounced ?? 0) === 1) {
      raw.push({
        date: pay.check_bounced_at ?? pay.paid_date, order: 4, id: pay.id,
        type: 'check_bounced', label: '支票跳票回沖', doc_no: pay.doc_no,
        net: null, tax: null, amount: Number(pay.amount_twd),
        method: pay.method ?? null,
        note: pay.check_no ? `支票 ${pay.check_no} 跳票` : '支票跳票',
      });
    }
  }
  raw.sort((a, b) => a.date.localeCompare(b.date) || a.order - b.order || a.id - b.id);

  const period = raw.filter((entry) => (!start || entry.date >= start)
    && (!end || entry.date <= end));

  let balance = opening;
  const entries = [{
    date: start, type: 'opening', label: '期初餘額', doc_no: null,
    net: null, tax: null, amount: opening, balance,
  }];
  const totals = { docs_gross: 0, returns_gross: 0, payments_total: 0, refunds_total: 0 };
  for (const entry of period) {
    balance += entry.amount;
    if (entry.type === cfg.docType) totals.docs_gross += entry.amount;
    else if (entry.type === 'return') totals.returns_gross += -entry.amount;
    else if (entry.type === 'payment') totals.payments_total += -entry.amount;
    else if (entry.type === 'check_bounced') totals.payments_total -= entry.amount;
    else if (entry.type === 'refund') totals.refunds_total += entry.amount;
    const { order, ...rest } = entry;
    entries.push({ ...rest, balance });
  }

  return { opening_balance: opening, closing_balance: balance, entries, totals };
}
