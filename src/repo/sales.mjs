// 銷貨單：建立、查詢、移動平均成本與庫存檢查。
//
// 核心規則（v1.2.0 移動平均法）：
//   amount_twd    = lineAmount(qty, unit_price_twd, price_unit)
//   subtotal      = Σ amount_twd
//   tax_twd       = taxOf(subtotal, tax_rate)
//   total_twd     = subtotal + tax_twd
//   line_cost_twd = roundHalfUp(qty * product.avg_cost_twd_at_sale)
//   cost_twd      = Σ line_cost_twd
//
// 銷貨成本採當下移動平均：出貨時讀取商品 avg_cost_twd，寫入 sale_items.cost_twd 快照。
// 銷貨只扣減 products.stock_qty，不改變 avg_cost_twd。
// 成本採加權移動平均：銷貨時以 products.avg_cost_twd 計算 COGS，不回寫平均成本。
//
// 庫存檢查先合併「同商品多列」的總需求量再比對，不足時整張單不儲存。
import { AppError } from '../errors.mjs';
import { nextDocNo, nowIso, tx, writeAudit } from '../db.mjs';
import { lineAmount, roundHalfUp, taxOf } from '../../shared/domain.mjs';
import { getProduct } from './products.mjs';
import { getParty } from './parties.mjs';
import { assertPeriodUnlocked } from './statements.mjs';

const PRICE_UNITS = new Set(['pcs', 'set', '100pcs']);

// 數量比較容差：qty 是 REAL，0.1 + 0.2 之類的加總可能多出極小尾差。
const QTY_EPSILON = 1e-9;

// 與 src/db.mjs 的 parseDate 相同規則；該函式未匯出，這裡內嵌一份。
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function optionalText(value) {
  if (value == null || value === '') return null;
  return String(value);
}

/** 訊息中的數量不加千分位，例：「需要 9999 個」而不是「9,999」。 */
function formatQty(n) {
  return n.toLocaleString('zh-TW', {
    maximumFractionDigits: 3,
    useGrouping: false,
  });
}

/** 錯誤訊息中的商品顯示名稱：品名（規格，材質）。 */
function productLabel(product) {
  const extras = [product.spec, product.material].filter(
    (value) => value != null && value !== '',
  );
  return extras.length ? `${product.name}（${extras.join('，')}）` : product.name;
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
      { index: index + 1, unit_price_twd: value },
    );
  }
  if (!Number.isInteger(value)) {
    throw new AppError(
      `第 ${index + 1} 列單價必須是整數（分）`,
      'BAD_REQUEST',
      { index: index + 1, unit_price_twd: value },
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

function normalizeTaxRate(value) {
  // 銷貨預設 5%（schema 預設值）；呼叫端仍可指定 0 或其他稅率。
  const rate = value ?? 0.05;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) {
    throw new AppError(
      '稅率必須是大於或等於 0 的數字',
      'BAD_REQUEST',
      { tax_rate: value },
    );
  }
  return rate;
}

function normalizePaid(value) {
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  throw new AppError('「已付款」必須是 0 或 1', 'BAD_REQUEST', { paid: value });
}

/**
 * 驗證並正規化明細，同時算出每列 amount_twd。
 * 驗證順序與進貨單一致：qty → unit_price_twd → price_unit → product_id 存在。
 */
function normalizeItems(db, items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new AppError('至少需要一個品項', 'BAD_REQUEST', { items });
  }

  const products = new Map();
  const normalized = items.map((raw, index) => {
    const item = raw ?? {};
    const qty = normalizeQty(item.qty, index);
    const unitPrice = normalizeUnitPrice(item.unit_price_twd, index);
    const priceUnit = normalizePriceUnit(item.price_unit, index);
    const product = getProduct(db, item.product_id);
    products.set(product.id, product);

    return {
      product_id: product.id,
      qty,
      price_unit: priceUnit,
      unit_price_twd: unitPrice,
      amount_twd: lineAmount(qty, unitPrice, priceUnit),
      note: optionalText(item.note),
    };
  });

  return { items: normalized, products };
}

/**
 * 商品目前可出貨數量（移動平均：直接讀 products.stock_qty）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} productId
 * @returns {{ total: number }}
 */
