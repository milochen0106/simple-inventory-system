// 查詢與統計：總覽、商品歷史、往來明細。
//
// 彙總以 SQL 聚合為主；供應商往來明細需要逐行換算應付台幣（payableTwd），
// 因此一次 join 取回後在 JS 分組（避免 N+1），其餘統計仍在 SQL 聚合。金額皆為整數分。

import { AppError } from '../errors.mjs';
import { detectSeedData } from '../seed.mjs';
import { payableTwd, periodFor, roundHalfUp } from '../../shared/domain.mjs';

function optionalText(value) {
  if (value == null || value === '') return null;
  return String(value);
}

/**
 * 總覽：以帳務期間（每月 26 日至次月 25 日）彙總。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} today 'YYYY-MM-DD'，用來決定所屬帳務期間
 * @returns {{ period:{start,end,label}, purchases:{net:number,count:number}, sales:{net:number,gross:number,count:number}, gross_profit:number, margin:number, receivable:number }}
 */
export function dashboard(db, today) {
  const { start, end, label } = periodFor(today);

  const purchases = db.prepare(`
    select coalesce(sum(subtotal_cny), 0) as net_cny,
           coalesce(sum(total_cost_twd), 0) as net_twd,
           count(*) as count
      from purchases
     where date >= ? and date <= ?
  `).get(start, end);
  const p = { net_cny: Number(purchases.net_cny), net_twd: Number(purchases.net_twd), count: Number(purchases.count) };

  const sales = db.prepare(`
    select coalesce(sum(subtotal_twd), 0) as net,
           coalesce(sum(total_twd), 0) as gross,
           count(*) as count
      from sales
     where date >= ? and date <= ?
  `).get(start, end);
  const s = { net: Number(sales.net), gross: Number(sales.gross), count: Number(sales.count) };

  // 毛利：銷貨未稅淨額 − 該期間內 sale_items 的成本加總。
  const profitRow = db.prepare(`
    select coalesce(sum(si.cost_twd), 0) as cost
      from sale_items si
      join sales s on s.id = si.sale_id
     where s.date >= ? and s.date <= ?
  `).get(start, end);
  const cost = Number(profitRow.cost);

  const grossProfit = s.net - cost;
  const margin = s.net === 0 ? 0 : roundHalfUp((grossProfit / s.net) * 10000) / 100;

  // 應收：期間內尚未收款的銷貨含稅總額。
  const receivableRow = db.prepare(`
    select coalesce(sum(total_twd), 0) as receivable
      from sales
     where date >= ? and date <= ? and paid = 0
  `).get(start, end);
  const receivable = Number(receivableRow.receivable);

  return {
    period: { start, end, label },
    purchases: p,
    sales: s,
    gross_profit: grossProfit,
    margin,
    receivable,
    // D2：總覽頁警示用。無示範資料時 present 為 false。
    demo_seed_warning: detectSeedData(db),
  };
}

/**
 * 商品歷史：進貨單、銷貨單（加權移動平均法）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @returns {{ purchases:object[], sales:object[] }}
 */
export function productHistory(db, id) {
  const product = db.prepare('select * from products where id = ?').get(id);
  if (!product) {
    throw new AppError(`找不到商品（id：${id}）`, 'NOT_FOUND', { id });
  }

  const purchases = db.prepare(`
    select p.date, s.name as supplier_name,
           pi.qty, pi.unit_price_cny, pi.price_unit,
           p.exchange_rate, pi.landed_unit_cost_twd as unit_cost_twd
      from purchase_items pi
      join purchases p on p.id = pi.purchase_id
      join suppliers s on s.id = p.supplier_id
     where pi.product_id = ?
     order by p.date, p.id
  `).all(id);

  const adjustments = db.prepare(`
    select date, qty_delta, unit_cost_twd, reason, note, doc_no
      from inventory_adjustments
     where product_id = ?
     order by date, created_at, id
  `).all(id);

  const sales = db.prepare(`
    select s.date, c.name as customer_name,
           si.qty, si.unit_price_twd, si.price_unit, si.cost_twd,
           si.amount_twd - si.cost_twd as profit_cents
      from sale_items si
      join sales s on s.id = si.sale_id
      join customers c on c.id = s.customer_id
     where si.product_id = ?
     order by s.date, s.id
  `).all(id);

  return {
    purchases: purchases.map((row) => ({
      date: row.date,
      supplier_name: row.supplier_name,
      qty: Number(row.qty),
      unit_price_cny: Number(row.unit_price_cny),
      price_unit: row.price_unit,
      exchange_rate: Number(row.exchange_rate),
      unit_cost_twd: Number(row.unit_cost_twd),
    })),
    sales: sales.map((row) => ({
      date: row.date,
      customer_name: row.customer_name,
      qty: Number(row.qty),
      unit_price_twd: Number(row.unit_price_twd),
      price_unit: row.price_unit,
      cost_twd: Number(row.cost_twd),
      profit_cents: Number(row.profit_cents),
    })),
    adjustments: adjustments.map((row) => ({
      date: row.date,
      qty_delta: Number(row.qty_delta),
      unit_cost_twd: row.unit_cost_twd == null ? null : Number(row.unit_cost_twd),
      reason: row.reason,
      note: row.note,
      doc_no: row.doc_no,
    })),
  };
}

