// 進貨單：建立、查詢、成本分攤與批次生成。
//
// 核心規則（spec §7.2）：一筆進貨明細 = 一個 stock_lot。
//   subtotal_cny = Σ amount_cny
//   tax_cny      = roundHalfUp(subtotal_cny × tax_rate)
//   total_cny    = subtotal_cny + tax_cny
//   overhead     = 關稅 + 運費 + (tax_in_cost ? roundHalfUp(tax_cny × 匯率) : 0)
//   share        = apportion(各列 amount_cny 權重, overhead)
//   landed_unit_cost_twd = roundHalfUp((amount_cny × 匯率 + share) / qty)
//
// 匯率永遠跟著該筆進貨走，之後匯率變動不會回寫歷史批次成本。
import { AppError } from '../errors.mjs';
import { nextDocNo, nowIso, tx } from '../db.mjs';
import { apportion, lineAmount, roundHalfUp, taxOf } from '../../shared/domain.mjs';
import { getProduct } from './products.mjs';
import { getParty } from './parties.mjs';

const PRICE_UNITS = new Set(['pcs', '100pcs']);

// 與 src/db.mjs 的 parseDate 相同規則；該函式未匯出，這裡內嵌一份。
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function optionalText(value) {
  if (value == null || value === '') return null;
  return String(value);
}

/** 驗證日期為真實存在的 YYYY-MM-DD，回傳正規化字串。 */
function normalizeDate(value) {
  const m = typeof value === 'string' ? DATE_PATTERN.exec(value) : null;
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

function normalizeQty(value, index) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new AppError(
      `第 ${index + 1} 列數量必須大於 0`,
      'BAD_REQUEST',
      { index: index + 1, qty: value },
    );
  }
  return value;
}

function normalizeUnitPrice(value, index) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new AppError(
      `第 ${index + 1} 列單價不可為負`,
      'BAD_REQUEST',
      { index: index + 1, unit_price_cny: value },
    );
  }
  if (!Number.isInteger(value)) {
    throw new AppError(
      `第 ${index + 1} 列單價必須是整數（分）`,
      'BAD_REQUEST',
      { index: index + 1, unit_price_cny: value },
    );
  }
  return value;
}

function normalizePriceUnit(value, index) {
  const unit = value ?? 'pcs';
  if (!PRICE_UNITS.has(unit)) {
    throw new AppError(
      `第 ${index + 1} 列計價單位「${unit}」不正確，必須是 pcs（每個）或 100pcs（每百個）`,
      'BAD_REQUEST',
      { index: index + 1, price_unit: unit },
    );
  }
  return unit;
}

/**
 * 驗證並正規化明細，同時算出每列 amount_cny。
 * 驗證順序：qty → unit_price_cny → price_unit → product_id 存在。
 */
function normalizeItems(db, items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new AppError('至少需要一個品項', 'BAD_REQUEST', { items });
  }

  return items.map((raw, index) => {
    const item = raw ?? {};
    const qty = normalizeQty(item.qty, index);
    const unitPrice = normalizeUnitPrice(item.unit_price_cny, index);
    const priceUnit = normalizePriceUnit(item.price_unit, index);
    const product = getProduct(db, item.product_id);

    return {
      product_id: product.id,
      qty,
      price_unit: priceUnit,
      unit_price_cny: unitPrice,
      amount_cny: lineAmount(qty, unitPrice, priceUnit),
      note: optionalText(item.note),
    };
  });
}

function normalizeExchangeRate(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new AppError('匯率必須大於 0', 'BAD_REQUEST', { exchange_rate: value });
  }
  return value;
}

function normalizeTaxRate(value) {
  const rate = value ?? 0;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) {
    throw new AppError(
      '稅率必須是大於或等於 0 的數字',
      'BAD_REQUEST',
      { tax_rate: value },
    );
  }
  return rate;
}

function normalizeTaxInCost(value) {
  if (value == null) return 0;
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  throw new AppError(
    '「稅額計入成本」必須是 0 或 1',
    'BAD_REQUEST',
    { tax_in_cost: value },
  );
}