export function availableStock(db, productId) {
  const row = db.prepare(
    'select stock_qty from products where id = ?',
  ).get(productId);
  if (!row) {
    throw new AppError(`找不到商品（id：${productId}）`, 'NOT_FOUND', { id: productId });
  }
  return { total: Number(row.stock_qty) };
}

/**
 * 先把同商品多列合併成一個需求總量，再逐商品比對庫存。
 * 不足時一次回報所有缺貨商品，整張單都不儲存。
 */
function assertStockAvailable(db, items, products) {
  const need = new Map();
  for (const item of items) {
    need.set(item.product_id, (need.get(item.product_id) ?? 0) + item.qty);
  }

  const shortages = [];
  for (const [productId, qty] of need) {
    const { total } = availableStock(db, productId);
    // 容差只吸收浮點尾差；total 幾乎為 0 時，任何正數需求都算缺貨，
    // 不能讓小於 QTY_EPSILON 的數量在零庫存下被放行。
    const short = qty > total + QTY_EPSILON
      || (total <= QTY_EPSILON && qty > 0);
    if (short) {
      const product = products.get(productId);
      shortages.push({
        product,
        product_id: productId,
        product_name: product.name,
        need: qty,
        have: total,
      });
    }
  }

  if (shortages.length === 0) return;

  const message = shortages
    .map((short) => `「${productLabel(short.product)}」庫存不足：需要 ${formatQty(short.need)} 個，現有 ${formatQty(short.have)} 個`)
    .join('；');

  throw new AppError(
    message,
    'CONFLICT',
    shortages.map(({ product, ...rest }) => rest),
  );
}

/**
 * 寫入明細並以移動平均成本計算成本，回傳本單總成本（分）。
 *
 * 由 createSale 與之後的 updateSale 共用：呼叫端必須已在交易內，
 * 且已通過庫存檢查。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} saleId
 * @param {object[]} items 已正規化、含 amount_twd 的明細
 * @returns {number} Σ sale_items.cost_twd
 */
