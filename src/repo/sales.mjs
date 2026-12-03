// 銷貨單：建立、查詢、FIFO 批次分配與庫存檢查。
//
// 核心規則（spec §7.3）：
//   amount_twd  = lineAmount(qty, unit_price_twd, price_unit)
//   subtotal    = Σ amount_twd
//   tax_twd     = taxOf(subtotal, tax_rate)
//   total_twd   = subtotal + tax_twd
//
// 出貨成本採先進先出：批次依 received_date, id 升冪逐批扣，
// 每一段寫一筆 sale_allocations（成本是該批次的快照），並把
// stock_lots.qty_remaining 扣掉。這張表就是毛利唯一的成本依據，
// 之後匯率或進貨成本變動都不會回寫已售出的成本。
//
// 庫存檢查先合併「同商品多列」的總需求量再比對，不足時整張單不儲存。
import { AppError } from '../errors.mjs';
import { nextDocNo, nowIso, tx, writeAudit } from '../db.mjs';
import { lineAmount, roundHalfUp, taxOf } from '../../shared/domain.mjs';
import { getProduct } from './products.mjs';
import { getParty } from './parties.mjs';
import { assertPeriodUnlocked } from './statements.mjs';

const PRICE_UNITS = new Set(['pcs', '100pcs']);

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
 * 商品目前可出貨數量：total = Σ qty_remaining，lots = 仍有剩餘的批次數。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} productId
 * @returns {{ total: number, lots: number }}
 */
export function availableStock(db, productId) {
  const row = db.prepare(
    `select coalesce(sum(qty_remaining), 0) as total,
            count(*) as lots
       from stock_lots
      where product_id = ? and qty_remaining > 0`,
  ).get(productId);

  return { total: Number(row.total), lots: Number(row.lots) };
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
 * 寫入明細並依 FIFO 分配批次，回傳本單總成本（分）。
 *
 * 由 createSale 與之後的 updateSale 共用：呼叫端必須已在交易內，
 * 且已通過庫存檢查。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} saleId
 * @param {object[]} items 已正規化、含 amount_twd 的明細
 * @returns {number} Σ sale_items.cost_twd
 */
function allocateItems(db, saleId, items) {
  const insertItem = db.prepare(
    `insert into sale_items
       (sale_id, product_id, qty, price_unit, unit_price_twd, amount_twd, cost_twd, note)
     values (?, ?, ?, ?, ?, ?, 0, ?)`,
  );
  const selectLots = db.prepare(
    `select id, qty_remaining, unit_cost_twd
       from stock_lots
      where product_id = ? and qty_remaining > 0
      order by received_date, id`,
  );
  // 扣到 0 時把浮點尾差一起歸零，避免留下 5e-17 這種「還有剩」的批次。
  const takeFromLot = db.prepare(
    `update stock_lots
        set qty_remaining = case
              when qty_remaining - ? <= ${QTY_EPSILON} then 0
              else qty_remaining - ?
            end
      where id = ?`,
  );
  const insertAllocation = db.prepare(
    `insert into sale_allocations (sale_item_id, lot_id, qty, unit_cost_twd)
     values (?, ?, ?, ?)`,
  );
  const setItemCost = db.prepare('update sale_items set cost_twd = ? where id = ?');

  let totalCost = 0;

  for (const item of items) {
    const result = insertItem.run(
      saleId,
      item.product_id,
      item.qty,
      item.price_unit,
      item.unit_price_twd,
      item.amount_twd,
      item.note,
    );
    const itemId = Number(result.lastInsertRowid);

    let remaining = item.qty;
    let cost = 0;

    for (const lot of selectLots.all(item.product_id)) {
      if (remaining <= QTY_EPSILON) break;

      const lotQty = Number(lot.qty_remaining);
      if (lotQty <= 0) continue;

      const take = Math.min(lotQty, remaining);
      const unitCost = Number(lot.unit_cost_twd);

      insertAllocation.run(itemId, lot.id, take, unitCost);
      takeFromLot.run(take, take, lot.id);
      cost += roundHalfUp(take * unitCost);
      remaining -= take;
    }

    // 庫存檢查已擋過；走到這裡還不足代表資料在交易中被動過，寧可整筆回滾。
    if (remaining > QTY_EPSILON) {
      throw new AppError(
        '庫存分配失敗：可用批次數量不足，請重新整理後再試',
        'CONFLICT',
        { product_id: item.product_id, shortfall: remaining },
      );
    }

    setItemCost.run(cost, itemId);
    totalCost += cost;
  }

  db.prepare('update sales set cost_twd = ?, updated_at = ? where id = ?').run(
    totalCost,
    nowIso(),
    saleId,
  );

  return totalCost;
}

/**
 * 回沖整張銷貨單的批次分配：先把每個 allocation 的數量加回來源批次，
 * 再刪除這張單的 allocations 與 items。
 *
 * 順序刻意「先還貨、再刪紀錄」：sale_items CASCADE 會帶走 allocations，
 * 若先刪就再也查不到該還哪個批次。
 *
 * 呼叫端通常已在交易內；這裡再包一層 tx()（巢狀時走 SAVEPOINT），
 * 讓單獨呼叫時也不會只回沖一半。saleId 不存在時等同 no-op。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} saleId
 */