function normalizeFee(value, label, field) {
  const cents = value ?? 0;
  if (
    typeof cents !== 'number'
    || !Number.isFinite(cents)
    || !Number.isInteger(cents)
    || cents < 0
  ) {
    throw new AppError(
      `${label}必須是大於或等於 0 的整數（分）`,
      'BAD_REQUEST',
      { [field]: value },
    );
  }
  return cents;
}

/** 由明細與單頭條件算出所有金額，回傳含每列分攤額 shares。 */
function computeTotals(items, {
  exchange_rate: exchangeRate,
  tax_rate: taxRate,
  tax_in_cost: taxInCost,
  customs_duty_twd: customsDuty,
  freight_twd: freight,
}) {
  const subtotalCny = items.reduce((sum, item) => sum + item.amount_cny, 0);
  const taxCny = taxOf(subtotalCny, taxRate);
  const totalCny = subtotalCny + taxCny;

  const taxTwd = taxInCost ? roundHalfUp(taxCny * exchangeRate) : 0;
  const overheadTwd = customsDuty + freight + taxTwd;
  const shares = apportion(
    items.map((item) => ({ amountCny: item.amount_cny })),
    overheadTwd,
  );

  // 總成本以「逐列貨款先四捨五入再加總」計算，與單行成本的組成來源一致。
  const goodsTwd = items.reduce(
    (sum, item) => sum + roundHalfUp(item.amount_cny * exchangeRate),
    0,
  );
  const totalCostTwd = goodsTwd + overheadTwd;

  return {
    subtotal_cny: subtotalCny,
    tax_cny: taxCny,
    total_cny: totalCny,
    total_cost_twd: totalCostTwd,
    shares,
  };
}

/** 逐列寫入 purchase_items 與對應的 stock_lots。 */
function insertItemsAndLots(db, purchaseId, date, items, shares, exchangeRate) {
  const insertItem = db.prepare(
    `insert into purchase_items
       (purchase_id, product_id, qty, price_unit, unit_price_cny, amount_cny, landed_unit_cost_twd, note)
     values (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertLot = db.prepare(
    `insert into stock_lots
       (product_id, purchase_item_id, received_date, qty_in, qty_remaining, unit_cost_twd)
     values (?, ?, ?, ?, ?, ?)`,
  );

  items.forEach((item, index) => {
    const landedUnitCost = roundHalfUp(
      (item.amount_cny * exchangeRate + shares[index]) / item.qty,
    );

    const result = insertItem.run(
      purchaseId,
      item.product_id,
      item.qty,
      item.price_unit,
      item.unit_price_cny,
      item.amount_cny,
      landedUnitCost,
      item.note,
    );

    insertLot.run(
      item.product_id,
      Number(result.lastInsertRowid),
      date,
      item.qty,
      item.qty,
      landedUnitCost,
    );
  });
}

/**
 * 建立進貨單：單頭、明細、批次全部在同一個交易內完成。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} payload
 * @returns {{ id: number, doc_no: string }}
 */
export function createPurchase(db, payload = {}) {
  const data = payload ?? {};

  return tx(db, () => {
    // 驗證順序（brief）：items 非空 → 每列 → 匯率 → 日期。
    const items = normalizeItems(db, data.items);
    const exchangeRate = normalizeExchangeRate(data.exchange_rate);
    const taxRate = normalizeTaxRate(data.tax_rate);
    const taxInCost = normalizeTaxInCost(data.tax_in_cost);
    const customsDuty = normalizeFee(data.customs_duty_twd, '關稅', 'customs_duty_twd');
    const freight = normalizeFee(data.freight_twd, '運費', 'freight_twd');
    const date = normalizeDate(data.date);

    const supplier = getParty(db, 'supplier', data.supplier_id);
    const totals = computeTotals(items, {
      exchange_rate: exchangeRate,
      tax_rate: taxRate,
      tax_in_cost: taxInCost,
      customs_duty_twd: customsDuty,
      freight_twd: freight,
    });

    const paid = supplier.payment_type === 'prepaid' ? 1 : 0;
    const paidAt = paid ? nowIso() : null;
    const docNo = nextDocNo(db, 'purchase', date);
    const at = nowIso();

    const result = db.prepare(
      `insert into purchases
         (doc_no, supplier_id, date, exchange_rate, tax_rate, tax_in_cost,
          subtotal_cny, tax_cny, total_cny, customs_duty_twd, freight_twd,
          total_cost_twd, paid, paid_at, note, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      docNo,
      supplier.id,
      date,
      exchangeRate,
      taxRate,
      taxInCost,
      totals.subtotal_cny,
      totals.tax_cny,
      totals.total_cny,
      customsDuty,
      freight,
      totals.total_cost_twd,
      paid,
      paidAt,
      optionalText(data.note),
      at,
      at,
    );

    const id = Number(result.lastInsertRowid);
    insertItemsAndLots(db, id, date, items, totals.shares, exchangeRate);

    return { id, doc_no: docNo };
  });
}