function issueItems(db, saleId, items) {
  const insertItem = db.prepare(
    `insert into sale_items
       (sale_id, product_id, qty, price_unit, unit_price_twd, amount_twd, cost_twd, note)
     values (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const getStock = db.prepare(
    'select stock_qty, avg_cost_twd from products where id = ?',
  );
  const updateStock = db.prepare(
    'update products set stock_qty = ?, updated_at = ? where id = ?',
  );

  let totalCost = 0;

  for (const item of items) {
    const current = getStock.get(item.product_id);
    const avgCost = Number(current.avg_cost_twd);
    const lineCost = roundHalfUp(item.qty * avgCost);
    const currentQty = Number(current.stock_qty);
    const newQty = currentQty - item.qty;

    // 防禦性檢查：理論上不應發生（已先 aggregate check），但避免資料異常造成負庫存。
    if (newQty < -QTY_EPSILON) {
      throw new AppError(
        '庫存分配失敗：可用庫存不足，請重新整理後再試',
        'CONFLICT',
        { product_id: item.product_id, shortfall: -newQty },
      );
    }

    insertItem.run(
      saleId,
      item.product_id,
      item.qty,
      item.price_unit,
      item.unit_price_twd,
      item.amount_twd,
      lineCost,
      item.note,
    );

    updateStock.run(newQty <= QTY_EPSILON ? 0 : newQty, nowIso(), item.product_id);
    totalCost += lineCost;
  }

  db.prepare('update sales set cost_twd = ?, updated_at = ? where id = ?').run(
    totalCost,
    nowIso(),
    saleId,
  );

  return totalCost;
}

/**
 * 回沖整張銷貨單的庫存：把每個 sale_item 的數量加回 products.stock_qty，
 * 再刪除這張單的 items。avg_cost_twd 不變。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} saleId
 */
export function restoreSaleStock(db, saleId) {
  return tx(db, () => {
    const items = db.prepare(
      'select product_id, qty from sale_items where sale_id = ? order by id desc',
    ).all(saleId);
    const getStock = db.prepare('select stock_qty from products where id = ?');
    const updateStock = db.prepare(
      'update products set stock_qty = ?, updated_at = ? where id = ?',
    );
    for (const item of items) {
      const current = getStock.get(item.product_id);
      const restored = Number(current.stock_qty) + Number(item.qty);
      updateStock.run(restored, nowIso(), item.product_id);
    }
    db.prepare('delete from sale_items where sale_id = ?').run(saleId);
  });
}

/**
 * 建立銷貨單：單頭、明細、成本快照、庫存扣減全部在同一個交易內完成。
 *
 * 庫存不足時在任何寫入之前就丟錯，因此不會留下半張單，也不會動到庫存。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} payload
 * @returns {{ id: number, doc_no: string }}
 */
export function createSale(db, payload = {}) {
  const data = payload ?? {};

  return tx(db, () => {
    const { items, products } = normalizeItems(db, data.items);
    const taxRate = normalizeTaxRate(data.tax_rate);
    const date = normalizeDate(data.date);
    const customer = getParty(db, 'customer', data.customer_id);

    // Task 8：期間鎖定（同類型＋同對象，issued/paid 皆鎖定）。
    assertPeriodUnlocked(db, 'customer', customer.id, date);

    assertStockAvailable(db, items, products);

    const subtotal = items.reduce((sum, item) => sum + item.amount_twd, 0);
    const tax = taxOf(subtotal, taxRate);
    const total = subtotal + tax;
    const docNo = nextDocNo(db, 'sale', date);
    const at = nowIso();

    // 銷貨一律先記未收款；收款狀態由月結帳單（Task 8）統一更新。
    const result = db.prepare(
      `insert into sales
         (doc_no, customer_id, date, tax_rate, subtotal_twd, tax_twd, total_twd,
          cost_twd, paid, paid_at, note, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, 0, 0, null, ?, ?, ?)`,
    ).run(
      docNo,
      customer.id,
      date,
      taxRate,
      subtotal,
      tax,
      total,
      optionalText(data.note),
      at,
      at,
    );

    const id = Number(result.lastInsertRowid);
    issueItems(db, id, items);

    return { id, doc_no: docNo };
  });
}

function pickValue(data, key, fallback) {
  return data[key] === undefined ? fallback : data[key];
}

/**
 * 編輯銷貨單（部分更新：未提供的欄位沿用原值）。
 *
 * 單頭欄位（note / paid / paid_at / customer_id / date / tax_rate）可改；
 * items 提供時整份明細換掉。
 *
 * 換明細的流程固定是「先全部回沖庫存 → 庫存檢查 → 重新以當下 avg cost 出貨 → 重算金額」，
 * 全程在同一個交易內。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {object} payload
 */
export function updateSale(db, id, payload = {}) {
  const data = payload ?? {};

  return tx(db, () => {
    const current = getSale(db, id);
    const { header } = current;

    const date = normalizeDate(pickValue(data, 'date', header.date));
    const taxRate = normalizeTaxRate(pickValue(data, 'tax_rate', header.tax_rate));
    const customer = getParty(
      db,
      'customer',
      pickValue(data, 'customer_id', header.customer_id),
    );

    // Task 8：期間鎖定（同類型＋同對象，issued/paid 皆鎖定）。
    assertPeriodUnlocked(db, 'customer', header.customer_id, header.date);
    if (customer.id !== header.customer_id || date !== header.date) {
      assertPeriodUnlocked(db, 'customer', customer.id, date);
    }

    const paid = normalizePaid(pickValue(data, 'paid', header.paid));
    const note = optionalText(pickValue(data, 'note', header.note));

    let paidAt;
    if (data.paid_at !== undefined) {
      paidAt = optionalText(data.paid_at);
    } else if (paid !== Number(header.paid)) {
      paidAt = paid ? nowIso() : null;
    } else {
      paidAt = header.paid_at;
    }

    const itemsProvided = data.items !== undefined;

    let subtotal = Number(header.subtotal_twd);
    let tax = Number(header.tax_twd);
    let total = Number(header.total_twd);
    let cost = Number(header.cost_twd);

    if (itemsProvided) {
      const { items, products } = normalizeItems(db, data.items);

      // 先回沖才能用「含本單舊數量」的完整庫存重新檢查。
      restoreSaleStock(db, id);
      assertStockAvailable(db, items, products);
      cost = issueItems(db, id, items);

      subtotal = items.reduce((sum, item) => sum + item.amount_twd, 0);
      tax = taxOf(subtotal, taxRate);
      total = subtotal + tax;
    } else if (taxRate !== Number(header.tax_rate)) {
      // 明細與成本快照不動，只依現有明細重算金額。
      const row = db.prepare(
        'select coalesce(sum(amount_twd), 0) as subtotal from sale_items where sale_id = ?',
      ).get(id);
      subtotal = Number(row.subtotal);
      tax = taxOf(subtotal, taxRate);
      total = subtotal + tax;
    }

    db.prepare(
      `update sales
          set customer_id = ?, date = ?, tax_rate = ?, subtotal_twd = ?,
              tax_twd = ?, total_twd = ?, cost_twd = ?, paid = ?, paid_at = ?,
              note = ?, updated_at = ?
        where id = ?`,
    ).run(
      customer.id,
      date,
      taxRate,
      subtotal,
      tax,
      total,
      cost,
      paid,
      paidAt,
      note,
      nowIso(),
      id,
    );
  });
}

/**
 * 刪除銷貨單：先回沖庫存，再把整份單據寫進稽核紀錄，最後刪單頭。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 */
export function deleteSale(db, id) {
  return tx(db, () => {
    const before = getSale(db, id);

    // Task 8：期間鎖定（刪除時檢查單據所在日期）。
    assertPeriodUnlocked(db, 'customer', before.header.customer_id, before.header.date);

    restoreSaleStock(db, id);

    writeAudit(db, {
      action: 'delete',
      table: 'sales',
      recordId: id,
      before,
      after: null,
    });

    db.prepare('delete from sales where id = ?').run(id);
  });
}

const SALE_SORT = Object.freeze({
  date: 's.date',
  doc_no: 's.doc_no',
  total_twd: 's.total_twd',
  cost_twd: 's.cost_twd',
  paid: 's.paid',
  updated_at: 's.updated_at',
  id: 's.id',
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
  return `${col} ${direction}, s.id desc`;
}

/**
 * 列出銷貨單，附客戶名稱與品項數。
 * 日期區間為閉區間；空字串代表不篩選。支援 exact date (date/on)、paid 狀態、排序白名單。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ from?: string, to?: string, date?: string, on?: string, customer_id?: number|null, q?: string, paid?: number|string|boolean, status?: number|string|boolean, sort?: string, dir?: string }} [opts]
 */
export function listSales(db, {
  from = '',
  to = '',
  date = '',
  on = '',
  customer_id = null,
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
    where.push('s.date = ?');
    params.push(exactDate);
  }

  const start = typeof from === 'string' ? from.trim() : '';
  if (start) {
    where.push('s.date >= ?');
    params.push(start);
  }

  const end = typeof to === 'string' ? to.trim() : '';
  if (end) {
    where.push('s.date <= ?');
    params.push(end);
  }

  if (customer_id != null) {
    where.push('s.customer_id = ?');
    params.push(customer_id);
  }

  // paid/status: explicit `paid` wins when it normalizes to a meaningful filter;
  // empty/invalid `paid` does not shadow `status` (backward-compatible alias).
  const paidVal = normalizePaidFilter(paid);
  const statusVal = normalizePaidFilter(status);
  const paidFilter = paidVal !== null ? paidVal : statusVal;
  if (paidFilter !== null) {
    where.push('s.paid = ?');
    params.push(paidFilter);
  }

  const keyword = typeof q === 'string' ? q.trim() : '';
  if (keyword) {
    const like = `%${keyword}%`;
    where.push('(s.doc_no like ? or c.name like ? or s.note like ?)');
    params.push(like, like, like);
  }

  const orderBy = normalizeSort(sort, dir, SALE_SORT, 's.date desc, s.id desc');
  const sql = `select s.*, c.name as customer_name,
      (select count(*) from sale_items si where si.sale_id = s.id) as item_count
    from sales s
    join customers c on c.id = s.customer_id
    ${where.length ? `where ${where.join(' and ')}` : ''}
    order by ${orderBy}`;

  return db.prepare(sql).all(...params);
}

/**
 * 取得完整銷貨單：單頭 + 明細。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @returns {{ header: object, items: object[] }}
 */
export function getSale(db, id) {
  const header = db.prepare(
    `select s.*, c.name as customer_name
       from sales s
       join customers c on c.id = s.customer_id
      where s.id = ?`,
  ).get(id);

  if (!header) {
    throw new AppError(`找不到銷貨單（id：${id}）`, 'NOT_FOUND', { id });
  }

  const items = db.prepare(
    `select si.*, p.name as product_name, p.spec as product_spec
       from sale_items si
       join products p on p.id = si.product_id
      where si.sale_id = ?
      order by si.id`,
  ).all(id);

  return { header, items };
}