export function releaseAllocations(db, saleId) {
  return tx(db, () => {
    db.prepare(
      `update stock_lots
          set qty_remaining = qty_remaining + (
                select coalesce(sum(a.qty), 0)
                  from sale_allocations a
                  join sale_items si on si.id = a.sale_item_id
                 where si.sale_id = ? and a.lot_id = stock_lots.id
              )
        where id in (
                select a.lot_id
                  from sale_allocations a
                  join sale_items si on si.id = a.sale_item_id
                 where si.sale_id = ?
              )`,
    ).run(saleId, saleId);

    db.prepare(
      `delete from sale_allocations
        where sale_item_id in (select id from sale_items where sale_id = ?)`,
    ).run(saleId);
    db.prepare('delete from sale_items where sale_id = ?').run(saleId);
  });
}

/**
 * 建立銷貨單：單頭、明細、批次分配、庫存扣減全部在同一個交易內完成。
 *
 * 庫存不足時在任何寫入之前就丟錯，因此不會留下半張單，也不會動到批次。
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
    allocateItems(db, id, items);

    return { id, doc_no: docNo };
  });
}

function pickValue(data, key, fallback) {
  return data[key] === undefined ? fallback : data[key];
}

/**
 * 編輯銷貨單（部分更新：未提供的欄位沿用原值）。
 *
 * 銷貨單沒有「已售出批次」的成本鎖，單頭欄位（note / paid / paid_at /
 * customer_id / date / tax_rate）永遠可改；items 提供時整份明細換掉。
 *
 * 換明細的流程固定是「先全部回沖 → 庫存檢查 → 重新 FIFO 分配 → 重算金額」，
 * 全程在同一個交易內。新內容若吃不下庫存，交易回滾，舊單與所有批次數量
 * 都跟修改前完全一樣。
 *
 * 只改單頭時不碰 allocations；稅率有變才依現有明細重算 subtotal / tax / total。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {object} payload
 */
export function updateSale(db, id, payload = {}) {
  const data = payload ?? {};

  return tx(db, () => {
    // Task 8 的月結期間鎖定（assertPeriodUnlocked）之後加在這裡。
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
    // 舊日期永遠要檢查（不改日期也不能編輯已鎖定的單）；新日期不同也要檢查。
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

      // 先回沖才能用「含本單舊數量」的完整庫存重新檢查，
      // 否則同數量改單價也會被自己佔用的批次擋下。
      releaseAllocations(db, id);
      assertStockAvailable(db, items, products);
      cost = allocateItems(db, id, items);

      subtotal = items.reduce((sum, item) => sum + item.amount_twd, 0);
      tax = taxOf(subtotal, taxRate);
      total = subtotal + tax;
    } else if (taxRate !== Number(header.tax_rate)) {
      // 明細與批次分配不動，只依現有明細重算金額。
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
 * 刪除銷貨單：先回沖所有批次，再把整份單據寫進稽核紀錄，最後刪單頭
 * （明細與 allocations 已由 releaseAllocations 清掉；sales 的 CASCADE 只是保險）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 */
export function deleteSale(db, id) {
  return tx(db, () => {
    const before = getSale(db, id);

    // Task 8：期間鎖定（刪除時檢查單據所在日期）。
    assertPeriodUnlocked(db, 'customer', before.header.customer_id, before.header.date);

    releaseAllocations(db, id);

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

/**
 * 列出銷貨單，附客戶名稱與品項數。
 * 日期區間為閉區間；空字串代表不篩選。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ from?: string, to?: string, customer_id?: number|null, q?: string }} [opts]
 */
export function listSales(db, {
  from = '',
  to = '',
  customer_id = null,
  q = '',
} = {}) {
  const where = [];
  const params = [];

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

  const keyword = typeof q === 'string' ? q.trim() : '';
  if (keyword) {
    const like = `%${keyword}%`;
    where.push('(s.doc_no like ? or c.name like ? or s.note like ?)');
    params.push(like, like, like);
  }

  const sql = `select s.*, c.name as customer_name,
      (select count(*) from sale_items si where si.sale_id = s.id) as item_count
    from sales s
    join customers c on c.id = s.customer_id
    ${where.length ? `where ${where.join(' and ')}` : ''}
    order by s.date desc, s.id desc`;

  return db.prepare(sql).all(...params);
}

/**
 * 取得完整銷貨單：單頭 + 明細（含 FIFO 批次分配）。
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

  const rows = db.prepare(
    `select si.*, p.name as product_name, p.spec as product_spec
       from sale_items si
       join products p on p.id = si.product_id
      where si.sale_id = ?
      order by si.id`,
  ).all(id);

  const allocations = db.prepare(
    `select a.lot_id, l.received_date, a.qty, a.unit_cost_twd
       from sale_allocations a
       join stock_lots l on l.id = a.lot_id
      where a.sale_item_id = ?
      order by l.received_date, l.id`,
  );

  const items = rows.map((row) => ({
    ...row,
    allocations: allocations.all(row.id).map((alloc) => ({
      lot_id: alloc.lot_id,
      received_date: alloc.received_date,
      qty: alloc.qty,
      unit_cost_twd: alloc.unit_cost_twd,
    })),
  }));

  return { header, items };
}