/**
 * 往來明細：單一對象在期間內的所有單據列與合計。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {'customer'|'supplier'} kind
 * @param {number} id
 * @param {{ from?: string, to?: string }} [opts]
 * @returns {{ rows:object[], totals:{net,tax,gross,paid,balance} }}
 */
export function partyLedger(db, kind, id, { from = '', to = '' } = {}) {
  const start = typeof from === 'string' ? from.trim() : '';
  const end = typeof to === 'string' ? to.trim() : '';

  if (kind === 'customer') {
    const where = [];
    const params = [id];
    if (start) { where.push('s.date >= ?'); params.push(start); }
    if (end) { where.push('s.date <= ?'); params.push(end); }

    const rows = db.prepare(`
      select s.doc_no as doc_no, s.date as date,
             s.subtotal_twd as net, s.tax_twd as tax, s.total_twd as gross,
             case when s.paid = 1 then s.total_twd else 0 end as paid
        from sales s
       where s.customer_id = ?
         ${where.length ? 'and ' + where.join(' and ') : ''}
       order by s.date desc, s.id desc
    `).all(...params);

    const totals = rows.reduce(
      (acc, row) => {
        acc.net += Number(row.net);
        acc.tax += Number(row.tax);
        acc.gross += Number(row.gross);
        acc.paid += Number(row.paid);
        return acc;
      },
      { net: 0, tax: 0, gross: 0, paid: 0 },
    );
    totals.balance = totals.gross - totals.paid;

    return {
      rows: rows.map((row) => ({
        doc_no: row.doc_no,
        date: row.date,
        net: Number(row.net),
        tax: Number(row.tax),
        gross: Number(row.gross),
        paid: Number(row.paid),
        currency: 'TWD',
      })),
      totals: { ...totals, currency: 'TWD' },
    };
  }

  if (kind === 'supplier') {
    const where = [];
    const params = [id];
    if (start) { where.push('p.date >= ?'); params.push(start); }
    if (end) { where.push('p.date <= ?'); params.push(end); }

    // 應付台幣 = 逐行 amount_cny × rate 各自換算後加總 + 稅額整張換算一次
    // （不含關稅運費）。一次 join 取回明細後在 JS 分組，不做 N+1。
    const rawRows = db.prepare(`
      select p.id as purchase_id, p.doc_no as doc_no, p.date as date,
             p.subtotal_cny as net, p.tax_cny as tax, p.total_cny as gross,
             p.exchange_rate as rate,
             case when p.paid = 1 then p.total_cny else 0 end as paid,
             pi.amount_cny
        from purchases p
        left join purchase_items pi on pi.purchase_id = p.id
       where p.supplier_id = ?
         ${where.length ? 'and ' + where.join(' and ') : ''}
       order by p.date desc, p.id desc, pi.id
    `).all(...params);

    const docs = new Map();
    for (const row of rawRows) {
      let doc = docs.get(row.purchase_id);
      if (!doc) {
        doc = { header: row, amounts: [] };
        docs.set(row.purchase_id, doc);
      }
      if (row.amount_cny != null) doc.amounts.push(Number(row.amount_cny));
    }

    const rows = [...docs.values()].map(({ header, amounts }) => {
      const tax = Number(header.tax);
      const lineAmountsCny = amounts.length
        ? amounts
        : [Number(header.gross) - tax];
      return {
        doc_no: header.doc_no,
        date: header.date,
        net: Number(header.net),
        tax,
        gross: Number(header.gross),
        rate: Number(header.rate),
        twd: payableTwd({
          lineAmountsCny,
          taxCny: tax,
          rate: Number(header.rate),
        }),
        paid: Number(header.paid),
        currency: 'CNY',
      };
    });

    const totals = rows.reduce(
      (acc, row) => {
        acc.net += row.net;
        acc.tax += row.tax;
        acc.gross += row.gross;
        acc.paid += row.paid;
        return acc;
      },
      { net: 0, tax: 0, gross: 0, paid: 0 },
    );
    totals.balance = totals.gross - totals.paid;

    return { rows, totals: { ...totals, currency: 'CNY' } };
  }

  throw new AppError(
    `往來對象類型「${kind}」不正確，必須是 supplier 或 customer。`,
    'BAD_REQUEST',
    { kind },
  );
}
