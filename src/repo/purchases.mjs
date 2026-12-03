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
import { nextDocNo, nowIso, tx, writeAudit } from '../db.mjs';
import {
  apportion, fmtQty, lineAmount, roundHalfUp, taxOf,
} from '../../shared/domain.mjs';
import { getProduct } from './products.mjs';
import { getParty } from './parties.mjs';
import { assertPeriodUnlocked } from './statements.mjs';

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

    // Task 8：期間鎖定（同類型＋同對象，issued/paid 皆鎖定）。
    assertPeriodUnlocked(db, 'supplier', supplier.id, date);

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

function pickValue(data, key, fallback) {
  return data[key] === undefined ? fallback : data[key];
}

function normalizePaid(value) {
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  throw new AppError('「已付款」必須是 0 或 1', 'BAD_REQUEST', { paid: value });
}

/**
 * 把單頭成本條件與明細正規化成固定順序的 JSON 字串，用來比對
 * 「這次更新有沒有動到成本」；keys 固定、明細依原順序，不比物件 key 順序。
 */
function purchaseCostShape({
  date,
  exchange_rate: exchangeRate,
  tax_rate: taxRate,
  tax_in_cost: taxInCost,
  customs_duty_twd: customsDuty,
  freight_twd: freight,
  items,
}) {
  return JSON.stringify({
    date,
    exchange_rate: exchangeRate,
    tax_rate: taxRate,
    tax_in_cost: taxInCost,
    customs_duty_twd: customsDuty,
    freight_twd: freight,
    items: items.map((item) => [
      item.product_id,
      item.qty,
      item.price_unit,
      item.unit_price_cny,
      item.amount_cny,
      item.note ?? null,
    ]),
  });
}

/**
 * 批次是否還能修改成本。只要任一 batch 的 qty_remaining < qty_in，
 * 代表貨已被銷貨單吃掉，成本不可再變動（spec §7.3）。
 *
 * 這裡刻意先自己擋，而不是讓 sale_allocations 的 ON DELETE RESTRICT
 * 丟出原文的 SQLite 外鍵錯誤，使用者才看得到繁中說明。
 *
 * Task 8 的月結鎖定檢查之後會加在這個函式裡。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 */
export function assertPurchaseMutable(db, id) {
  const header = db.prepare('select id from purchases where id = ?').get(id);
  if (!header) {
    throw new AppError(`找不到進貨單（id：${id}）`, 'NOT_FOUND', { id });
  }

  const lots = db.prepare(
    `select l.qty_in, l.qty_remaining
       from stock_lots l
       join purchase_items pi on pi.id = l.purchase_item_id
      where pi.purchase_id = ?`,
  ).all(id);

  let soldQty = 0;
  for (const lot of lots) {
    const qtyIn = Number(lot.qty_in);
    const qtyRemaining = Number(lot.qty_remaining);
    if (qtyRemaining < qtyIn) soldQty += qtyIn - qtyRemaining;
  }

  if (soldQty > 0) {
    throw new AppError(
      `此進貨批次的貨已售出 ${fmtQty(soldQty)} 個，無法修改成本。如需更正，請先處理相關銷貨單`,
      'CONFLICT',
      { id, sold_qty: soldQty },
    );
  }
}

/**
 * 編輯進貨單（部分更新：未提供的欄位沿用原值）。
 *
 * note / paid / paid_at / supplier_id 永遠可改；成本相關欄位
 * （items、date、exchange_rate、tax_rate、tax_in_cost、customs_duty_twd、
 * freight_twd）只在所有批次都還沒售出時可改。
 *
 * 成本有變時：先 assertPurchaseMutable → 刪舊 purchase_items（CASCADE 帶走
 * stock_lots）→ 依新內容重建 → 更新單頭。因為成本一旦被銷貨吃過就擋下，
 * 這裡不需要、也不會碰 sale_allocations。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {object} payload
 */
