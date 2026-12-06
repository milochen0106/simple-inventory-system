// 進貨單：建立、查詢、成本分攤與移動平均入庫。
//
// 核心規則：一筆進貨明細更新商品 stock_qty / avg_cost_twd（加權移動平均）。
//   subtotal_cny = Σ amount_cny
//   tax_cny      = taxOf(subtotal_cny, tax_rate)            （BigInt 有理數）
//   total_cny    = subtotal_cny + tax_cny
//   overhead     = 關稅 + 運費 + (tax_in_cost ? mulHalfUp(tax_cny, 匯率) : 0)
//   share        = apportion(各列 amount_cny 權重, overhead)
//   landed_unit_cost_twd = divHalfUp(mulHalfUp(amount_cny, 匯率) + share, qty)
//
// 匯率永遠跟著該筆進貨走，之後匯率變動不會回寫歷史成本。
import { AppError } from '../errors.mjs';
import { nextDocNo, nowIso, tx, writeAudit } from '../db.mjs';
import {
  apportion, decimalPlaces, divHalfUp, lineAmount, mulHalfUp, taxOf,
} from '../../shared/domain.mjs';
import { getProduct } from './products.mjs';
import { getParty } from './parties.mjs';
import { assertPeriodUnlocked } from './statements.mjs';
import { rebuildInventory } from './inventory.mjs';

