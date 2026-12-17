// 查詢與統計：總覽、商品歷史、往來明細。
//
// 彙總以 SQL 聚合為主，金額皆為台幣整數分。

import { AppError } from '../errors.mjs';
import { detectSeedData } from '../seed.mjs';
import { periodFor, roundHalfUp } from '../../shared/domain.mjs';
import { partyEntries } from './ledger-entries.mjs';
import { getPeriodClose } from './controls.mjs';
import { notesSummary } from './payments.mjs';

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

  // 期間退貨彙總（Batch1 B組）：總覽進/銷/毛利一律扣退貨後的淨額口徑，
  // 退貨以退貨單日期歸屬期間（與銷貨/進貨單日期歸屬一致）。
  const returnsAgg = db.prepare(`
    select
      coalesce(sum(case when type = 'sales_return' then subtotal_twd else 0 end), 0) as sr_net,
      coalesce(sum(case when type = 'sales_return' then total_twd else 0 end), 0) as sr_gross,
      coalesce(sum(case when type = 'sales_return' then cost_twd else 0 end), 0) as sr_cost,
      coalesce(sum(case when type = 'purchase_return' then subtotal_twd else 0 end), 0) as pr_net,
      coalesce(sum(case when type = 'purchase_return' then cost_twd else 0 end), 0) as pr_cost
      from returns
     where date >= ? and date <= ?
  `).get(start, end);

  const purchases = db.prepare(`
    select coalesce(sum(subtotal_twd), 0) as net,
           coalesce(sum(total_cost_twd), 0) as net_twd,
           count(*) as count
      from purchases
     where date >= ? and date <= ?
  `).get(start, end);
  const p = {
    // net：進貨未稅扣進貨退貨未稅；net_twd：到岸總成本扣進退成本快照。
    net: Number(purchases.net) - Number(returnsAgg.pr_net),
    net_twd: Number(purchases.net_twd) - Number(returnsAgg.pr_cost),
    count: Number(purchases.count),
  };

  const sales = db.prepare(`
    select coalesce(sum(subtotal_twd), 0) as net,
           coalesce(sum(total_twd), 0) as gross,
           count(*) as count
      from sales
     where date >= ? and date <= ?
  `).get(start, end);
  const s = {
    net: Number(sales.net) - Number(returnsAgg.sr_net),
    gross: Number(sales.gross) - Number(returnsAgg.sr_gross),
    count: Number(sales.count),
  };

  // 毛利：（銷貨未稅 − 銷退未稅）−（銷貨成本 − 銷退成本快照）。
  const profitRow = db.prepare(`
    select coalesce(sum(si.cost_twd), 0) as cost
      from sale_items si
      join sales s on s.id = si.sale_id
     where s.date >= ? and s.date <= ?
  `).get(start, end);
  const cost = Number(profitRow.cost) - Number(returnsAgg.sr_cost);

  const grossProfit = s.net - cost;
  const margin = s.net === 0 ? 0 : roundHalfUp((grossProfit / s.net) * 10000) / 100;

  // 應收：期間內尚未收款的銷貨含稅總額。
  const receivableRow = db.prepare(`
    select coalesce(sum(total_twd - paid_amount_twd), 0) as receivable
      from sales
     where date >= ? and date <= ? and total_twd - paid_amount_twd > 0
  `).get(start, end);
  const receivable = Number(receivableRow.receivable);

  // L6：全部未收（不限期間），供總覽卡片與本期數字並列，避免誤讀。
  const receivableAllRow = db.prepare(`
    select coalesce(sum(total_twd - paid_amount_twd), 0) as receivable
      from sales
     where total_twd - paid_amount_twd > 0
  `).get();
  const receivableAll = Number(receivableAllRow.receivable);

  // N-1 分列：應收帳款（上列 receivable）與應收票據（未兌現支票）分開，
  // 總曝險 = 兩者合計；逾期未兌現另列警示。本期票據以銷貨單日期歸屬期間。
  const notesPeriodRow = db.prepare(`
    select coalesce(sum(p.amount_twd), 0) as notes_twd,
           coalesce(sum(case when p.check_due_date is not null and p.check_due_date < ?
                             then p.amount_twd else 0 end), 0) as notes_overdue_twd
      from payments p
      join sales d on d.id = p.doc_id
     where p.doc_type = 'sale' and p.method = 'check'
       and p.check_cleared = 0 and p.check_bounced = 0
       and d.date >= ? and d.date <= ?`).get(today, start, end);
  const notesReceivable = Number(notesPeriodRow.notes_twd ?? 0);
  const notesAll = notesSummary(db, 'sale', { today });

  // D9-6：期間退貨金額與待處理（待退款）總額。
  const returnsRow = db.prepare(`
    select
      coalesce(sum(case when type = 'sales_return' then total_twd else 0 end), 0) as sales_return_total,
      coalesce(sum(case when type = 'purchase_return' then total_twd else 0 end), 0) as purchase_return_total,
      coalesce(sum(pending_amount_twd), 0) as pending_total,
      count(*) as count
      from returns
     where date >= ? and date <= ?
  `).get(start, end);

  return {
    period: { start, end, label },
    purchases: p,
    sales: s,
    gross_profit: grossProfit,
    margin,
    receivable,
    notes_receivable: notesReceivable,
    notes_overdue: Number(notesPeriodRow.notes_overdue_twd ?? 0),
    exposure: receivable + notesReceivable,
    receivable_all: receivableAll,
    notes_receivable_all: notesAll.notes_twd,
    notes_overdue_all: notesAll.notes_overdue_twd,
    notes_overdue_count_all: notesAll.notes_overdue_count,
    exposure_all: receivableAll + notesAll.notes_twd,
    returns: {
      sales_return_total: Number(returnsRow.sales_return_total),
      purchase_return_total: Number(returnsRow.purchase_return_total),
      pending_total: Number(returnsRow.pending_total),
      count: Number(returnsRow.count),
    },
    // D2：總覽頁警示用。無示範資料時 present 為 false。
    demo_seed_warning: detectSeedData(db),
    // F1：總覽顯示目前關帳狀態。
    period_close: getPeriodClose(db),
    // M3：信用額度總覽（超額客戶、逾期未收合計；reader 由路由遮蔽）。
    credit: creditOverview(db, today),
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
           pi.qty, pi.unit_price_twd, pi.price_unit,
           pi.landed_unit_cost_milli as unit_cost_milli
      from purchase_items pi
      join purchases p on p.id = pi.purchase_id
      join suppliers s on s.id = p.supplier_id
     where pi.product_id = ?
     order by p.date, p.id
  `).all(id);

  const adjustments = db.prepare(`
    select date, qty_delta, unit_cost_milli, reason, note, doc_no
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

  // 低12 set 語意：sales 僅直接明細（set 商品為組、part 為個）；
  // component_sales 補齊經 set 組成出貨——part 視角為「經哪些 set 出貨」，
  // set 視角為「組成零件實際出貨量/成本」，避免誤讀 part 銷量或 set 零件用量。
  const componentSales = product.product_type === 'set'
    ? db.prepare(`
        select s.date, c.name as customer_name, s.doc_no,
               si.qty as set_qty, sic.qty_per_set,
               cp.name as component_name, sic.component_product_id,
               sic.cost_twd, sic.unit_cost_milli
          from sale_item_components sic
          join sale_items si on si.id = sic.sale_item_id
          join sales s on s.id = si.sale_id
          join customers c on c.id = s.customer_id
          join products cp on cp.id = sic.component_product_id
         where si.product_id = ?
         order by s.date, s.id, sic.id
      `).all(id)
    : db.prepare(`
        select s.date, c.name as customer_name, s.doc_no,
               si.qty as set_qty, sic.qty_per_set,
               sp.name as set_product_name, si.product_id as set_product_id,
               sic.cost_twd, sic.unit_cost_milli
          from sale_item_components sic
          join sale_items si on si.id = sic.sale_item_id
          join sales s on s.id = si.sale_id
          join customers c on c.id = s.customer_id
          join products sp on sp.id = si.product_id
         where sic.component_product_id = ?
         order by s.date, s.id, sic.id
      `).all(id);

  return {
    product_type: product.product_type,
    semantics_note: product.product_type === 'set'
      ? 'sales 為 set 組數；component_sales 為組成零件實際出貨量與成本。'
      : 'sales 為零件直接銷貨；component_sales 為經 set 組成出貨的數量與成本，兩者合計為總出貨。',
    component_sales: componentSales.map((row) => ({
      date: row.date,
      doc_no: row.doc_no,
      customer_name: row.customer_name,
      set_qty: Number(row.set_qty),
      qty_per_set: Number(row.qty_per_set),
      // 出貨量 = 組數 × 每組用量（千分位整數運算後轉回數量）。
      qty: (Math.round(Number(row.set_qty) * 1000)
        * Math.round(Number(row.qty_per_set) * 1000) / 1000) / 1000,
      ...(row.component_name ? {
        component_name: row.component_name,
        component_product_id: Number(row.component_product_id),
      } : {}),
      ...(row.set_product_name ? {
        set_product_name: row.set_product_name,
        set_product_id: Number(row.set_product_id),
      } : {}),
      cost_twd: Number(row.cost_twd),
      unit_cost_milli: Number(row.unit_cost_milli),
    })),
    purchases: purchases.map((row) => ({
      date: row.date,
      supplier_name: row.supplier_name,
      qty: Number(row.qty),
      unit_price_twd: Number(row.unit_price_twd),
      price_unit: row.price_unit,
      unit_cost_milli: Number(row.unit_cost_milli),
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
      unit_cost_milli: row.unit_cost_milli == null ? null : Number(row.unit_cost_milli),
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
             s.paid_amount_twd as paid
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

    // L3：逐筆流水（含期初餘額）；rows/totals.balance 維持既有單據列語意。
    const flow = partyEntries(db, 'customer', id, { start: start || null, end: end || null });
    // N-1：應收票據（未兌現）分列，總曝險 = 應收帳款餘額 + 票據。
    const notes = notesSummary(db, 'sale', { partyId: id }).by_party.get(id);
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
      entries: flow.entries,
      totals: {
        ...totals, currency: 'TWD',
        opening_balance: flow.opening_balance,
        closing_balance: flow.closing_balance,
        payments_total: flow.totals.payments_total,
        returns_gross: flow.totals.returns_gross,
        refunds_total: flow.totals.refunds_total,
        notes_twd: notes?.notes_twd ?? 0,
        notes_overdue_twd: notes?.notes_overdue_twd ?? 0,
        exposure_twd: totals.balance + (notes?.notes_twd ?? 0),
      },
    };
  }

  if (kind === 'supplier') {
    const where = [];
    const params = [id];
    if (start) { where.push('p.date >= ?'); params.push(start); }
    if (end) { where.push('p.date <= ?'); params.push(end); }

    const rawRows = db.prepare(`
      select p.doc_no as doc_no, p.date as date,
             p.subtotal_twd as net, p.tax_twd as tax, p.total_twd as gross,
             p.paid_amount_twd as paid
        from purchases p
       where p.supplier_id = ?
         ${where.length ? 'and ' + where.join(' and ') : ''}
       order by p.date desc, p.id desc
    `).all(...params);

    const rows = rawRows.map((header) => ({
      doc_no: header.doc_no,
      date: header.date,
      net: Number(header.net),
      tax: Number(header.tax),
      gross: Number(header.gross),
      twd: Number(header.gross),
      paid: Number(header.paid),
      currency: 'TWD',
    }));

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

    const flow = partyEntries(db, 'supplier', id, { start: start || null, end: end || null });
    const notes = notesSummary(db, 'purchase', { partyId: id }).by_party.get(id);
    return {
      rows,
      entries: flow.entries,
      totals: {
        ...totals, currency: 'TWD',
        opening_balance: flow.opening_balance,
        closing_balance: flow.closing_balance,
        payments_total: flow.totals.payments_total,
        returns_gross: flow.totals.returns_gross,
        refunds_total: flow.totals.refunds_total,
        notes_twd: notes?.notes_twd ?? 0,
        notes_overdue_twd: notes?.notes_overdue_twd ?? 0,
        exposure_twd: totals.balance + (notes?.notes_twd ?? 0),
      },
    };
  }

  throw new AppError(
    `往來對象類型「${kind}」不正確，必須是 supplier 或 customer。`,
    'BAD_REQUEST',
    { kind },
  );
}

/**
 * M3 信用總覽：設有額度客戶的使用情形＋全體逾期未收。
 * over_limit_customers 僅列未收 > 額度者；overdue 為全部客戶逾期未收合計。
 */
export function creditOverview(db, today) {
  const rows = db.prepare(`
    select c.id, c.name, c.credit_limit_twd,
           coalesce(sum(case when s.total_twd - s.paid_amount_twd > 0
                             then s.total_twd - s.paid_amount_twd else 0 end), 0) as unpaid_twd,
           coalesce(sum(case when s.due_date is not null and s.due_date < ?
                              and s.total_twd - s.paid_amount_twd > 0
                             then s.total_twd - s.paid_amount_twd else 0 end), 0) as overdue_twd
      from customers c
      left join sales s on s.customer_id = c.id
     group by c.id
    having unpaid_twd > 0 or c.credit_limit_twd is not null
     order by overdue_twd desc, unpaid_twd desc`).all(today);
  // N-1：信用使用以總曝險（應收帳款＋應收票據未兌現）計，逾期未兌現另列。
  const notes = notesSummary(db, 'sale', { today });
  const seen = new Set(rows.map((row) => row.id));
  for (const partyId of notes.by_party.keys()) {
    if (seen.has(partyId)) continue;
    const party = db.prepare('select id, name, credit_limit_twd from customers where id = ?').get(partyId);
    if (party) rows.push({ ...party, unpaid_twd: 0, overdue_twd: 0 });
  }
  const customers = rows.map((row) => {
    const limit = row.credit_limit_twd == null ? null : Number(row.credit_limit_twd);
    const unpaid = Number(row.unpaid_twd);
    const note = notes.by_party.get(row.id);
    const notesReceivable = note?.notes_twd ?? 0;
    const exposure = unpaid + notesReceivable;
    return {
      customer_id: row.id,
      customer_name: row.name,
      credit_limit_twd: limit,
      unpaid_twd: unpaid,
      notes_receivable_twd: notesReceivable,
      exposure_twd: exposure,
      overdue_twd: Number(row.overdue_twd),
      overdue_notes_twd: note?.notes_overdue_twd ?? 0,
      usage_ratio: limit && limit > 0 ? Math.round((exposure / limit) * 10000) / 10000 : null,
      over_twd: limit && limit > 0 ? Math.max(0, exposure - limit) : 0,
    };
  });
  return {
    today,
    overdue_total_twd: customers.reduce((sum, c) => sum + c.overdue_twd, 0),
    overdue_notes_total_twd: customers.reduce((sum, c) => sum + c.overdue_notes_twd, 0),
    notes_receivable_total_twd: notes.notes_twd,
    over_limit_count: customers.filter((c) => c.over_twd > 0).length,
    customers: customers.filter(
      (c) => c.over_twd > 0 || c.overdue_twd > 0 || c.overdue_notes_twd > 0,
    ),
  };
}