export function updatePurchase(db, id, payload = {}) {
  const data = payload ?? {};

  return tx(db, () => {
    const current = getPurchase(db, id);
    const header = current.header;

    const merged = {
      supplier_id: pickValue(data, 'supplier_id', header.supplier_id),
      date: pickValue(data, 'date', header.date),
      exchange_rate: pickValue(data, 'exchange_rate', header.exchange_rate),
      tax_rate: pickValue(data, 'tax_rate', header.tax_rate),
      tax_in_cost: pickValue(data, 'tax_in_cost', header.tax_in_cost),
      customs_duty_twd: pickValue(data, 'customs_duty_twd', header.customs_duty_twd),
      freight_twd: pickValue(data, 'freight_twd', header.freight_twd),
      note: pickValue(data, 'note', header.note),
      paid: pickValue(data, 'paid', header.paid),
      items: pickValue(
        data,
        'items',
        current.items.map((item) => ({
          product_id: item.product_id,
          qty: item.qty,
          price_unit: item.price_unit,
          unit_price_cny: item.unit_price_cny,
          note: item.note,
        })),
      ),
    };

    const items = normalizeItems(db, merged.items);
    const exchangeRate = normalizeExchangeRate(merged.exchange_rate);
    const taxRate = normalizeTaxRate(merged.tax_rate);
    const taxInCost = normalizeTaxInCost(merged.tax_in_cost);
    const customsDuty = normalizeFee(merged.customs_duty_twd, '關稅', 'customs_duty_twd');
    const freight = normalizeFee(merged.freight_twd, '運費', 'freight_twd');
    const date = normalizeDate(merged.date);
    const supplier = getParty(db, 'supplier', merged.supplier_id);
    const paid = normalizePaid(merged.paid);

    // Task 8：期間鎖定（舊日期永遠檢查；新日期或供應商變動時再檢查一次）。
    assertPeriodUnlocked(db, 'supplier', header.supplier_id, header.date);
    if (
      merged.supplier_id !== header.supplier_id || date !== header.date
    ) {
      assertPeriodUnlocked(db, 'supplier', merged.supplier_id, date);
    }

    const nextCostShape = purchaseCostShape({
      date,
      exchange_rate: exchangeRate,
      tax_rate: taxRate,
      tax_in_cost: taxInCost,
      customs_duty_twd: customsDuty,
      freight_twd: freight,
      items,
    });
    const currentCostShape = purchaseCostShape({
      date: header.date,
      exchange_rate: header.exchange_rate,
      tax_rate: header.tax_rate,
      tax_in_cost: header.tax_in_cost,
      customs_duty_twd: header.customs_duty_twd,
      freight_twd: header.freight_twd,
      items: current.items,
    });
    const costChanged = nextCostShape !== currentCostShape;

    if (costChanged) {
      assertPurchaseMutable(db, id);
    }

    const totals = computeTotals(items, {
      exchange_rate: exchangeRate,
      tax_rate: taxRate,
      tax_in_cost: taxInCost,
      customs_duty_twd: customsDuty,
      freight_twd: freight,
    });

    let paidAt;
    if (data.paid_at !== undefined) {
      paidAt = optionalText(data.paid_at);
    } else if (paid !== Number(header.paid)) {
      paidAt = paid ? nowIso() : null;
    } else {
      paidAt = header.paid_at;
    }

    db.prepare(
      `update purchases
          set supplier_id = ?, date = ?, exchange_rate = ?, tax_rate = ?,
              tax_in_cost = ?, subtotal_cny = ?, tax_cny = ?, total_cny = ?,
              customs_duty_twd = ?, freight_twd = ?, total_cost_twd = ?,
              paid = ?, paid_at = ?, note = ?, updated_at = ?
        where id = ?`,
    ).run(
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
      optionalText(merged.note),
      nowIso(),
      id,
    );

    if (costChanged) {
      // purchase_items 的 CASCADE 會一起刪掉 stock_lots；此處不可能有
      // sale_allocations 指向這些批次（有的話 assertPurchaseMutable 已擋下）。
      db.prepare('delete from purchase_items where purchase_id = ?').run(id);
      insertItemsAndLots(db, id, date, items, totals.shares, exchangeRate);
    }
  });
}

/**
 * 刪除進貨單。批次已被售出時拒絕（成本已寫進銷貨紀錄，不能消失）。
 *
 * 刪除前先把整份單據（單頭 + 明細含批次）寫進 audit_log 的 before，
 * 之後才刪 purchases，由 CASCADE 帶走 purchase_items 與 stock_lots。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 */
export function deletePurchase(db, id) {
  return tx(db, () => {
    const before = getPurchase(db, id);

    // Task 8：期間鎖定（刪除時檢查單據所在日期）。
    assertPeriodUnlocked(db, 'supplier', before.header.supplier_id, before.header.date);

    assertPurchaseMutable(db, id);

    writeAudit(db, {
      action: 'delete',
      table: 'purchases',
      recordId: id,
      before,
      after: null,
    });

    db.prepare('delete from purchases where id = ?').run(id);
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