const PRICE_UNITS = new Set(['pcs', 'set', '100pcs']);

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
  if (decimalPlaces(value) > 3) {
    throw new AppError(
      `第 ${index + 1} 列數量最多只能有 3 位小數`,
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

  const taxTwd = taxInCost ? mulHalfUp(taxCny, exchangeRate) : 0;
  const overheadTwd = customsDuty + freight + taxTwd;
  const shares = apportion(
    items.map((item) => ({ amountCny: item.amount_cny })),
    overheadTwd,
  );

  // 總成本以「逐列貨款先四捨五入再加總」計算，與單行成本的組成來源一致。
  const goodsTwd = items.reduce(
    (sum, item) => sum + mulHalfUp(item.amount_cny, exchangeRate),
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

/** 逐列寫入 purchase_items；商品庫存/成本由 rebuildInventory 統一重算。 */
function insertItemsAndApplyStock(db, purchaseId, items, shares, exchangeRate) {
  const insertItem = db.prepare(
    `insert into purchase_items
       (purchase_id, product_id, qty, price_unit, unit_price_cny, amount_cny, landed_unit_cost_twd, note)
     values (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  items.forEach((item, index) => {
    const landedUnitCost = divHalfUp(
      mulHalfUp(item.amount_cny, exchangeRate) + shares[index], item.qty,
    );

    insertItem.run(
      purchaseId,
      item.product_id,
      item.qty,
      item.price_unit,
      item.unit_price_cny,
      item.amount_cny,
      landedUnitCost,
      item.note,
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
         (doc_no, source_doc_no, supplier_id, date, exchange_rate, tax_rate, tax_in_cost,
          subtotal_cny, tax_cny, total_cny, customs_duty_twd, freight_twd,
          total_cost_twd, paid, paid_at, note, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      docNo,
      optionalText(data.source_doc_no),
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
    insertItemsAndApplyStock(db, id, items, totals.shares, exchangeRate);
    rebuildInventory(db, items.map((item) => item.product_id));
    writeAudit(db, { action: 'create', table: 'purchases', recordId: id, after: getPurchase(db, id) });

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
 *
 * 日期不影響移動平均成本，不列入成本 shape。
 */
function purchaseCostShape({
  exchange_rate: exchangeRate,
  tax_rate: taxRate,
  tax_in_cost: taxInCost,
  customs_duty_twd: customsDuty,
  freight_twd: freight,
  items,
}) {
  return JSON.stringify({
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
    ]),
  });
}

/**
 * 編輯進貨單（部分更新：未提供的欄位沿用原值）。
 *
 * note / paid / paid_at / supplier_id / date 等非成本欄位可直接更新；
 * 成本影響欄位變動時，重建明細並按有效日期重播受影響商品；
 * 若重播會造成歷史銷貨負庫存或改動鎖定期間成本，整筆交易回滾。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {object} payload
 */
export function updatePurchase(db, id, payload = {}) {
  const data = payload ?? {};

  return tx(db, () => {
    const current = getPurchase(db, id);
    const before = current;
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
      exchange_rate: exchangeRate,
      tax_rate: taxRate,
      tax_in_cost: taxInCost,
      customs_duty_twd: customsDuty,
      freight_twd: freight,
      items,
    });
    const currentCostShape = purchaseCostShape({
      exchange_rate: header.exchange_rate,
      tax_rate: header.tax_rate,
      tax_in_cost: header.tax_in_cost,
      customs_duty_twd: header.customs_duty_twd,
      freight_twd: header.freight_twd,
      items: current.items,
    });
    const costChanged = nextCostShape !== currentCostShape;
    const dateChanged = date !== header.date;
    const inventoryProductIds = [
      ...current.items.map((item) => item.product_id),
      ...items.map((item) => item.product_id),
    ];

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
      // 成本影響：替換明細後按有效日期重算受影響商品的庫存與銷貨成本快照。
      db.prepare('delete from purchase_items where purchase_id = ?').run(id);
      insertItemsAndApplyStock(db, id, items, totals.shares, exchangeRate);
    } else if (items.length === current.items.length) {
      // 成本未變，但明細備註等非成本欄位仍需保存。
      const updateNote = db.prepare('update purchase_items set note = ? where id = ?');
      for (let i = 0; i < items.length; i++) {
        const nextNote = items[i].note ?? null;
        const prevNote = current.items[i].note ?? null;
        if (nextNote !== prevNote) {
          updateNote.run(nextNote, current.items[i].id);
        }
      }
    }

    if (costChanged || dateChanged) rebuildInventory(db, inventoryProductIds);
    writeAudit(db, { action: 'update', table: 'purchases', recordId: id, before, after: getPurchase(db, id) });
  });
}

/**
 * 刪除進貨單，然後按有效日期重算受影響商品庫存與銷貨成本快照。
 *
 * 把整份單據（單頭 + 明細）寫進 audit_log，刪除進貨單後重播受影響商品；
 * 若歷史銷貨因此失去庫存或需要改動鎖定期間成本，整筆交易回滾。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 */
export function deletePurchase(db, id) {
  return tx(db, () => {
    const before = getPurchase(db, id);

    // Task 8：期間鎖定（刪除時檢查單據所在日期）。
    assertPeriodUnlocked(db, 'supplier', before.header.supplier_id, before.header.date);

    const productIds = before.items.map((item) => item.product_id);

    writeAudit(db, {
      action: 'delete',
      table: 'purchases',
      recordId: id,
      before,
      after: null,
    });

    db.prepare('delete from purchases where id = ?').run(id);
    rebuildInventory(db, productIds);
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

const PURCHASE_SORT = Object.freeze({
  date: 'p.date',
  doc_no: 'p.doc_no',
  total_cost_twd: 'p.total_cost_twd',
  total_cny: 'p.total_cny',
  paid: 'p.paid',
  updated_at: 'p.updated_at',
  id: 'p.id',
});

function normalizePaidFilter(value) {
  if (value === undefined || value === null || value === '') return null;
  if (value === 1 || value === true || value === '1' || value === 'true' || value === 'paid') return 1;
  if (value === 0 || value === false || value === '0' || value === 'false' || value === 'unpaid') return 0;
  return null;
}

function normalizeSort(sort, dir, whitelist, fallback) {
  const key = typeof sort === 'string' ? sort.trim() : '';
  const col = whitelist[key];
  if (!col) return fallback;
  const direction = String(dir ?? '').toLowerCase() === 'asc' ? 'asc' : 'desc';
  return `${col} ${direction}, p.id desc`;
}

/**
 * 列出進貨單，附供應商名稱與品項數。
 * 日期區間為閉區間；空字串代表不篩選。支援 exact date (date/on)、paid 狀態、排序白名單。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ from?: string, to?: string, date?: string, on?: string, supplier_id?: number|null, q?: string, paid?: number|string|boolean, status?: number|string|boolean, sort?: string, dir?: string }} [opts]
 */
export function listPurchases(db, {
  from = '',
  to = '',
  date = '',
  on = '',
  supplier_id = null,
  q = '',
  paid,
  status,
  sort = '',
  dir = '',
} = {}) {
  const where = [];
  const params = [];

  const exactDate = [date, on].map((v) => (typeof v === 'string' ? v.trim() : '')).find(Boolean);
  if (exactDate) {
    where.push('p.date = ?');
    params.push(exactDate);
  }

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

  // paid/status: explicit `paid` wins when it normalizes to a meaningful filter;
  // empty/invalid `paid` does not shadow `status` (backward-compatible alias).
  const paidVal = normalizePaidFilter(paid);
  const statusVal = normalizePaidFilter(status);
  const paidFilter = paidVal !== null ? paidVal : statusVal;
  if (paidFilter !== null) {
    where.push('p.paid = ?');
    params.push(paidFilter);
  }

  const keyword = typeof q === 'string' ? q.trim() : '';
  if (keyword) {
    const like = `%${keyword}%`;
    where.push('(p.doc_no like ? or s.name like ? or p.note like ?)');
    params.push(like, like, like);
  }

  const orderBy = normalizeSort(sort, dir, PURCHASE_SORT, 'p.date desc, p.id desc');
  const sql = `select p.*, s.name as supplier_name,
      (select count(*) from purchase_items pi where pi.purchase_id = p.id) as item_count
    from purchases p
    join suppliers s on s.id = p.supplier_id
    ${where.length ? `where ${where.join(' and ')}` : ''}
    order by ${orderBy}`;

  return db.prepare(sql).all(...params);
}

/**
 * 取得完整進貨單：單頭 + 明細。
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

  const items = db.prepare(
    `select pi.*, pr.name as product_name, pr.spec as product_spec
       from purchase_items pi
       join products pr on pr.id = pi.product_id
      where pi.purchase_id = ?
      order by pi.id`,
  ).all(id);

  return { header, items };
}