/**
 * 該供應商最近一筆進貨的匯率，用來在表單自動帶入。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} supplierId
 * @returns {{ rate: number, date: string } | null}
 */
export function lastExchangeRate(db, supplierId) {
  const row = db.prepare(
    `select exchange_rate as rate, date
       from purchases
      where supplier_id = ?
      order by date desc, id desc
      limit 1`,
  ).get(supplierId);

  return row ? { rate: row.rate, date: row.date } : null;
}

/**
 * 列出進貨單，附供應商名稱與品項數。
 * 日期區間為閉區間；空字串代表不篩選。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ from?: string, to?: string, supplier_id?: number|null, q?: string }} [opts]
 */
export function listPurchases(db, {
  from = '',
  to = '',
  supplier_id = null,
  q = '',
} = {}) {
  const where = [];
  const params = [];

  const start = typeof from === 'string' ? from.trim() : '';
  if (start) {
    where.push('p.date >= ?');
    params.push(start);
  }

  const end = typeof to === 'string' ? to.trim() : '';
  if (end) {
    where.push('p.date <= ?');
    params.push(end);
  }

  if (supplier_id != null) {
    where.push('p.supplier_id = ?');
    params.push(supplier_id);
  }

  const keyword = typeof q === 'string' ? q.trim() : '';
  if (keyword) {
    const like = `%${keyword}%`;
    where.push('(p.doc_no like ? or s.name like ? or p.note like ?)');
    params.push(like, like, like);
  }

  const sql = `select p.*, s.name as supplier_name,
      (select count(*) from purchase_items pi where pi.purchase_id = p.id) as item_count
    from purchases p
    join suppliers s on s.id = p.supplier_id
    ${where.length ? `where ${where.join(' and ')}` : ''}
    order by p.date desc, p.id desc`;

  return db.prepare(sql).all(...params);
}

/**
 * 取得完整進貨單：單頭 + 明細（含批次）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @returns {{ header: object, items: object[] }}
 */
export function getPurchase(db, id) {
  const header = db.prepare(
    `select p.*, s.name as supplier_name
       from purchases p
       join suppliers s on s.id = p.supplier_id
      where p.id = ?`,
  ).get(id);

  if (!header) {
    throw new AppError(`找不到進貨單（id：${id}）`, 'NOT_FOUND', { id });
  }

  const rows = db.prepare(
    `select pi.*, pr.name as product_name, pr.spec as product_spec,
            l.qty_in, l.qty_remaining, l.unit_cost_twd as lot_unit_cost_twd
       from purchase_items pi
       join products pr on pr.id = pi.product_id
       left join stock_lots l on l.purchase_item_id = pi.id
      where pi.purchase_id = ?
      order by pi.id`,
  ).all(id);

  const items = rows.map((row) => {
    const { qty_in: qtyIn, qty_remaining: qtyRemaining, lot_unit_cost_twd: unitCostTwd, ...item } = row;
    return {
      ...item,
      lot: {
        qty_in: qtyIn,
        qty_remaining: qtyRemaining,
        unit_cost_twd: unitCostTwd,
      },
    };
  });

  return { header, items };
}
